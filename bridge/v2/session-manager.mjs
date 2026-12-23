import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  CONTINUE_PROMPT,
  HYBRID_SPILLOVER_MODEL,
  INLINE_IMAGE_TYPES,
  LIMIT_GRACE_MS,
  LIMIT_RETRY_MS,
  MAX_ATTACHMENTS,
  MAX_ATTACHMENT_BYTES,
  MAX_INLINE_IMAGE_BYTES,
  MODES,
} from './config.mjs';
import {
  isSupportedEffortInCatalog,
  normalizeEffortId,
  parseAcpModelsList,
  parseAgyModelsOutput,
  resolveCatalogModelQuery,
} from '../model-catalog.mjs';
import {
  EXTRA_HELP_FOOTER,
  PRINT_MODE_SLASH_RE,
  formatCliSubcommandReply,
  parseCliSubcommandSlash,
} from '../slash-commands.mjs';
import { CancelController } from '../cancel-controller.mjs';
import { processClock, signalToolsSince } from '../keeper-process.mjs';
import { searchSessions as searchSessionEntries } from '../session-search.mjs';
import {
  adcConfigured,
  effectiveBucketForModel,
  estimateApiCostUsd,
  getConfiguredProvider,
  getDailyApiLimitUsd,
  getGeminiApiKey,
  isModelQuotaExhausted,
  probeModelForBucket,
  resolveSessionRouting,
  windowForModel,
} from './auth-quota.mjs';
import {
  cliRecordsToEvents,
  cliSessionInfo,
  extractViewedImage,
  findCliTranscript,
  formatBytes,
  isChrootHomePath,
  ensureChrootHomeAccess,
  listProcesses,
  readJsonl,
  saveImage,
  slimEvent,
  taskPorts,
  uniqueName,
} from './host-tools.mjs';
import { mapAppModeToAcpMode, resolveAcpModelSelection } from './acp-client.mjs';
import { SWARM_DIRECTIVE, SWARM_TOOLS, readSwarmState } from './swarm.mjs';
import { buildElicitationResult, elicitationParamsToQuestions } from '../acp-elicitation.mjs';

function parseToolInput(raw) {
  if (!raw || typeof raw !== 'object') return {};
  const out = {};
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === 'string') {
      const trimmed = v.trim();
      if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
        try { out[k] = JSON.parse(trimmed); continue; } catch {}
      }
    }
    out[k] = v;
  }
  return out;
}

function describeToolInput(name, input, fallbackTitle = '') {
  if (input && typeof input === 'object') {
    if (typeof input.action === 'string') {
      const target = input.name ?? input.title ?? input.channel ?? '';
      return [input.action, target].filter(Boolean).join(' ').slice(0, 120);
    }
    const v = input.CommandLine ?? input.command
      ?? input.Path ?? input.TargetFile ?? input.AbsolutePath ?? input.file_path
      ?? input.DirectoryPath ?? input.SearchPath ?? input.SearchDirectory ?? input.path
      ?? input.Query ?? input.Pattern ?? input.pattern
      ?? input.Url ?? input.url ?? input.query
      ?? input.toolSummary ?? input.toolAction ?? input.description
      ?? input.Role ?? input.Prompt ?? input.Recipient ?? input.text;
    if (typeof v === 'string' && v.trim()) return v.trim().split('\n')[0].slice(0, 120);
  }
  return String(fallbackTitle || name || 'Running tool').slice(0, 120);
}

function extractAcpToolOutputText(update) {
  if (Array.isArray(update?.content)) {
    const parts = [];
    for (const block of update.content) {
      if (typeof block === 'string') parts.push(block);
      else if (block?.type === 'text' && typeof block.text === 'string') parts.push(block.text);
      else if (block?.type === 'content' && block.content?.type === 'text' && typeof block.content.text === 'string') {
        parts.push(block.content.text);
      }
    }
    if (parts.length) return parts.join('\n');
  }
  if (typeof update?.rawOutput === 'string') return update.rawOutput;
  if (update?.rawOutput && typeof update.rawOutput === 'object') {
    if (typeof update.rawOutput.output === 'string') return update.rawOutput.output;
    if (typeof update.rawOutput.text === 'string') return update.rawOutput.text;
    if (typeof update.rawOutput.error === 'string') return update.rawOutput.error;
    try { return JSON.stringify(update.rawOutput); } catch {}
  }
  return '';
}

function extractAcpToolImages(update) {
  const imgs = [];
  if (!Array.isArray(update?.content)) return imgs;
  for (const block of update.content) {
    const inner = block?.type === 'content' ? block.content : block;
    if (inner?.type === 'image' && typeof inner.data === 'string' && inner.data) {
      imgs.push({ type: 'image', source: { type: 'base64', media_type: inner.mimeType || 'image/png', data: inner.data } });
    }
  }
  return imgs;
}

function isQuotaErrorText(text) {
  return /rate.?limit|quota|429|resource_exhausted|individual quota reached/i.test(text) &&
    !/prepayment credits are depleted|AI Studio/i.test(text);
}

function extractRetryAfterMs(err) {
  const text = `${err?.message || ''} ${JSON.stringify(err?.data || '')}`;
  const secMatch = text.match(/reset(?:s)?\s+(?:in|after)\s+(\d+)s/i) || text.match(/retry.?after[:=\s]+(\d+)/i);
  if (secMatch) return Date.now() + Number(secMatch[1]) * 1000;
  return null;
}

class SessionRuntime {
  constructor(meta) {
    Object.assign(this, meta);
    this.pending = new Map(); // request_id -> { request, rpcId, worker, options, resolveDone }
    this.ports = [];
    this.boundWorker = null;
    this.appliedModelId = null;
    this.appliedMode = null;
    this.appliedThoughtLevel = null;
    this.currentTurn = null;
    this.queue = []; // queued user prompts while working
    this.limitRetryMs = 0;
    this.lastSwarmSig = null;
    this.subFallbackNotified = false;
    this.spilloverNotified = false;
    this.hydrogenSubUnsupported = false;
    this.carbonNoticeShown = false;
    this.hydrogenNoticeShown = false;
    this.wakeLockTimer = null;
  }

  hasActiveBucketCooldown(now = Date.now()) {
    let any = false;
    for (const [b, until] of Object.entries(this.bucketExhaustedUntil ?? {})) {
      if (until > now) any = true;
      else delete this.bucketExhaustedUntil[b];
    }
    return any;
  }
}

const ACP_OUTPUT = new Set(['agent_message_chunk', 'agent_thought_chunk', 'tool_call', 'tool_call_update']);

export class SessionManager {
  constructor({
    paths,
    opts,
    store,
    acpPool,
    quotaTracker,
    broadcast,
    sendToSubscribers,
    getRootAvailable,
    hasClients,
  }) {
    this.paths = paths;
    this.opts = opts;
    this.store = store;
    this.acpPool = acpPool;
    this.quotaTracker = quotaTracker;
    this.broadcast = broadcast;
    this.sendToSubscribers = sendToSubscribers;
    this.getRootAvailable = getRootAvailable;
    this.hasClients = hasClients;

    /** @type {Map<string, SessionRuntime>} */
    this.sessions = new Map();
    this.termuxWakeLockHeld = null;
    this.checkingPorts = false;
    this.modelsCacheFile = path.join(this.paths.stateDir, 'models.json');
    this.modelsCatalog = this.loadModelsCatalogCache();
    this.modelsRefreshInFlight = null;
  }

  loadModelsCatalogCache() {
    try {
      if (fs.existsSync(this.modelsCacheFile)) {
        const parsed = JSON.parse(fs.readFileSync(this.modelsCacheFile, 'utf8'));
        if (Array.isArray(parsed?.models) && parsed.models.length > 0) {
          return {
            models: parsed.models,
            efforts: Array.isArray(parsed.efforts) ? parsed.efforts : [],
            updatedAt: Number(parsed.updatedAt) || 0,
            provider: parsed.provider ?? null,
          };
        }
      }
    } catch {}
    return { models: [], efforts: [], updatedAt: 0, provider: null };
  }

  saveModelsCatalogCache(cat) {
    try {
      fs.mkdirSync(this.paths.stateDir, { recursive: true, mode: 0o700 });
      const tmp = `${this.modelsCacheFile}.tmp-${process.pid}`;
      fs.writeFileSync(tmp, JSON.stringify({
        models: cat.models,
        efforts: cat.efforts,
        updatedAt: cat.updatedAt,
        provider: cat.provider ?? null,
      }, null, 2) + '\n', { mode: 0o600 });
      fs.renameSync(tmp, this.modelsCacheFile);
    } catch {}
  }

  isSupportedEffort(effort) {
    return isSupportedEffortInCatalog(this.modelsCatalog, effort);
  }

  async refreshModelsCatalog(force = false) {
    if (!force && this.modelsRefreshInFlight) return this.modelsRefreshInFlight;
    const provider = getConfiguredProvider(this.paths.stateDir, this.paths.agyDataDir);
    if (!force && this.modelsCatalog.models.length > 0 && this.modelsCatalog.provider === provider && (Date.now() - this.modelsCatalog.updatedAt < 5 * 60_000)) {
      return this.modelsCatalog;
    }
    const prior = this.modelsRefreshInFlight;
    const task = (async () => {
      if (prior) await prior.catch(() => {});
      const env = {
        ...process.env,
        AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
        ...(process.env.CCM_AGY_DIR ? { ANTIGRAVITY_APP_DATA_DIR: this.paths.agyDataDir } : {}),
      };
      if (provider === 'gemini') {
        const k = getGeminiApiKey(this.paths.stateDir, this.paths.agyDataDir);
        if (k) env.GEMINI_API_KEY = k;
      } else {
        delete env.GEMINI_API_KEY;
        delete env.GOOGLE_API_KEY;
      }
      let discovered = null;
      await new Promise((resolve) => {
        const proc = execFile(this.paths.claudeBin, ['models'], { env, timeout: 25_000, maxBuffer: 1024 * 1024 }, (_err, stdout, stderr) => {
          const parsed = parseAgyModelsOutput(`${stdout || ''}\n${stderr || ''}`);
          if (parsed.models.length > 0) discovered = parsed;
          resolve();
        });
        try { proc.stdin?.end(); } catch {}
      });
      if (!discovered || discovered.models.length === 0) {
        const workers = [...(this.acpPool?.workers?.values() ?? [])];
        const acpList = workers.find((w) => Array.isArray(w.availableModels) && w.availableModels.length > 0)?.availableModels;
        if (acpList) {
          const parsed = parseAcpModelsList(acpList);
          if (parsed.models.length > 0) discovered = parsed;
        }
      }
      if (discovered && discovered.models.length > 0) {
        const prevSig = JSON.stringify({ models: this.modelsCatalog.models, efforts: this.modelsCatalog.efforts });
        const nextSig = JSON.stringify({ models: discovered.models, efforts: discovered.efforts });
        this.modelsCatalog = {
          models: discovered.models,
          efforts: discovered.efforts,
          updatedAt: Date.now(),
          provider,
        };
        this.saveModelsCatalogCache(this.modelsCatalog);
        if (prevSig !== nextSig) {
          this.broadcast({
            ev: 'models',
            models: this.modelsCatalog.models,
            efforts: this.modelsCatalog.efforts,
            updatedAt: this.modelsCatalog.updatedAt,
          });
        }
      }
      return this.modelsCatalog;
    })().finally(() => {
      if (this.modelsRefreshInFlight === task) this.modelsRefreshInFlight = null;
    });
    this.modelsRefreshInFlight = task;
    return task;
  }

  init() {
    this.store.importLegacySessions(this.paths.sessionsDir);
    for (const meta of this.store.listSessions()) {
      if (['working', 'needs_approval'].includes(meta.status)) {
        meta.status = 'idle';
        meta.lastActivity = 'Idle';
        this.store.upsertSession(meta);
      }
      this.sessions.set(meta.id, new SessionRuntime(meta));
    }
    this.cleanupLegacyKeepers();
    this.syncHybridWithLimits();
    this.syncTermuxWakeLock();
  }

  cleanupLegacyKeepers() {
    const dir = this.paths.keepersDir;
    if (!dir || !fs.existsSync(dir)) return;
    let ids = [];
    try { ids = fs.readdirSync(dir); } catch { return; }
    for (const id of ids) {
      const kDir = path.join(dir, id);
      try {
        const info = JSON.parse(fs.readFileSync(path.join(kDir, 'keeper.json'), 'utf8'));
        if (info?.pid) {
          try { process.kill(info.pid, 'SIGTERM'); } catch {}
        }
      } catch {}
      try { fs.rmSync(kDir, { recursive: true, force: true }); } catch {}
    }
  }

  get(sid) {
    return this.sessions.get(sid);
  }

  trackedIds() {
    const ids = new Set();
    for (const s of this.sessions.values()) {
      ids.add(s.id);
      if (s.cliSessionId) ids.add(s.cliSessionId);
    }
    return ids;
  }

  summaries() {
    return [...this.sessions.values()]
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map((s) => this.summary(s));
  }

  async searchSessions(query, { limit, scope, cwd } = {}) {
    const clean = String(query ?? '').trim();
    if (!clean) return [];
    const entries = [...this.sessions.values()]
      .filter((s) => !s.archived)
      .map((s) => ({
        summary: this.summary(s),
        loadEvents: (terms) => this.store.findSearchableEvents(s.id, terms),
      }));
    return searchSessionEntries(entries, clean, { limit, scope, cwd });
  }

  summary(s) {
    const swarm = readSwarmState(this.paths.agyDataDir, s.cliSessionId ?? s.id)?.summary ?? null;
    const route = this.resolveRoute(s);
    return {
      id: s.id,
      cwd: s.cwd,
      title: s.title,
      model: s.model,
      effectiveModel: s.effectiveModel ?? route.model ?? s.model,
      billing: s.billing ?? route.billing,
      effort: s.effort,
      mode: s.mode,
      status: s.status,
      createdAt: s.createdAt,
      updatedAt: s.updatedAt,
      lastActivity: s.lastActivity,
      pending: s.pending.size,
      costUsd: s.costUsd,
      inputTokens: s.inputTokens,
      outputTokens: s.outputTokens,
      thinkingTokens: s.thinkingTokens,
      cacheReadTokens: s.cacheReadTokens,
      requests: s.requests,
      running: Boolean(s.boundWorker?.alive && s.cliSessionId),
      autoContinue: Boolean(s.autoContinue),
      resumeAt: s.resumeAt ?? null,
      background: [],
      ports: s.ports ?? [],
      swarmMode: Boolean(s.swarmMode),
      ...(swarm ? { swarm } : {}),
      stopping: Boolean(s.cancel?.cancelling && s.status !== 'stopped' && !s.queue.length),
    };
  }

  persist(s) {
    if (s.archived) return;
    this.store.upsertSession(s);
  }

  setStatus(s, status, activity) {
    s.status = status;
    if (activity !== undefined) s.lastActivity = activity;
    s.updatedAt = Date.now();
    this.persist(s);
    this.broadcast({ ev: 'session', session: this.summary(s) });
    this.syncTermuxWakeLock();
  }

  commitEvent(s, payload, dedupeKey = null) {
    const slimmed = slimEvent(this.paths.imagesDir, payload, s.id);
    const res = this.store.appendEvent(s.id, slimmed, { dedupeKey });
    s.lastSeq = Math.max(s.lastSeq ?? 0, res.seq);
    s.updatedAt = Date.now();
    if (res.inserted) {
      this.sendToSubscribers(s.id, { ev: 'cli', sid: s.id, seq: res.seq, msg: slimmed });
    }
    return res;
  }

  resolveRoute(s) {
    const limits = this.quotaTracker.limits;
    return resolveSessionRouting({
      model: s.model,
      effectiveModel: s.effectiveModel,
      effort: s.effort,
      hydrogenSubUnsupported: s.hydrogenSubUnsupported,
      isBucketExhausted: (m) => {
        s.hasActiveBucketCooldown();
        const bucket = effectiveBucketForModel(m, limits?.windows);
        return Boolean(s.bucketExhaustedUntil?.[bucket] > Date.now()) || isModelQuotaExhausted(m, limits);
      },
      limits,
      stateDir: this.paths.stateDir,
      agyDataDir: this.paths.agyDataDir,
      todayApiCostUsd: () => this.store.todayApiCostUsd(),
    });
  }

  async startSession({ cwd, prompt, mode, model, effort, attachments = [], autoContinue = false, swarm = false, clientMsgId = null, onCreated = null }) {
    const resolvedCwd = path.resolve(String(cwd ?? '').replace(/^~/, os.homedir()));
    if (isChrootHomePath(resolvedCwd)) await ensureChrootHomeAccess(resolvedCwd, this.getRootAvailable());
    if (!fs.existsSync(resolvedCwd) || !fs.statSync(resolvedCwd).isDirectory()) {
      throw new Error(`Not a folder: ${resolvedCwd}`);
    }
    const cleanPrompt = String(prompt ?? '').trim();
    const attachList = Array.isArray(attachments) ? attachments : [];
    if (!cleanPrompt && !attachList.length) throw new Error('Empty prompt');
    const validMode = MODES.includes(mode) ? mode : 'bypassPermissions';
    const title = cleanPrompt.split('\n')[0].slice(0, 100) ||
      `Attached ${attachList.map((a) => a.name).join(', ')}`.slice(0, 100);
    const id = randomUUID();
    const now = Date.now();
    const s = new SessionRuntime({
      id,
      cliSessionId: null,
      cwd: resolvedCwd,
      title,
      model: model || null,
      effectiveModel: model || null,
      billing: null,
      effort: normalizeEffortId(effort),
      mode: validMode,
      status: 'idle',
      createdAt: now,
      updatedAt: now,
      lastActivity: '',
      costUsd: 0,
      inputTokens: 0,
      outputTokens: 0,
      thinkingTokens: 0,
      cacheReadTokens: 0,
      requests: 0,
      autoContinue: !!autoContinue,
      resumeAt: null,
      swarmMode: !!swarm,
      bucketExhaustedUntil: {},
      started: false,
      cliSize: null,
      lastSeq: 0,
      archived: false,
    });
    const route = this.resolveRoute(s);
    s.billing = route.billing;
    s.effectiveModel = route.model ?? s.model;
    this.sessions.set(s.id, s);
    this.persist(s);

    try {
      await this.sendUser(s, cleanPrompt, attachList, { swarm: !!swarm, clientMsgId, deferExecution: true, onQueued: onCreated });
    } catch (e) {
      this.sessions.delete(s.id);
      this.store.deleteSession(s.id);
      fs.rm(path.join(this.paths.attachmentsDir, s.id), { recursive: true, force: true }, () => {});
      throw e;
    }
    return s;
  }

  importCliSession(id) {
    const existing = this.sessions.get(id);
    if (existing) {
      this.syncFromCli(existing);
      return existing;
    }
    const file = findCliTranscript(this.paths.agyDataDir, this.paths.claudeProjectsDir, id);
    if (!file) throw new Error('No AGY CLI session with that id on this machine.');
    const info = cliSessionInfo({ agyDataDir: this.paths.agyDataDir, roots: this.opts.roots }, file, id);
    if (!info?.cwd) throw new Error('That session has no conversation to resume.');
    if (!fs.existsSync(info.cwd)) throw new Error(`Its folder no longer exists: ${info.cwd}`);

    const s = new SessionRuntime({
      id,
      cliSessionId: id,
      cwd: info.cwd,
      title: info.title,
      model: info.model,
      effectiveModel: info.model,
      billing: 'sub',
      effort: null,
      mode: info.mode,
      status: 'idle',
      createdAt: info.createdAt,
      updatedAt: info.updatedAt,
      lastActivity: 'Resumed from AGY CLI',
      costUsd: 0,
      inputTokens: 0,
      outputTokens: 0,
      thinkingTokens: 0,
      cacheReadTokens: 0,
      requests: 0,
      autoContinue: false,
      resumeAt: null,
      swarmMode: false,
      bucketExhaustedUntil: {},
      started: true,
      cliSize: fs.statSync(file).size,
      lastSeq: 0,
      archived: false,
    });
    this.sessions.set(s.id, s);
    this.persist(s);

    const rawEvents = cliRecordsToEvents(readJsonl(file), { sessionId: id, cwd: info.cwd, model: info.model });
    for (const ev of rawEvents) {
      if (ev.type === 'assistant' && Array.isArray(ev.message?.content) && ev.message.content.length === 0) continue;
      this.commitEvent(s, ev, ev.uuid ? `cli:${ev.uuid}` : null);
      if (ev.type === 'assistant' && ev.message?.usage && ev.message?.model !== '<synthetic>') {
        const u = ev.message.usage;
        this.store.recordTurnUsage(s.id, ev.message.id ?? ev.uuid ?? randomUUID(), {
          ts: Date.parse(ev.timestamp || '') || info.updatedAt,
          cwd: s.cwd,
          model: ev.message.model ?? s.model ?? 'agy',
          billing: 'sub',
          inputTokens: u.input_tokens ?? 0,
          outputTokens: u.output_tokens ?? 0,
          thinkingTokens: u.thinking_tokens ?? 0,
          cacheReadTokens: u.cache_read_input_tokens ?? u.cache_read_tokens ?? 0,
        });
      }
    }
    const freshMeta = this.store.getSession(s.id);
    if (freshMeta) Object.assign(s, freshMeta);
    this.commitEvent(s, { type: 'bridge', subtype: 'note', message: 'Resumed from AGY CLI. New messages continue this session.' });
    return s;
  }

  syncFromCli(s) {
    if (s.currentTurn || s.boundWorker?.alive) return;
    const file = findCliTranscript(this.paths.agyDataDir, this.paths.claudeProjectsDir, s.cliSessionId ?? s.id);
    if (!file) return;
    let stat;
    try { stat = fs.statSync(file); } catch { return; }
    const prevSize = s.cliSize ?? 0;
    if (stat.size <= prevSize) return;
    s.cliSize = stat.size;
    const { events: existing } = this.store.getEventsAfter(s.id, 0);
    const known = new Set(existing.map((e) => e.uuid).filter(Boolean));
    const records = cliRecordsToEvents(readJsonl(file), {
      sessionId: s.cliSessionId ?? s.id,
      cwd: s.cwd,
      model: s.effectiveModel ?? s.model,
    });
    const last = records.findLastIndex((r) => known.has(r.uuid));
    const fresh = (last >= 0 ? records.slice(last + 1) : records).filter((e) => e.uuid && !known.has(e.uuid));
    if (fresh.length) {
      this.commitEvent(s, { type: 'bridge', subtype: 'note', message: 'Continued in AGY CLI outside this app' });
      for (const e of fresh) this.commitEvent(s, e, `cli:${e.uuid}`);
      s.updatedAt = Math.max(s.updatedAt, Math.round(stat.mtimeMs));
      s.status = 'idle';
      this.persist(s);
      this.broadcast({ ev: 'session', session: this.summary(s) });
    } else {
      this.persist(s);
    }
  }

  saveAttachments(sid, list) {
    if (!Array.isArray(list) || !list.length) return [];
    if (list.length > MAX_ATTACHMENTS) throw new Error(`At most ${MAX_ATTACHMENTS} attachments per message`);
    const dir = path.join(this.paths.attachmentsDir, sid);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    return list.map((a) => {
      const bytes = Buffer.from(String(a.data ?? ''), 'base64');
      if (!bytes.length) throw new Error(`Attachment ${a.name} is empty`);
      if (bytes.length > MAX_ATTACHMENT_BYTES) throw new Error(`Attachment ${a.name} is over ${formatBytes(MAX_ATTACHMENT_BYTES)}`);
      const name = uniqueName(dir, path.basename(String(a.name || 'file')).replace(/[\x00-\x1f/\\]/g, '_').replace(/^\.+/, '') || 'file');
      const file = path.join(dir, name);
      fs.writeFileSync(file, bytes, { mode: 0o600 });
      const mime = String(a.mime || 'application/octet-stream');
      const inline = INLINE_IMAGE_TYPES.includes(mime) && bytes.length <= MAX_INLINE_IMAGE_BYTES;
      return { name, mime, size: bytes.length, path: file, inline, data: inline ? bytes.toString('base64') : undefined };
    });
  }

  async sendUser(s, text, attachments = [], options = {}) {
    if (options.clientMsgId) {
      if (this.store.hasClientMsg(s.id, options.clientMsgId)) return;
    }

    s.resumeAt = null;
    s.limitRetryMs = 0;

    const saved = this.saveAttachments(s.id, attachments);
    const trimmed = String(text ?? '').trim();

    // Handle quick slash commands natively via instant hot ACP methods
    if (!saved.length) {
      const modelsCmd = trimmed.match(/^\/models(?:\s+.*)?$/i);
      if (modelsCmd) {
        this.recordUserAndAck(s, text, [], options.clientMsgId);
        await this.handleModelsSlashCommand(s);
        return;
      }
      const modelCmd = trimmed.match(/^\/model(?:\s+(.*))?$/i);
      if (modelCmd) {
        const arg = (modelCmd[1] ?? '').trim();
        this.recordUserAndAck(s, text, [], options.clientMsgId);
        if (!arg) {
          await this.handleModelsSlashCommand(s);
          return;
        }
        const resolved = resolveCatalogModelQuery(this.modelsCatalog, arg);
        await this.setModel(s, resolved);
        return;
      }
      const fastCmd = trimmed.match(/^\/fast(?:mode)?(?:\s+(.*))?$/i);
      if (fastCmd) {
        const arg = (fastCmd[1] ?? '').trim().toLowerCase();
        const enable = arg === 'on' ? true : (arg === 'off' ? false : (s.mode !== 'fast' && s.mode !== 'acceptEdits'));
        this.recordUserAndAck(s, text, [], options.clientMsgId);
        await this.setMode(s, enable ? 'fast' : 'default');
        return;
      }
      const planCmd = trimmed.match(/^\/plan(?:\s+(.*))?$/i);
      if (planCmd) {
        const arg = (planCmd[1] ?? '').trim();
        await this.setMode(s, 'plan');
        if (!arg) {
          this.recordUserAndAck(s, text, [], options.clientMsgId);
          return;
        }
        text = arg;
      }
      const yoloCmd = trimmed.match(/^\/yolo(?:\s+(.*))?$/i);
      if (yoloCmd) {
        const arg = (yoloCmd[1] ?? '').trim().toLowerCase();
        const enable = arg === 'on' ? true : (arg === 'off' ? false : s.mode !== 'bypassPermissions');
        this.recordUserAndAck(s, text, [], options.clientMsgId);
        await this.setMode(s, enable ? 'bypassPermissions' : 'default');
        return;
      }
      const effortCmd = trimmed.match(/^\/effort(?:\s+(.*))?$/i);
      if (effortCmd) {
        const arg = (effortCmd[1] ?? '').trim().toLowerCase();
        if (arg && (arg === 'default' || arg === 'auto' || this.isSupportedEffort(arg))) {
          this.recordUserAndAck(s, text, [], options.clientMsgId);
          await this.setEffort(s, arg === 'default' || arg === 'auto' ? null : normalizeEffortId(arg));
          return;
        }
      }
    }

    let useSwarm = Boolean(options?.swarm || s.swarmMode);
    const swarmCmd = !saved.length && trimmed.match(/^\/swarm(?:\s+([\s\S]*))?$/i);
    if (swarmCmd) {
      const arg = (swarmCmd[1] ?? '').trim();
      const lower = arg.toLowerCase();
      if (!arg || lower === 'on' || lower === 'off') {
        this.recordUserAndAck(s, text, [], options.clientMsgId);
        if (!arg) {
          const state = readSwarmState(this.paths.agyDataDir, s.cliSessionId ?? s.id);
          if (state?.summary?.members?.length) {
            const lines = state.summary.members.map((m) => `- ${m.name} (${m.role}): ${m.status}${m.activity ? ` — ${m.activity}` : ''}`);
            this.commitEvent(s, {
              type: 'bridge',
              subtype: 'note',
              message: `Swarm${state.summary.title ? ` (${state.summary.title})` : ''}: ${state.summary.working} working, ${state.summary.waiting} waiting\n${lines.join('\n')}`,
            });
          } else {
            this.setSwarmMode(s, !s.swarmMode);
          }
        } else {
          this.setSwarmMode(s, lower === 'on');
        }
        return;
      }
      useSwarm = true;
      text = arg;
    }

    if (!saved.length && /^\/(mcp|plugins?)(\s|$)/i.test(trimmed)) {
      this.recordUserAndAck(s, text, [], options.clientMsgId);
      let parsed = null;
      try {
        parsed = parseCliSubcommandSlash(trimmed);
      } catch (e) {
        const msg = String(e?.message || e || 'Invalid command syntax');
        this.commitEvent(s, { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: msg }] } });
        this.commitEvent(s, { type: 'result', subtype: 'error', is_error: true, result: msg });
        this.setStatus(s, 'idle', 'Waiting for you');
        return;
      }
      if (parsed) {
        this.runCliSubcommandSlash(s, trimmed, parsed);
        return;
      }
    }

    if (!saved.length && PRINT_MODE_SLASH_RE.test(trimmed)) {
      this.recordUserAndAck(s, text, [], options.clientMsgId);
      this.runCliSlashCommand(s, trimmed);
      return;
    }

    if (s.swarmMode) s.swarmMode = false;

    let promptText = text;
    if (useSwarm) {
      promptText = `${SWARM_DIRECTIVE}\n\n${promptText}`;
    }
    if (saved.length) {
      const list = saved.map((a) => `- ${a.path} (${a.mime}, ${formatBytes(a.size)})`).join('\n');
      const basePrompt = promptText || 'See the attached files.';
      promptText = `${basePrompt}\n\nAttached files, saved on this machine (use read_file to read or view them):\n${list}`;
    }

    const displayContent = swarmCmd ? trimmed : text;
    this.recordUserAndAck(s, displayContent, saved, options.clientMsgId);

    const promptBlocks = [{ type: 'text', text: promptText }];
    for (const a of saved) {
      if (a.inline && a.data) {
        promptBlocks.push({ type: 'image', mimeType: a.mime, data: a.data });
      }
    }

    if (s.currentTurn) {
      s.queue.push({ promptBlocks, promptText });
      const cancel = this.cancelFor(s);
      if (s.currentTurn.cancelled || cancel.cancelling) {
        cancel.hurry();
        this.setStatus(s, 'working', 'Finishing cancel…');
      } else {
        this.commitEvent(s, { type: 'bridge', subtype: 'note', message: 'Queued message — will run right after the current turn.' });
      }
      return;
    }

    const startTurn = () => {
      const turnPromise = this.executeTurn(s, {
        promptBlocks,
        promptText,
        subFallbackAttempted: false,
        apiSpilloverAttempted: false,
      });
      void turnPromise.catch((err) => console.error('executeTurn error:', err));
    };
    if (options.deferExecution) {
      this.setStatus(s, 'working', 'Thinking');
      queueMicrotask(startTurn);
    } else {
      startTurn();
    }
  }

  recordUserAndAck(s, displayContent, savedAttachments, clientMsgId) {
    const ev = {
      type: 'user',
      message: { role: 'user', content: displayContent },
      local: true,
      ...(savedAttachments.length
        ? { attachments: savedAttachments.map(({ name, mime, size, path: p }) => ({ name, mime, size, path: p })) }
        : {}),
    };
    const res = this.commitEvent(s, ev, clientMsgId ? `user:${clientMsgId}` : null);
    if (clientMsgId) this.store.recordClientMsg(s.id, clientMsgId, res.seq);
  }

  /** Shares a start already under way: a cancelled turn leaves its own running for the next one. */
  async ensureAcpSession(s, route) {
    while (s.starting) {
      if (s.starting.billing === route.billing) return s.starting.promise;
      await s.starting.promise.catch(() => {});
    }
    const starting = { billing: route.billing, promise: this.startAcpSession(s, route) };
    s.starting = starting;
    try { return await starting.promise; } finally { if (s.starting === starting) s.starting = null; }
  }

  async startAcpSession(s, route) {
    const worker = await this.acpPool.getWorker(route.billing);
    if (s.boundWorker === worker && s.cliSessionId) {
      return worker;
    }
    // Detach previous worker registration if billing switched or previous worker crashed
    if (s.boundWorker && s.boundWorker !== worker && s.cliSessionId) {
      s.boundWorker.unregisterSession(s.cliSessionId);
    }

    const attachDir = path.join(this.paths.attachmentsDir, s.id);
    fs.mkdirSync(attachDir, { recursive: true, mode: 0o700 });
    const additionalDirectories = [attachDir];

    let sessionResult = null;
    if (s.cliSessionId) {
      try {
        sessionResult = await worker.resumeSession({
          sessionId: s.cliSessionId,
          cwd: s.cwd,
          additionalDirectories,
        });
      } catch {
        sessionResult = null;
      }
    }
    if (!sessionResult) {
      sessionResult = await worker.newSession({ cwd: s.cwd, additionalDirectories });
      s.cliSessionId = sessionResult.sessionId;
    }

    s.started = true;
    s.boundWorker = worker;
    s.appliedModelId = sessionResult?.models?.currentModelId ?? null;
    s.appliedMode = sessionResult?.modes?.currentModeId ?? null;
    s.appliedThoughtLevel = null;

    worker.registerSession(s.cliSessionId, {
      onUpdate: (update) => this.onAcpUpdate(s, update),
      onPermission: (rpcId, params) => this.onAcpPermission(s, worker, rpcId, params),
      onElicitation: (rpcId, params) => this.onAcpElicitation(s, worker, rpcId, params),
    });

    return worker;
  }

  async applySessionOptions(s, worker, route) {
    const acpMode = mapAppModeToAcpMode(s.mode);
    if (acpMode !== s.appliedMode) {
      try {
        await worker.setMode(s.cliSessionId, acpMode);
        s.appliedMode = acpMode;
      } catch {}
    }

    const { modelId, thoughtLevel } = resolveAcpModelSelection(worker.availableModels, route.model, route.effort, route.billing);
    if (modelId && modelId !== s.appliedModelId) {
      await worker.setModel(s.cliSessionId, modelId);
      s.appliedModelId = modelId;
      s.effectiveModel = modelId;
    } else if (!route.model) {
      s.effectiveModel = s.appliedModelId ?? null;
    } else {
      s.effectiveModel = route.model;
    }
    if (thoughtLevel && thoughtLevel !== s.appliedThoughtLevel) {
      try {
        await worker.setConfigOption(s.cliSessionId, 'thought_level', thoughtLevel);
        s.appliedThoughtLevel = thoughtLevel;
      } catch {}
    }
  }

  flushTurnText(s, turn, extra = {}) {
    const text = turn.textBuf;
    turn.textBuf = '';
    if (!text || !text.trim()) return false;
    turn.msgSeq += 1;
    const dedupeKey = `${turn.turnId}:msg:${turn.msgSeq}`;
    this.commitEvent(s, {
      type: 'assistant',
      uuid: dedupeKey,
      billing: turn.billing,
      message: {
        id: dedupeKey,
        role: 'assistant',
        model: s.effectiveModel ?? 'agy',
        content: [{ type: 'text', text }],
        ...extra,
      },
    }, dedupeKey);
    turn.hadText = true;
    return true;
  }

  onAcpUpdate(s, update) {
    const type = update?.sessionUpdate;
    if (!type) return;
    // What was still on its way when the turn was cancelled.
    if (ACP_OUTPUT.has(type) && !this.cancelFor(s).admit()) return;
    let turn = s.currentTurn;
    if (!turn && (type === 'agent_message_chunk' || type === 'tool_call' || type === 'tool_call_update')) {
      turn = {
        turnId: `t-${randomUUID().slice(0, 12)}`,
        billing: s.billing ?? 'sub',
        startedAt: Date.now(),
        textBuf: '',
        msgSeq: 0,
        toolSeq: 0,
        tools: new Map(),
        hadText: false,
        cancelled: false,
        stopped: false,
        autonomousWakeup: true,
        worker: s.boundWorker,
        clock: processClock(),
      };
      this.cancelFor(s).begin();
      s.currentTurn = turn;
      this.setStatus(s, 'working', 'Thinking');
    }

    if (type === 'agent_thought_chunk') {
      if (s.status === 'working' && s.lastActivity !== 'Thinking…') {
        s.lastActivity = 'Thinking…';
        s.updatedAt = Date.now();
        this.broadcast({ ev: 'session', session: this.summary(s) });
      }
      return;
    }

    if (type === 'agent_message_chunk') {
      const text = update?.content?.text ?? (typeof update?.content === 'string' ? update.content : '');
      if (!text || !turn) return;
      turn.textBuf += text;
      this.sendToSubscribers(s.id, {
        ev: 'cli',
        sid: s.id,
        msg: { type: 'stream_event', text_delta: text },
      });
      return;
    }

    if (type === 'tool_call') {
      if (!turn) return;
      this.flushTurnText(s, turn);
      const toolCallId = update.toolCallId || `tool-${++turn.toolSeq}`;
      if (turn.tools.has(toolCallId)) return;
      const name = update.name || update.title || 'Tool';
      const input = parseToolInput(update.args ?? update.rawInput ?? {});
      turn.tools.set(toolCallId, { name, input, closed: false });
      const dedupeKey = `${turn.turnId}:tool_use:${toolCallId}`;
      this.commitEvent(s, {
        type: 'assistant',
        uuid: dedupeKey,
        message: { role: 'assistant', content: [{ type: 'tool_use', id: toolCallId, name, input }] },
      }, dedupeKey);
      s.lastActivity = describeToolInput(name, input, update.title);
      s.updatedAt = Date.now();
      this.broadcast({ ev: 'session', session: this.summary(s) });
      if (SWARM_TOOLS.has(name)) this.syncSwarmState(s, true);
      return;
    }

    if (type === 'tool_call_update') {
      if (!turn) return;
      const toolCallId = update.toolCallId;
      if (!toolCallId) return;
      let rec = turn.tools.get(toolCallId);
      if (!rec) {
        const name = update.name || update.title || 'Tool';
        const input = parseToolInput(update.args ?? update.rawInput ?? {});
        rec = { name, input, closed: false };
        turn.tools.set(toolCallId, rec);
        this.flushTurnText(s, turn);
        const tuKey = `${turn.turnId}:tool_use:${toolCallId}`;
        this.commitEvent(s, {
          type: 'assistant',
          uuid: tuKey,
          message: { role: 'assistant', content: [{ type: 'tool_use', id: toolCallId, name, input }] },
        }, tuKey);
      }
      const status = String(update.status || '');
      if (!rec.closed && (status === 'completed' || status === 'failed' || status === 'error' || status === 'cancelled')) {
        rec.closed = true;
        const isErr = status === 'failed' || status === 'error' || status === 'cancelled' || Boolean(update.isError);
        const outText = extractAcpToolOutputText(update);
        const acpImages = extractAcpToolImages(update);
        let content = extractViewedImage(rec.name, rec.input, isErr, outText);
        if (acpImages.length) {
          const textArr = typeof content === 'string' && content ? [{ type: 'text', text: content }] : (Array.isArray(content) ? content : []);
          content = [...textArr, ...acpImages];
        }
        const trKey = `${turn.turnId}:tool_res:${toolCallId}`;
        this.commitEvent(s, {
          type: 'user',
          uuid: trKey,
          message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolCallId, content, is_error: isErr }] },
        }, trKey);
        if (SWARM_TOOLS.has(rec.name)) this.syncSwarmState(s, true);
      }
      return;
    }

    if (type === 'current_mode_update' && update.currentModeId) {
      s.appliedMode = update.currentModeId;
    }
  }

  onAcpPermission(s, worker, rpcId, params) {
    if (!this.cancelFor(s).admit()) {
      worker.replyPermission(rpcId, { outcome: { outcome: 'cancelled' } });
      return;
    }
    const tc = params?.toolCall ?? {};
    const options = Array.isArray(params?.options) ? params.options : [];
    const name = tc.name || tc.title || 'Tool';
    const input = parseToolInput(tc.args ?? tc.rawInput ?? {});
    const isQuestion = name === 'ask_question' || name === 'AskUserQuestion';

    const pickAllow = (always) => {
      if (always) {
        return options.find((o) => o.kind === 'allow_always')
          ?? options.find((o) => o.kind === 'allow_once' || /allow/i.test(o.optionId || o.name || ''))
          ?? options[0];
      }
      return options.find((o) => o.kind === 'allow_once')
        ?? options.find((o) => o.kind === 'allow_always' || /allow/i.test(o.optionId || o.name || ''))
        ?? options[0];
    };
    const pickReject = (always) => {
      if (always) {
        return options.find((o) => o.kind === 'reject_always')
          ?? options.find((o) => o.kind === 'reject_once' || /deny|reject/i.test(o.optionId || o.name || ''));
      }
      return options.find((o) => o.kind === 'reject_once')
        ?? options.find((o) => o.kind === 'reject_always' || /deny|reject/i.test(o.optionId || o.name || ''));
    };

    if (s.mode === 'bypassPermissions' && !isQuestion) {
      const opt = pickAllow(false);
      worker.replyPermission(rpcId, opt
        ? { outcome: { outcome: 'selected', optionId: opt.optionId } }
        : { outcome: { outcome: 'cancelled' } });
      return;
    }
    if (s.mode === 'dontAsk') {
      const opt = pickReject(false);
      worker.replyPermission(rpcId, opt
        ? { outcome: { outcome: 'selected', optionId: opt.optionId } }
        : { outcome: { outcome: 'cancelled' } });
      return;
    }

    const requestId = `perm-${rpcId}-${randomUUID().slice(0, 8)}`;
    const canAlways = options.some((o) => o.kind === 'allow_always');
    const controlReq = {
      type: 'control_request',
      request_id: requestId,
      request: {
        subtype: 'can_use_tool',
        tool_name: name,
        display_name: tc.title && tc.title !== name ? `${name}: ${tc.title}` : name,
        input,
        ...(canAlways ? { permission_suggestions: [{ type: 'addRules' }] } : {}),
      },
    };
    s.pending.set(requestId, { rpcId, worker, options, controlReq, pickAllow, pickReject });
    this.commitEvent(s, controlReq, `perm:${requestId}`);
    this.broadcast({ ev: 'approval', sid: s.id, title: s.title, request: controlReq });
    this.setStatus(s, 'needs_approval', `Approve ${name}`);
  }

  onAcpElicitation(s, worker, rpcId, params) {
    if (!this.cancelFor(s).admit()) {
      worker.replyElicitation(rpcId, { action: 'cancel' });
      return;
    }
    if (s.currentTurn) this.flushTurnText(s, s.currentTurn);
    const parsed = elicitationParamsToQuestions(params);
    if (!parsed.questions.length) {
      worker.replyElicitation(rpcId, { action: 'decline' });
      return;
    }
    const requestId = `elicit-${rpcId}-${randomUUID().slice(0, 8)}`;
    const controlReq = {
      type: 'control_request',
      request_id: requestId,
      request: {
        subtype: 'can_use_tool',
        tool_name: 'ask_question',
        display_name: 'ask_question',
        input: { questions: parsed.questions },
      },
    };
    s.pending.set(requestId, { kind: 'elicitation', rpcId, worker, parsed, controlReq });
    this.commitEvent(s, controlReq, `perm:${requestId}`);
    this.broadcast({ ev: 'approval', sid: s.id, title: s.title, request: controlReq });
    this.setStatus(s, 'needs_approval', parsed.questions[0]?.question?.slice(0, 120) || 'AGY has a question');
  }

  answerPermission(s, requestId, decision, always = false, _message = null, answers = null) {
    const entry = s.pending.get(requestId);
    if (!entry) return false;
    s.pending.delete(requestId);
    if (entry.kind === 'elicitation') {
      const result = buildElicitationResult(entry.parsed, decision, answers);
      entry.worker.replyElicitation(entry.rpcId, result);
      this.commitEvent(s, {
        type: 'bridge',
        subtype: 'permission_answer',
        request_id: requestId,
        decision: result.action === 'accept' ? 'allow' : 'deny',
        always: false,
      }, `perm_ans:${requestId}`);
      if (s.pending.size === 0 && s.currentTurn) {
        this.setStatus(s, 'working', result.action === 'accept' ? 'Answered' : 'Skipped');
      } else {
        this.persist(s);
        this.broadcast({ ev: 'session', session: this.summary(s) });
      }
      return true;
    }
    const opt = decision === 'allow' ? entry.pickAllow(always) : entry.pickReject(always);
    entry.worker.replyPermission(entry.rpcId, opt
      ? { outcome: { outcome: 'selected', optionId: opt.optionId } }
      : { outcome: { outcome: 'cancelled' } });
    this.commitEvent(s, {
      type: 'bridge',
      subtype: 'permission_answer',
      request_id: requestId,
      decision,
      always: !!always,
    }, `perm_ans:${requestId}`);
    if (s.pending.size === 0 && s.currentTurn) {
      this.setStatus(s, 'working', decision === 'allow' ? 'Approved' : 'Denied');
    } else {
      this.persist(s);
      this.broadcast({ ev: 'session', session: this.summary(s) });
    }
    return true;
  }

  closeUnfinishedTools(s, turn, reason, isError = true) {
    if (!turn) return;
    for (const [toolCallId, rec] of turn.tools.entries()) {
      if (rec.closed) continue;
      rec.closed = true;
      const trKey = `${turn.turnId}:tool_res:${toolCallId}`;
      this.commitEvent(s, {
        type: 'user',
        uuid: trKey,
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolCallId, content: reason, is_error: isError }] },
      }, trKey);
    }
  }

  cancelAllPending(s) {
    for (const [reqId, entry] of s.pending.entries()) {
      if (entry.kind === 'elicitation') entry.worker.replyElicitation(entry.rpcId, { action: 'cancel' });
      else entry.worker.replyPermission(entry.rpcId, { outcome: { outcome: 'cancelled' } });
      this.commitEvent(s, { type: 'control_cancel_request', request_id: reqId }, `perm_cancel:${reqId}`);
      this.broadcast({ ev: 'approval_done', sid: s.id, requestId: reqId });
    }
    s.pending.clear();
  }

  async executeTurn(s, { promptBlocks, promptText, subFallbackAttempted = false, apiSpilloverAttempted = false }) {
    const route = this.resolveRoute(s);
    const prevBilling = s.billing;
    const prevEffectiveModel = s.effectiveModel;
    s.billing = route.billing;
    s.effectiveModel = route.model ?? s.model;

    if (route.billing === 'sub') {
      if (route.reason === 'subscription') {
        if (prevBilling === 'api' && s.spilloverNotified) {
          this.commitEvent(s, { type: 'bridge', subtype: 'note', message: 'Subscription quota reset — switched back to Google subscription.' });
        } else if (s.subFallbackNotified && prevEffectiveModel !== route.model) {
          this.commitEvent(s, { type: 'bridge', subtype: 'note', message: `Subscription quota reset — switched back to ${route.model ?? 'primary model'}.` });
        }
        s.subFallbackNotified = false;
        s.spilloverNotified = false;
      } else if (route.reason === 'hybrid_sub_fallback' && !s.subFallbackNotified) {
        s.spilloverNotified = false;
        s.subFallbackNotified = true;
        this.commitEvent(s, {
          type: 'bridge',
          subtype: 'note',
          message: 'Subscription quota full — continuing on Google Subscription (Gemini 4 Hydrogen) until primary quota resets.',
        });
      }
    } else if (route.reason === 'hybrid_spillover' && !s.spilloverNotified) {
      s.spilloverNotified = true;
      this.commitEvent(s, {
        type: 'bridge',
        subtype: 'note',
        message: 'Subscription quota full — running on Gemini API (Gemini 4 Hydrogen) until subscription quota resets.',
      });
    }

    const turnId = `t-${randomUUID().slice(0, 12)}`;
    const turn = {
      turnId,
      billing: route.billing,
      startedAt: Date.now(),
      textBuf: '',
      msgSeq: 0,
      toolSeq: 0,
      tools: new Map(),
      hadText: false,
      cancelled: false,
      stopped: false,
      worker: null,
      clock: processClock(),
    };
    s.currentTurn = turn;
    this.setStatus(s, 'working', 'Thinking');

    const cancel = this.cancelFor(s);
    const token = cancel.begin();
    try {
      // Cancelled while starting: agy never hears of the prompt.
      let res = { stopReason: 'cancelled' };
      const ready = await cancel.guard(this.ensureAcpSession(s, route), token, 'start');
      const set = ready.cancelled ? ready : await cancel.guard(this.applySessionOptions(s, ready.value, route), token, 'start');
      if (!set.cancelled && !token.cancelled && !s.archived) {
        turn.worker = ready.value;
        res = (await cancel.guard(turn.worker.prompt(s.cliSessionId, promptBlocks), token)).value ?? res;
      }
      this.flushTurnText(s, turn);
      this.cancelAllPending(s);

      if (turn.stopped || turn.cancelled || s.archived || res?.stopReason === 'cancelled') {
        await this.finishCancelledTurn(s, turn);
        return;
      }

      this.closeUnfinishedTools(s, turn, 'Completed', false);
      const u = res?.usage;
      let resultUsage;
      if (u && typeof u === 'object') {
        const inp = Number(u.inputTokens ?? u.input_tokens) || 0;
        const out = Number(u.outputTokens ?? u.output_tokens) || 0;
        const think = Number(u.thoughtTokens ?? u.thinking_tokens) || 0;
        const cacheRead = Number(u.cachedReadTokens ?? u.cache_read_input_tokens ?? u.cache_read_tokens) || 0;
        const cacheWrite = Number(u.cachedWriteTokens ?? u.cache_creation_input_tokens) || 0;
        // Include thinking tokens in outputTokens so session header matches Transcript TurnEndItem.
        const totalOut = out + think;
        const modelName = s.effectiveModel ?? s.model ?? 'agy';
        const costUsd = route.billing === 'api' ? estimateApiCostUsd(modelName, inp, totalOut, cacheRead) : 0;
        const recorded = this.store.recordTurnUsage(s.id, turnId, {
          ts: Date.now(),
          cwd: s.cwd,
          model: modelName,
          billing: route.billing,
          inputTokens: inp,
          outputTokens: totalOut,
          thinkingTokens: think,
          cacheReadTokens: cacheRead,
          cacheWriteTokens: cacheWrite,
          costUsd,
        });
        if (recorded) {
          const refreshed = this.store.getSession(s.id);
          if (refreshed) {
            s.inputTokens = refreshed.inputTokens;
            s.outputTokens = refreshed.outputTokens;
            s.thinkingTokens = refreshed.thinkingTokens;
            s.cacheReadTokens = refreshed.cacheReadTokens;
            s.requests = refreshed.requests;
            s.costUsd = refreshed.costUsd;
          }
          this.broadcast({ ev: 'usage_tick', sid: s.id, t: Date.now() });
        }
        resultUsage = {
          input_tokens: inp,
          output_tokens: out,
          thinking_tokens: think,
          cache_read_input_tokens: cacheRead,
          cache_creation_input_tokens: cacheWrite,
        };
      }

      this.commitEvent(s, {
        type: 'result',
        subtype: 'success',
        is_error: false,
        result: '',
        duration_ms: Date.now() - turn.startedAt,
        total_cost_usd: s.costUsd,
        ...(resultUsage ? { usage: resultUsage } : {}),
      }, `${turnId}:result`);

      s.currentTurn = null;
      this.syncSwarmState(s, true);
      this.setStatus(s, 'idle', 'Done');
      await this.drainQueue(s);
    } catch (err) {
      this.flushTurnText(s, turn);
      this.cancelAllPending(s);
      if (turn.stopped || turn.cancelled || s.archived) {
        await this.finishCancelledTurn(s, turn);
        return;
      }

      const errMsg = String(err?.message || err || 'Turn failed');
      if (isQuotaErrorText(errMsg)) {
        this.closeUnfinishedTools(s, turn, 'Usage limit reached', true);
        await this.quotaTracker.refresh(true).catch(() => {});
        if (!apiSpilloverAttempted && getConfiguredProvider(this.paths.stateDir, this.paths.agyDataDir) === 'hybrid' && route.billing === 'sub') {
          const spilled = await this.handleHybridSpillover(s, err, route, {
            promptBlocks,
            promptText,
            subFallbackAttempted,
            apiSpilloverAttempted,
          });
          if (spilled) return;
        }
        const now = Date.now();
        const resetAt = extractRetryAfterMs(err) ?? windowForModel(s.effectiveModel ?? s.model ?? 'agy', this.quotaTracker.limits?.windows)?.resetsAt ?? null;
        s.limitRetryMs = resetAt > now ? 0 : Math.min(s.limitRetryMs ? s.limitRetryMs * 2 : LIMIT_RETRY_MS, 60 * 60_000);
        s.resumeAt = resetAt > now ? resetAt + LIMIT_GRACE_MS : now + s.limitRetryMs;
        this.commitEvent(s, { type: 'result', subtype: 'error', is_error: true, result: errMsg, duration_ms: Date.now() - turn.startedAt }, `${turnId}:result`);
        s.currentTurn = null;
        this.setStatus(s, 'limited', resetAt > now ? 'Usage limit reached' : 'Rate limited');
        return;
      }

      if (!apiSpilloverAttempted && this.canTryHydrogenApiFallback(s, route, errMsg)) {
        this.closeUnfinishedTools(s, turn, 'Retrying on Gemini API', true);
        s.hydrogenSubUnsupported = true;
        s.currentTurn = null;
        this.commitEvent(s, {
          type: 'bridge',
          subtype: 'note',
          message: 'This Google subscription plan does not include Gemini 4 Hydrogen — continuing on Gemini API.',
        });
        await this.executeTurn(s, {
          promptBlocks,
          promptText,
          subFallbackAttempted: true,
          apiSpilloverAttempted: true,
        });
        return;
      }

      this.noteUnavailableModel(s, errMsg);
      this.closeUnfinishedTools(s, turn, errMsg.slice(0, 200), true);
      this.commitEvent(s, { type: 'result', subtype: 'error', is_error: true, result: errMsg, duration_ms: Date.now() - turn.startedAt }, `${turnId}:result`);
      s.currentTurn = null;
      this.setStatus(s, 'error', errMsg.slice(0, 120));
    }
  }

  async drainQueue(s) {
    if (s.archived || s.status !== 'idle' || s.currentTurn || !s.queue.length) return;
    const next = s.queue.shift();
    await this.executeTurn(s, { ...next, subFallbackAttempted: false, apiSpilloverAttempted: false });
  }

  canTryHydrogenApiFallback(s, route, errMsg) {
    if (route.billing !== 'sub' || s.hydrogenSubUnsupported) return false;
    if (!/gemini-4-hydrogen/i.test(errMsg) || !/not recognized|effort is not supported/i.test(errMsg)) return false;
    if (getConfiguredProvider(this.paths.stateDir, this.paths.agyDataDir) !== 'hybrid') return false;
    if (!getGeminiApiKey(this.paths.stateDir, this.paths.agyDataDir)) return false;
    const cap = getDailyApiLimitUsd(this.paths.stateDir);
    const spent = cap > 0 ? this.store.todayApiCostUsd() : 0;
    return !(cap > 0 && spent >= cap);
  }

  noteUnavailableModel(s, text) {
    if (!s.hydrogenNoticeShown && /gemini-4-hydrogen/.test(text) && /not recognized|effort is not supported/i.test(text)) {
      s.hydrogenNoticeShown = true;
      this.commitEvent(s, {
        type: 'bridge',
        subtype: 'note',
        message: 'Gemini 4 Hydrogen is not available on this Google subscription plan. Switch models or add a Gemini API key in Settings › AGY account (Hybrid or Gemini API mode).',
      });
      return;
    }
    if (s.carbonNoticeShown) return;
    if (!/gemini-4-carbon/.test(text) || !/not recognized|effort is not supported/i.test(text)) return;
    s.carbonNoticeShown = true;
    const msg = 'Gemini 4 Carbon is not available on this Google subscription plan. Switch models or add a Gemini API key in Settings › AGY account (Hybrid or Gemini API mode).';
    this.commitEvent(s, { type: 'bridge', subtype: 'note', message: msg });
  }

  async handleHybridSpillover(s, err, failedRoute, turnPayload) {
    const now = Date.now();
    const failedModel = s.effectiveModel ?? failedRoute.model ?? s.model ?? 'agy';
    const limits = this.quotaTracker.limits;
    const failedBucket = effectiveBucketForModel(failedModel, limits?.windows);
    const winResetAt = windowForModel(failedModel, limits?.windows)?.resetsAt;
    const errResetAt = extractRetryAfterMs(err);
    const resetAt = (errResetAt && errResetAt > now) ? errResetAt : (winResetAt > now ? winResetAt : null);
    s.bucketExhaustedUntil = { ...(s.bucketExhaustedUntil ?? {}), [failedBucket]: resetAt ? resetAt + LIMIT_GRACE_MS : now + 30 * 60_000 };

    const nextRoute = this.resolveRoute(s);
    if (nextRoute.reason === 'hybrid_sub_fallback' && !turnPayload.subFallbackAttempted) {
      s.subFallbackNotified = true;
      this.commitEvent(s, {
        type: 'bridge',
        subtype: 'note',
        message: 'Subscription limit reached — continuing on Google Subscription (Gemini 4 Hydrogen) until primary quota resets.',
      });
      s.currentTurn = null;
      await this.executeTurn(s, { ...turnPayload, subFallbackAttempted: true });
      return true;
    }
    if (nextRoute.reason === 'api_cap_reached') {
      const cap = getDailyApiLimitUsd(this.paths.stateDir);
      const spent = this.store.todayApiCostUsd();
      this.commitEvent(s, {
        type: 'bridge',
        subtype: 'note',
        message: `Daily Gemini API cap ($${cap.toFixed(2)}) reached ($${spent.toFixed(2)} used today) — waiting for Google subscription quota reset.`,
      });
      return false;
    }
    if (nextRoute.billing !== 'api' || turnPayload.apiSpilloverAttempted) return false;

    s.spilloverNotified = true;
    const baseModel = s.model ? String(s.model).replace(/-(low|medium|high|xhigh)$/, '') : null;
    const label = baseModel === 'gemini-4-carbon' ? 'Gemini 4 Carbon' : 'Gemini 4 Hydrogen';
    this.commitEvent(s, {
      type: 'bridge',
      subtype: 'note',
      message: `Subscription limit reached — continuing on Gemini API (${label}) until subscription quota resets.`,
    });
    s.currentTurn = null;
    await this.executeTurn(s, { ...turnPayload, subFallbackAttempted: true, apiSpilloverAttempted: true });
    return true;
  }

  async handleModelsSlashCommand(s) {
    this.setStatus(s, 'working', '/models');
    const catalog = await this.refreshModelsCatalog(true);
    if (!catalog?.models?.length) {
      this.runCliSlashCommand(s, '/models');
      return;
    }
    const lines = catalog.models.map((m) => {
      const effStr = m.efforts?.length ? ` [${m.efforts.map((e) => e.id).join(', ')}]` : ' [fixed]';
      return `- ${m.id} — ${m.label}${effStr}`;
    });
    const text = `Available models:\n${lines.join('\n')}`;
    this.commitEvent(s, { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] } });
    this.commitEvent(s, { type: 'result', subtype: 'success', is_error: false, result: '' });
    this.setStatus(s, 'idle', 'Done');
  }

  runCliSlashCommand(s, command) {
    this.setStatus(s, 'working', command);
    const geminiKey = this.resolveRoute(s).billing === 'api' ? getGeminiApiKey(this.paths.stateDir, this.paths.agyDataDir) : null;
    const env = {
      ...process.env,
      AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
      ...(process.env.CCM_AGY_DIR ? { ANTIGRAVITY_APP_DATA_DIR: this.paths.agyDataDir } : {}),
    };
    if (geminiKey) env.GEMINI_API_KEY = geminiKey;
    else delete env.GEMINI_API_KEY;

    execFile(this.paths.claudeBin, ['-p', command, '--output-format', 'text'], { cwd: s.cwd, env, timeout: 15_000 }, (err, stdout, stderr) => {
      let text = (stdout || stderr || err?.message || 'Done').trim();
      if (!err && /^\/help(\s|$)/i.test(command.trim())) {
        text = `${text}${EXTRA_HELP_FOOTER}`;
      }
      this.commitEvent(s, { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] } });
      this.commitEvent(s, { type: 'result', subtype: err ? 'error' : 'success', is_error: Boolean(err), result: '' });
      this.setStatus(s, 'idle', 'Done');
    });
  }

  runCliSubcommandSlash(s, rawCommand, parsed) {
    this.setStatus(s, 'working', rawCommand);
    const env = {
      ...process.env,
      AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
      ...(process.env.CCM_AGY_DIR ? { ANTIGRAVITY_APP_DATA_DIR: this.paths.agyDataDir } : {}),
    };
    execFile(this.paths.claudeBin, parsed.args, { cwd: s.cwd, env, timeout: 30_000 }, (err, stdout, stderr) => {
      const isError = Boolean(err);
      const text = formatCliSubcommandReply(parsed, stdout, stderr, isError);
      if (!isError && parsed.mutating && !s.currentTurn) {
        s.boundWorker = null;
        this.acpPool.recycle();
      }
      this.commitEvent(s, { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] } });
      this.commitEvent(s, { type: 'result', subtype: isError ? 'error' : 'success', is_error: isError, result: text });
      this.setStatus(s, 'idle', 'Done');
    });
  }

  async setMode(s, mode) {
    s.mode = mode;
    const label = mode === 'fast' || mode === 'acceptEdits'
      ? 'Fast mode: AGY executes edits directly without an upfront plan'
      : (mode === 'plan' ? 'Planning mode: AGY analyzes and creates a plan before making changes'
        : (mode === 'bypassPermissions' ? 'YOLO mode on: tools run without asking' : 'Agent mode: Ask first'));
    this.commitEvent(s, { type: 'bridge', subtype: 'note', message: label });
    if (s.boundWorker?.alive && s.cliSessionId) {
      const acpMode = mapAppModeToAcpMode(mode);
      if (acpMode !== s.appliedMode) {
        try {
          await s.boundWorker.setMode(s.cliSessionId, acpMode);
          s.appliedMode = acpMode;
        } catch {}
      }
    }
    if (mode === 'bypassPermissions' && s.pending.size) {
      for (const reqId of [...s.pending.keys()]) {
        this.answerPermission(s, reqId, 'allow', false);
        this.broadcast({ ev: 'approval_done', sid: s.id, requestId: reqId });
      }
    }
    this.setStatus(s, s.status);
  }

  async setModel(s, model) {
    s.model = model || null;
    const limits = this.quotaTracker.limits;
    const targetSubModel = s.model ?? 'agy';
    const nextBucket = effectiveBucketForModel(targetSubModel, limits?.windows);
    if (s.bucketExhaustedUntil?.[nextBucket] && limits?.windows?.length &&
        !isModelQuotaExhausted(targetSubModel, limits)) {
      delete s.bucketExhaustedUntil[nextBucket];
    }
    s.subFallbackNotified = false;
    if (!s.bucketExhaustedUntil?.[nextBucket] && !isModelQuotaExhausted(targetSubModel, limits)) {
      s.spilloverNotified = false;
    }
    const route = this.resolveRoute(s);
    s.billing = route.billing;
    s.effectiveModel = route.model ?? s.model;

    if (s.boundWorker?.alive && s.cliSessionId && s.boundWorker.billing === route.billing) {
      const { modelId } = resolveAcpModelSelection(s.boundWorker.availableModels, route.model, route.effort, route.billing);
      if (modelId && modelId !== s.appliedModelId) {
        try {
          await s.boundWorker.setModel(s.cliSessionId, modelId);
          s.appliedModelId = modelId;
          s.effectiveModel = modelId;
        } catch {}
      }
    }
    this.commitEvent(s, { type: 'bridge', subtype: 'note', message: `Model: ${s.model ?? 'default'}` });
    this.setStatus(s, s.status);
  }

  async setEffort(s, effort) {
    s.effort = effort || null;
    const route = this.resolveRoute(s);
    if (s.boundWorker?.alive && s.cliSessionId && s.boundWorker.billing === route.billing) {
      const { modelId, thoughtLevel } = resolveAcpModelSelection(s.boundWorker.availableModels, route.model, route.effort, route.billing);
      if (modelId && modelId !== s.appliedModelId) {
        try {
          await s.boundWorker.setModel(s.cliSessionId, modelId);
          s.appliedModelId = modelId;
          s.effectiveModel = modelId;
        } catch {}
      }
      if (thoughtLevel && thoughtLevel !== s.appliedThoughtLevel) {
        try {
          await s.boundWorker.setConfigOption(s.cliSessionId, 'thought_level', thoughtLevel);
          s.appliedThoughtLevel = thoughtLevel;
        } catch {}
      }
    }
    this.commitEvent(s, { type: 'bridge', subtype: 'note', message: `Reasoning effort: ${effort ?? 'model default'}` });
    this.setStatus(s, s.status);
  }

  setSwarmMode(s, on) {
    s.swarmMode = !!on;
    this.commitEvent(s, {
      type: 'bridge',
      subtype: 'note',
      message: s.swarmMode
        ? 'Swarm mode armed: your next message will dispatch a coordinator & parallel agent team.'
        : 'Swarm mode turned off.',
    });
    this.setStatus(s, s.status);
  }

  setAutoContinue(s, on) {
    s.autoContinue = !!on;
    this.commitEvent(s, {
      type: 'bridge',
      subtype: 'note',
      message: on ? 'Will continue automatically when usage limits reset' : "Won't continue automatically after usage limits",
    });
    this.setStatus(s, s.status);
    this.resumeIfDue(s);
  }

  async moveTo(s, dir) {
    const target = path.resolve(String(dir ?? '').replace(/^~(?=$|\/)/, os.homedir()));
    if (isChrootHomePath(target)) await ensureChrootHomeAccess(target, this.getRootAvailable());
    if (!fs.existsSync(target) || !fs.statSync(target).isDirectory()) throw new Error(`Not a folder: ${target}`);
    if (target === s.cwd) return;
    if (['working', 'needs_approval'].includes(s.status) || s.currentTurn) {
      throw new Error('AGY is busy in this task. Wait for it to finish, or stop it, then change the folder.');
    }
    if (s.boundWorker?.alive && s.cliSessionId) {
      await s.boundWorker.closeSession(s.cliSessionId);
      s.boundWorker = null;
    }
    const from = s.cwd;
    s.cwd = target;
    s.ports = [];
    this.commitEvent(s, { type: 'bridge', subtype: 'note', message: `Working folder: ${target} (was ${from})` });
    this.setStatus(s, s.status === 'stopped' || s.status === 'error' ? 'idle' : s.status);
  }

  cancelFor(s) {
    s.cancel ??= new CancelController({
      onNudge: () => this.nudgeCancel(s),
      onForce: (reason) => this.forceStopTurn(s, reason),
      onQuiet: () => { void this.finishCancelledTurn(s, s.currentTurn); },
    });
    return s.cancel;
  }

  /**
   * Ends the current turn: at once for the user, and for agy as soon as it lets go, by force if it
   * doesn't (see CancelController). [force], or asking again, skips the wait.
   */
  async interrupt(s, { force = false } = {}) {
    s.queue.length = 0;
    const turn = s.currentTurn;
    if (!turn) {
      this.cancelAllPending(s);
      this.broadcast({ ev: 'session', session: this.summary(s) }); // the app is behind
      return;
    }
    if (turn.cancelled || turn.stopped) {
      this.cancelFor(s).request({ force });
      return;
    }
    turn.cancelled = true;
    this.cancelTurn(s, turn, 'Interrupted', { force });
    if (s.currentTurn === turn) this.setStatus(s, 'working', 'Stopping…');
  }

  /** Tells agy, finishes the turn in the transcript and starts waiting for agy to let go of it. */
  cancelTurn(s, turn, reason, { force = false } = {}) {
    turn.worker?.cancel(s.cliSessionId); // before the replies, or agy would carry on from those
    this.cancelAllPending(s);
    this.commitCancelled(s, turn, reason);
    this.cancelFor(s).request({ force, awaitReply: !turn.autonomousWakeup });
  }

  commitCancelled(s, turn, reason) {
    this.flushTurnText(s, turn);
    this.closeUnfinishedTools(s, turn, reason, true);
    this.commitEvent(s, {
      type: 'result',
      subtype: 'cancelled',
      is_error: false,
      result: reason,
      duration_ms: Date.now() - turn.startedAt,
    }, `${turn.turnId}:result`);
  }

  /** agy hasn't reacted: it may have missed the cancel, or be waiting on a command it started. */
  nudgeCancel(s) {
    const turn = s.currentTurn;
    if (!turn?.worker) return;
    turn.worker.cancel(s.cliSessionId);
    // The worker is shared, so only a turn that has it to itself can tell which commands are its own.
    if (turn.worker.activeTurns.size <= 1) signalToolsSince(turn.worker.pid, turn.clock, 'SIGTERM');
  }

  /** Leaves agy's process behind; the next message resumes the session in another. */
  forceStopTurn(s, reason) {
    const turn = s.currentTurn;
    if (turn?.worker) {
      if (s.boundWorker === turn.worker) s.boundWorker = null;
      this.acpPool.retire(turn.worker, s.cliSessionId);
      this.commitEvent(s, {
        type: 'bridge',
        subtype: 'note',
        message: reason === 'timeout' ? 'AGY did not stop in time, so its process was ended. The task continues with your next message.'
          : "AGY's process was ended. The task continues with your next message.",
      });
    }
    if (turn?.autonomousWakeup) void this.finishCancelledTurn(s, turn);
    else this.cancelFor(s).settle(); // releases executeTurn(), which finishes the turn
  }

  /** agy is done with a cancelled or stopped turn, or gone. */
  async finishCancelledTurn(s, turn) {
    this.cancelFor(s).settle();
    if (!turn || s.currentTurn !== turn) return;
    if (!s.archived) this.commitCancelled(s, turn, turn.stopped ? 'Stopped' : 'Interrupted');
    s.currentTurn = null;
    if (s.archived) return;
    if (turn.stopped && !s.queue.length) { this.setStatus(s, 'stopped', 'Stopped'); return; }
    this.setStatus(s, 'idle', 'Interrupted');
    await this.drainQueue(s);
  }

  async stop(s) {
    s.resumeAt = null;
    s.limitRetryMs = 0;
    s.queue.length = 0;
    const turn = s.currentTurn;
    const worker = s.boundWorker;
    s.boundWorker = null;
    if (turn && !turn.stopped) {
      const cancelling = turn.cancelled;
      turn.stopped = true;
      if (!cancelling) this.cancelTurn(s, turn, 'Stopped');
    }
    this.cancelAllPending(s);
    this.setStatus(s, 'stopped', 'Stopped');
    // Not waited for: a stuck agy wouldn't answer.
    if (worker?.alive && s.cliSessionId) void worker.closeSession(s.cliSessionId);
  }

  async archive(s) {
    s.archived = true;
    await this.stop(s);
    this.sessions.delete(s.id);
    this.store.deleteSession(s.id);
    for (const ext of ['.json', '.jsonl']) fs.rm(path.join(this.paths.sessionsDir, s.id + ext), { force: true }, () => {});
    fs.rm(path.join(this.paths.attachmentsDir, s.id), { recursive: true, force: true }, () => {});
    fs.rm(path.join(this.paths.imagesDir, s.id), { recursive: true, force: true }, () => {});
    this.broadcast({ ev: 'removed', sid: s.id });
    this.syncTermuxWakeLock();
  }

  resumeIfDue(s) {
    if (!s.autoContinue || s.status !== 'limited' || !s.resumeAt || s.archived || s.currentTurn) return;
    if (Date.now() < s.resumeAt) return;
    this.commitEvent(s, { type: 'bridge', subtype: 'note', message: 'Usage limit reset: continuing automatically' });
    this.sendUser(s, CONTINUE_PROMPT).catch(() => {});
  }

  resumeDueAll() {
    for (const s of this.sessions.values()) {
      this.resumeIfDue(s);
    }
  }

  syncHybridWithLimits() {
    const limits = this.quotaTracker.limits;
    if (getConfiguredProvider(this.paths.stateDir, this.paths.agyDataDir) !== 'hybrid' || !limits?.windows?.length) return;
    const now = Date.now();
    for (const s of this.sessions.values()) {
      let changed = false;
      for (const [bucket, until] of Object.entries(s.bucketExhaustedUntil ?? {})) {
        if (!(until > now) || !isModelQuotaExhausted(probeModelForBucket(bucket, s.model), limits)) {
          delete s.bucketExhaustedUntil[bucket];
          changed = true;
        }
      }
      for (const checkModel of [s.model || s.effectiveModel || 'agy', HYBRID_SPILLOVER_MODEL]) {
        const win = windowForModel(checkModel, limits.windows);
        if (!win) continue;
        const exhausted = !win.disabled && !(win.resetsAt > 0 && win.resetsAt <= now) && (win.utilization ?? 0) >= 1;
        if (exhausted && win.resetsAt > now) {
          const b = effectiveBucketForModel(checkModel, limits.windows);
          const nextUntil = win.resetsAt + LIMIT_GRACE_MS;
          if (s.bucketExhaustedUntil[b] !== nextUntil) {
            s.bucketExhaustedUntil[b] = nextUntil;
            changed = true;
          }
        }
      }
      if (changed) {
        const desired = this.resolveRoute(s);
        s.billing = desired.billing;
        s.effectiveModel = desired.model ?? s.model;
        this.persist(s);
        if (this.hasClients()) this.broadcast({ ev: 'session', session: this.summary(s) });
      }
    }
  }

  syncSwarmState(s, force = false) {
    const state = readSwarmState(this.paths.agyDataDir, s.cliSessionId ?? s.id);
    const sig = state?.signature ?? null;
    if (!force && sig === s.lastSwarmSig) return;
    s.lastSwarmSig = sig;
    if (!state) return;
    this.broadcast({ ev: 'session', session: this.summary(s) });
    this.sendToSubscribers(s.id, { ev: 'swarm_board', sid: s.id, swarm: state.summary, messages: state.messages });
  }

  syncAllSwarmStates() {
    if (!this.hasClients()) return;
    for (const s of this.sessions.values()) {
      if (s.cliSessionId) this.syncSwarmState(s, false);
    }
  }

  async updatePorts() {
    if (this.checkingPorts || !this.hasClients()) return;
    this.checkingPorts = true;
    try {
      const ports = await taskPorts(this.getRootAvailable(), {
        sessions: [...this.sessions.values()],
        workerPids: this.acpPool.activePids(),
      });
      for (const s of this.sessions.values()) {
        const now = [...(ports.get(s.id) ?? [])].sort((a, b) => a - b);
        if (now.join() === (s.ports ?? []).join()) continue;
        s.ports = now;
        this.broadcast({ ev: 'session', session: this.summary(s) });
      }
    } finally {
      this.checkingPorts = false;
    }
  }

  onWorkerExit(worker, code, signal, stderr) {
    for (const s of this.sessions.values()) {
      if (s.boundWorker !== worker) continue;
      s.boundWorker = null;
      this.cancelAllPending(s);
      if (s.currentTurn && !s.currentTurn.stopped && !s.currentTurn.cancelled) {
        const turn = s.currentTurn;
        this.flushTurnText(s, turn);
        this.closeUnfinishedTools(s, turn, `agy acp exited (${code ?? signal})`, true);
        s.currentTurn = null;
        this.commitEvent(s, {
          type: 'bridge',
          subtype: 'error',
          message: `ACP worker exited unexpectedly (${code ?? signal}). ${String(stderr || '').trim().slice(-400)}`,
        });
        this.setStatus(s, 'error', 'ACP worker exited');
      }
    }
  }

  onAuthOrProxyChanged({ clearCooldowns = false } = {}) {
    for (const s of this.sessions.values()) {
      s.hydrogenSubUnsupported = false;
      if (clearCooldowns) {
        s.bucketExhaustedUntil = {};
        s.subFallbackNotified = false;
        s.spilloverNotified = false;
      }
      if (!s.currentTurn) {
        s.boundWorker = null;
        if (s.status === 'idle' && !s.spilloverNotified && !s.hasActiveBucketCooldown()) {
          const desired = this.resolveRoute(s);
          s.billing = desired.billing;
          s.effectiveModel = desired.model ?? s.model;
          this.persist(s);
          this.broadcast({ ev: 'session', session: this.summary(s) });
        }
      }
    }
    this.acpPool.recycle();
  }

  syncTermuxWakeLock() {
    if (process.env.CCM_DISABLE_WAKELOCK === '1') return;
    const shouldHold = [...this.sessions.values()].some((s) => s.status === 'working' || s.currentTurn !== null);
    if (shouldHold === this.termuxWakeLockHeld) return;
    const bin = shouldHold
      ? '/data/data/com.termux/files/usr/bin/termux-wake-lock'
      : '/data/data/com.termux/files/usr/bin/termux-wake-unlock';
    if (!fs.existsSync(bin)) return;
    this.termuxWakeLockHeld = shouldHold;
    execFile(bin, [], { timeout: 5_000 }, () => {});
  }
}
