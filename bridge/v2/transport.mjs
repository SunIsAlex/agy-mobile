import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { ENGINE, VERSION } from './config.mjs';
import { getAuthStatus, getConfiguredProvider, getDailyApiLimitUsd, getGeminiApiKey, saveGeminiApiKey, setAgyModelProvider, setAutoRenewEnabled, setDailyApiLimitUsd } from './auth-quota.mjs';
import {
  IMAGE_MIME,
  IMAGE_REF,
  listCliSessions,
  listDirectory,
  listProcesses,
  listRepos,
  makeFolder,
  restartProcess,
  scanExternalUsageRecords,
  signalProcess,
  workingDiff,
} from './host-tools.mjs';
import { getProxyConfig, saveProxyConfig, testProxyConnection } from './proxy.mjs';
import { readSwarmState } from './swarm.mjs';
import { VoiceStream } from '../voice.mjs';
import { normalizeEffortId } from '../model-catalog.mjs';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_WS_PAYLOAD = 32 * 1024 * 1024;
const HTTP_START_RE = /^(GET|POST|HEAD|PUT|DELE|OPTI|PATC)/;

function buildWsFrame(opcode, payloadBuf) {
  const payload = Buffer.isBuffer(payloadBuf) ? payloadBuf : Buffer.from(payloadBuf ?? '', 'utf8');
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.allocUnsafe(4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

function extractHttpToken(req, urlObj) {
  const auth = req.headers.authorization;
  if (typeof auth === 'string' && /^Bearer\s+/i.test(auth)) {
    return auth.replace(/^Bearer\s+/i, '').trim();
  }
  const q = urlObj?.searchParams?.get('token');
  return q ? q.trim() : null;
}

export class ClientSession {
  constructor(conn, ctx) {
    this.conn = conn;
    this.ctx = ctx;
    this.authed = false;
    this.subs = new Set();
    this.voices = new Map();
    this.helloTimer = setTimeout(() => {
      if (!this.authed) this.conn.destroy();
    }, 10_000);
    this.helloTimer.unref?.();
  }

  send(obj) {
    this.conn.sendJson(obj);
  }

  onClose() {
    clearTimeout(this.helloTimer);
    this.ctx.clients.delete(this);
    this.ctx.terminals.detachClient(this);
    for (const v of this.voices.values()) v.cancel();
    this.voices.clear();
  }

  async onMessage(msg) {
    const { opts, paths, store, sessions, acpPool, quotaTracker, terminals, getRootAvailable, getCarbonGatewayUrl, tokenMatches } = this.ctx;
    if (!this.authed) {
      if (msg.op === 'hello' && tokenMatches(msg.token)) {
        this.authed = true;
        clearTimeout(this.helloTimer);
        this.ctx.clients.add(this);
        this.send({
          ev: 'hello',
          version: VERSION,
          engine: ENGINE,
          protocol: 'acp',
          transport: this.conn.transportName,
          capabilities: ['ws', 'http_images', 'delta_sync', 'client_msg_id', 'hot_model_switch', 'dynamic_models', 'force_interrupt'],
          host: os.hostname(),
          platform: process.platform,
          roots: opts.roots,
          root: getRootAvailable(),
        });
        this.send({ ev: 'sessions', sessions: sessions.summaries() });
        if (quotaTracker.limits) this.send({ ev: 'limits', limits: quotaTracker.limits });
        if (sessions.modelsCatalog?.models?.length > 0) {
          this.send({
            ev: 'models',
            models: sessions.modelsCatalog.models,
            efforts: sessions.modelsCatalog.efforts,
            updatedAt: sessions.modelsCatalog.updatedAt,
          });
        }
        quotaTracker.refresh(false).catch(() => {});
        sessions.refreshModelsCatalog(false).catch(() => {});
        for (const s of sessions.sessions.values()) {
          for (const entry of s.pending.values()) {
            this.send({ ev: 'approval', sid: s.id, title: s.title, request: entry.controlReq });
          }
        }
      } else {
        this.send({ ev: 'error', message: 'Unauthorized' });
        this.conn.closeGracefully();
      }
      return;
    }

    const ref = msg.ref;
    const s = msg.sid ? sessions.get(msg.sid) : undefined;
    if (msg.sid && !s) {
      this.send({ ev: 'error', ref, message: 'Unknown session' });
      return;
    }

    switch (msg.op) {
      case 'ping':
        this.send({ ev: 'pong', ref });
        break;
      case 'repos':
        this.send({ ev: 'repos', ref, repos: listRepos(opts.roots) });
        break;
      case 'models': {
        if (msg.refresh === true || !sessions.modelsCatalog?.models?.length) {
          await sessions.refreshModelsCatalog(true);
        } else {
          sessions.refreshModelsCatalog(false).catch(() => {});
        }
        this.send({
          ev: 'models',
          ref,
          models: sessions.modelsCatalog.models,
          efforts: sessions.modelsCatalog.efforts,
          updatedAt: sessions.modelsCatalog.updatedAt,
        });
        break;
      }
      case 'ls':
        this.send({ ev: 'ls', ref, ...(await listDirectory(opts.roots, msg.path, !!msg.showHidden, getRootAvailable())) });
        break;
      case 'mkdir': {
        const created = await makeFolder(opts.roots, msg.root, msg.name, { git: msg.git === true, parent: msg.parent }, getRootAvailable());
        this.send({ ev: 'repos', ref, repos: listRepos(opts.roots), created });
        break;
      }
      case 'sessions':
        this.send({ ev: 'sessions', ref, sessions: sessions.summaries() });
        break;
      case 'search_sessions': {
        const query = String(msg.query ?? '').trim();
        const results = await sessions.searchSessions(query, {
          limit: msg.limit,
          scope: typeof msg.scope === 'string' ? msg.scope : 'all',
          cwd: typeof msg.cwd === 'string' ? msg.cwd : '',
        });
        this.send({ ev: 'search_results', ref, query, results });
        break;
      }
      case 'start': {
        const created = await sessions.startSession({
          cwd: msg.cwd,
          prompt: msg.prompt,
          mode: msg.mode,
          model: msg.model || null,
          effort: msg.effort,
          attachments: msg.attachments,
          autoContinue: !!msg.autoContinue,
          swarm: !!msg.swarm,
          clientMsgId: msg.clientMsgId ? String(msg.clientMsgId) : null,
          onCreated: (s) => { this.subs.add(s.id); },
        });
        this.subs.add(created.id);
        this.send({ ev: 'started', ref, session: sessions.summary(created) });
        break;
      }
      case 'resume': {
        const id = String(msg.id ?? '');
        const resumed = sessions.importCliSession(id);
        this.subs.add(resumed.id);
        const summary = sessions.summary(resumed);
        this.ctx.broadcast({ ev: 'session', session: summary });
        this.send({ ev: 'started', ref, session: summary });
        break;
      }
      case 'subscribe': {
        sessions.syncFromCli(s);
        this.subs.add(s.id);
        const afterSeq = Number(msg.afterSeq ?? 0) || 0;
        const { mode, events, lastSeq } = store.getEventsAfter(s.id, afterSeq);
        const summary = sessions.summary(s);
        const pending = [...s.pending.values()].map((e) => e.controlReq);
        if (mode === 'delta' && afterSeq > 0) {
          this.send({ ev: 'events_delta', ref, sid: s.id, session: summary, events, lastSeq, pending });
        } else {
          this.send({ ev: 'history', ref, sid: s.id, session: summary, events, lastSeq, pending });
        }
        // Replay active mid-turn streaming delta so reconnecting mid-response stays live
        if (s.currentTurn?.textBuf) {
          this.send({ ev: 'cli', sid: s.id, msg: { type: 'stream_event', text_delta: s.currentTurn.textBuf } });
        }
        break;
      }
      case 'unsubscribe':
        this.subs.delete(s.id);
        break;
      case 'image': {
        const image = String(msg.image ?? '');
        if (!IMAGE_REF.test(image)) throw new Error('Bad image ref');
        let data;
        try {
          data = fs.readFileSync(path.join(paths.imagesDir, s.id, image)).toString('base64');
        } catch {
          throw new Error('That image is no longer on the bridge.');
        }
        this.send({ ev: 'image', ref, sid: s.id, image, mime: IMAGE_MIME[image.split('.').pop()], data });
        break;
      }
      case 'send':
        await sessions.sendUser(s, String(msg.text ?? ''), msg.attachments, {
          swarm: !!msg.swarm,
          clientMsgId: msg.clientMsgId ? String(msg.clientMsgId) : null,
        });
        break;
      case 'swarm_mode':
        sessions.setSwarmMode(s, !!msg.on);
        break;
      case 'swarm_board': {
        const state = readSwarmState(paths.agyDataDir, s.cliSessionId ?? s.id);
        this.send({ ev: 'swarm_board', ref, sid: s.id, swarm: state?.summary ?? null, messages: state?.messages ?? [] });
        break;
      }
      case 'cwd':
        await sessions.moveTo(s, msg.cwd);
        this.send({ ev: 'session', ref, session: sessions.summary(s) });
        break;
      case 'auto_continue':
        sessions.setAutoContinue(s, !!msg.on);
        break;
      case 'tick':
        sessions.resumeDueAll();
        this.send({ ev: 'tock', ref });
        break;
      case 'permission':
        if (!sessions.answerPermission(s, msg.requestId, msg.decision === 'allow' ? 'allow' : 'deny', !!msg.always, msg.message, msg.answers)) {
          this.send({ ev: 'error', ref, message: 'That request was already answered.' });
        }
        this.ctx.broadcast({ ev: 'approval_done', sid: s.id, requestId: msg.requestId });
        break;
      case 'mode':
        if (!['fast', 'acceptEdits', 'plan', 'default', 'auto', 'manual', 'dontAsk', 'bypassPermissions'].includes(msg.mode)) {
          throw new Error(`Unknown mode: ${msg.mode}`);
        }
        await sessions.setMode(s, msg.mode);
        break;
      case 'model':
        await sessions.setModel(s, msg.model ? String(msg.model) : null);
        break;
      case 'effort': {
        if (msg.effort != null) {
          if (!sessions.modelsCatalog?.efforts?.length && sessions.modelsRefreshInFlight) {
            await sessions.modelsRefreshInFlight.catch(() => {});
          }
          const norm = normalizeEffortId(String(msg.effort));
          if (!norm || !sessions.isSupportedEffort(norm)) {
            throw new Error(`Unknown effort: ${msg.effort}`);
          }
          await sessions.setEffort(s, norm);
        } else {
          await sessions.setEffort(s, null);
        }
        break;
      }
      case 'interrupt':
        await sessions.interrupt(s, { force: msg.force === true });
        break;
      case 'stop':
        await sessions.stop(s);
        break;
      case 'archive':
        await sessions.archive(s);
        break;
      case 'diff':
        this.send({ ev: 'diff', ref, sid: s.id, ...(await workingDiff(s.cwd)) });
        break;
      case 'term_open': {
        const term = terminals.open({
          cols: Number(msg.cols) || 80,
          rows: Number(msg.rows) || 24,
          kind: msg.kind,
          id: msg.id,
          fresh: !!msg.fresh,
          client: this,
          carbonGatewayUrl: getCarbonGatewayUrl(),
        });
        this.send({ ev: 'term_opened', ref, id: term.id, kind: term.kind, data: term.replay(), links: term.links });
        break;
      }
      case 'term_input':
        terminals.get(msg.id).write(msg.data);
        break;
      case 'term_resize':
        terminals.get(msg.id).resize(Number(msg.cols), Number(msg.rows));
        break;
      case 'term_detach':
        terminals.terminals.get(String(msg.id ?? ''))?.clients.delete(this);
        break;
      case 'term_close':
        terminals.get(msg.id).close();
        break;
      case 'auth':
        this.send({
          ev: 'auth',
          ref,
          auth: await getAuthStatus({
            stateDir: paths.stateDir,
            agyDataDir: paths.agyDataDir,
            claudeBin: paths.claudeBin,
            todayApiUsd: store.todayApiCostUsd(),
          }),
        });
        break;
      case 'renew_auth':
        await quotaTracker.refresh(true);
        this.send({
          ev: 'auth',
          ref,
          ok: true,
          auth: await getAuthStatus({
            stateDir: paths.stateDir,
            agyDataDir: paths.agyDataDir,
            claudeBin: paths.claudeBin,
            todayApiUsd: store.todayApiCostUsd(),
          }),
        });
        break;
      case 'set_auth': {
        if (typeof msg.autoRenew === 'boolean') {
          setAutoRenewEnabled(paths.stateDir, msg.autoRenew);
        }
        const provider = msg.provider !== undefined && msg.provider !== null
          ? (msg.provider === 'gemini' ? 'gemini' : (msg.provider === 'hybrid' ? 'hybrid' : 'google'))
          : getConfiguredProvider(paths.stateDir, paths.agyDataDir);
        const apiKey = typeof msg.apiKey === 'string' ? msg.apiKey.trim() : null;
        if (apiKey) saveGeminiApiKey(paths.stateDir, paths.agyDataDir, apiKey);
        if (msg.dailyApiLimitUsd !== undefined && msg.dailyApiLimitUsd !== null) {
          setDailyApiLimitUsd(paths.stateDir, Number(msg.dailyApiLimitUsd));
        }
        if (msg.provider !== undefined && (provider === 'gemini' || provider === 'hybrid') && !getGeminiApiKey(paths.stateDir, paths.agyDataDir)) {
          throw new Error('Enter a Gemini API key first.');
        }
        if (msg.provider !== undefined || apiKey) {
          setAgyModelProvider(paths.stateDir, paths.agyDataDir, provider);
          sessions.onAuthOrProxyChanged({ clearCooldowns: provider !== 'hybrid' });
          sessions.refreshModelsCatalog(true).catch(() => {});
        }
        this.send({
          ev: 'auth',
          ref,
          auth: await getAuthStatus({
            stateDir: paths.stateDir,
            agyDataDir: paths.agyDataDir,
            claudeBin: paths.claudeBin,
            todayApiUsd: store.todayApiCostUsd(),
          }),
        });
        break;
      }
      case 'proxy':
        this.send({ ev: 'proxy', ref, proxy: getProxyConfig(paths.stateDir) });
        break;
      case 'set_proxy': {
        const proxy = saveProxyConfig(paths.stateDir, { mode: msg.mode, url: msg.url, noProxy: msg.noProxy });
        sessions.onAuthOrProxyChanged({ clearCooldowns: false });
        sessions.refreshModelsCatalog(true).catch(() => {});
        this.send({ ev: 'proxy', ref, proxy });
        break;
      }
      case 'test_proxy': {
        const result = await testProxyConnection(paths.stateDir, { mode: msg.mode, url: msg.url });
        this.send({ ev: 'proxy_test', ref, result });
        break;
      }
      case 'voice_start': {
        const id = String(msg.id ?? '');
        if (!id || this.voices.has(id)) throw new Error('Bad voice id');
        const keyterms = (Array.isArray(msg.keyterms) ? msg.keyterms : []).slice(0, 50).map(String);
        if (s) keyterms.unshift(path.basename(s.cwd));
        const v = new VoiceStream({
          claudeBin: paths.claudeBin,
          language: String(msg.language ?? 'en'),
          keyterms,
          emit: (e) => {
            this.send({ ev: 'voice', id, ...e });
            if (e.type === 'closed') this.voices.delete(id);
          },
        });
        this.voices.set(id, v);
        this.send({ ev: 'voice_started', ref, id });
        break;
      }
      case 'voice_audio':
        this.voices.get(String(msg.id ?? ''))?.audio(Buffer.from(String(msg.data ?? ''), 'base64'));
        break;
      case 'voice_stop':
        this.voices.get(String(msg.id ?? ''))?.stop();
        break;
      case 'voice_cancel': {
        const id = String(msg.id ?? '');
        this.voices.get(id)?.cancel();
        this.voices.delete(id);
        break;
      }
      case 'processes':
        this.send({
          ev: 'processes',
          ref,
          processes: listProcesses({ sessions: [...sessions.sessions.values()], workerPids: acpPool.activePids() }),
        });
        break;
      case 'signal': {
        const pCtx = { sessions: [...sessions.sessions.values()], workerPids: acpPool.activePids() };
        signalProcess(Number(msg.pid), String(msg.signal), pCtx);
        this.send({ ev: 'processes', ref, processes: listProcesses(pCtx) });
        break;
      }
      case 'restart_process': {
        const pCtx = { sessions: [...sessions.sessions.values()], workerPids: acpPool.activePids() };
        const started = await restartProcess(Number(msg.pid), paths.processLogsDir, pCtx);
        this.send({ ev: 'processes', ref, processes: listProcesses(pCtx), started });
        break;
      }
      case 'usage': {
        await quotaTracker.refresh(true);
        const days = Math.min(Math.max(Math.trunc(msg.days) || 7, 1), 90);
        const tzOffsetMin = Number(msg.tzOffsetMin) || 0;
        const sinceMs = Date.now() - days * 86_400_000;
        const externalRecords = scanExternalUsageRecords({
          agyDataDir: paths.agyDataDir,
          claudeProjectsDir: paths.claudeProjectsDir,
          trackedIds: sessions.trackedIds(),
          sinceMs,
        });
        const summary = store.usageSummary(days, tzOffsetMin, {
          externalRecords,
          dailyApiLimitUsd: getDailyApiLimitUsd(paths.stateDir),
        });
        this.send({ ev: 'usage', ref, limits: quotaTracker.limits, ...summary });
        break;
      }
      case 'claude_sessions':
        this.send({
          ev: 'claude_sessions',
          ref,
          sessions: listCliSessions({
            agyDataDir: paths.agyDataDir,
            claudeProjectsDir: paths.claudeProjectsDir,
            roots: opts.roots,
            trackedIds: sessions.trackedIds(),
          }),
        });
        break;
      default:
        this.send({ ev: 'error', ref, message: `Unknown op: ${msg.op}` });
    }
  }
}

class NdjsonConnection {
  constructor(socket, ctx) {
    this.socket = socket;
    this.transportName = 'ndjson';
    this.buf = '';
    this.client = new ClientSession(this, ctx);
    socket.setEncoding('utf8');
    socket.setKeepAlive(true, 30_000);
    socket.on('data', (c) => this.onData(c));
    socket.on('close', () => this.client.onClose());
    socket.on('error', () => {});
  }

  sendJson(obj) {
    if (!this.socket.destroyed) this.socket.write(JSON.stringify(obj) + '\n');
  }

  destroy() {
    this.socket.destroy();
  }

  closeGracefully() {
    this.socket.end();
  }

  onData(chunk) {
    this.buf += chunk;
    if (!this.client.authed && this.buf.length > 4096) {
      this.socket.destroy();
      return;
    }
    let nl;
    while ((nl = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, nl);
      this.buf = this.buf.slice(nl + 1);
      if (!line.trim()) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { this.sendJson({ ev: 'error', message: 'Bad JSON' }); continue; }
      this.client.onMessage(msg).catch((e) => this.sendJson({ ev: 'error', ref: msg.ref, message: String(e?.message ?? e) }));
    }
  }
}

class WebSocketConnection {
  constructor(socket, head, ctx) {
    this.socket = socket;
    this.transportName = 'ws';
    this.rawBuf = head?.length ? Buffer.from(head) : Buffer.alloc(0);
    this.fragOpcode = 0;
    this.fragChunks = [];
    this.fragBytes = 0;
    this.lastActivityAt = Date.now();
    this.closed = false;
    this.client = new ClientSession(this, ctx);

    socket.setKeepAlive(true, 30_000);
    socket.on('data', (d) => this.onData(d));
    socket.on('close', () => this.cleanup());
    socket.on('error', () => this.cleanup());

    this.pingInterval = setInterval(() => {
      if (this.closed || this.socket.destroyed) return;
      if (Date.now() - this.lastActivityAt > 75_000) {
        this.destroy();
        return;
      }
      this.sendFrame(0x9, Buffer.alloc(0));
    }, 25_000);
    this.pingInterval.unref?.();

    if (this.rawBuf.length) {
      queueMicrotask(() => this.parseFrames());
    }
  }

  cleanup() {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.pingInterval);
    this.client.onClose();
  }

  sendFrame(opcode, payload) {
    if (!this.socket.destroyed && !this.closed) {
      this.socket.write(buildWsFrame(opcode, payload));
    }
  }

  sendJson(obj) {
    this.sendFrame(0x1, Buffer.from(JSON.stringify(obj), 'utf8'));
  }

  destroy() {
    this.cleanup();
    this.socket.destroy();
  }

  closeGracefully() {
    if (!this.socket.destroyed) {
      this.sendFrame(0x8, Buffer.alloc(0));
      this.socket.end();
    }
    this.cleanup();
  }

  onData(chunk) {
    this.lastActivityAt = Date.now();
    this.rawBuf = this.rawBuf.length ? Buffer.concat([this.rawBuf, chunk]) : chunk;
    this.parseFrames();
  }

  parseFrames() {
    while (this.rawBuf.length >= 2 && !this.closed) {
      const b0 = this.rawBuf[0];
      const b1 = this.rawBuf[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let offset = 2;

      if (len === 126) {
        if (this.rawBuf.length < offset + 2) return;
        len = this.rawBuf.readUInt16BE(offset);
        offset += 2;
      } else if (len === 127) {
        if (this.rawBuf.length < offset + 8) return;
        const big = this.rawBuf.readBigUInt64BE(offset);
        if (big > BigInt(MAX_WS_PAYLOAD)) {
          this.destroy();
          return;
        }
        len = Number(big);
        offset += 8;
      }

      if (len > MAX_WS_PAYLOAD) {
        this.destroy();
        return;
      }
      if (!this.client.authed && len > 8192 && (opcode <= 0x02)) {
        this.destroy();
        return;
      }

      const maskLen = masked ? 4 : 0;
      if (this.rawBuf.length < offset + maskLen + len) return;

      let payload = Buffer.from(this.rawBuf.subarray(offset + maskLen, offset + maskLen + len));
      if (masked) {
        const mask = this.rawBuf.subarray(offset, offset + 4);
        for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
      }
      this.rawBuf = this.rawBuf.subarray(offset + maskLen + len);

      if (opcode === 0x8) {
        this.sendFrame(0x8, Buffer.alloc(0));
        this.socket.end();
        this.cleanup();
        return;
      }
      if (opcode === 0x9) {
        this.sendFrame(0xA, payload);
        continue;
      }
      if (opcode === 0xA) {
        continue;
      }

      if (opcode === 0x0) {
        if (!this.fragOpcode) continue;
        this.fragBytes += payload.length;
        if (this.fragBytes > MAX_WS_PAYLOAD) { this.destroy(); return; }
        this.fragChunks.push(payload);
        if (fin) {
          const full = Buffer.concat(this.fragChunks);
          this.fragOpcode = 0;
          this.fragChunks = [];
          this.fragBytes = 0;
          this.dispatchPayload(full);
        }
      } else if (opcode === 0x1 || opcode === 0x2) {
        if (fin) {
          this.dispatchPayload(payload);
        } else {
          this.fragOpcode = opcode;
          this.fragChunks = [payload];
          this.fragBytes = payload.length;
        }
      }
    }
  }

  dispatchPayload(buf) {
    let msg;
    try {
      msg = JSON.parse(buf.toString('utf8'));
    } catch {
      this.sendJson({ ev: 'error', message: 'Bad JSON' });
      return;
    }
    this.client.onMessage(msg).catch((e) => this.sendJson({ ev: 'error', ref: msg.ref, message: String(e?.message ?? e) }));
  }
}

export function createTransportServer(ctx) {
  const { paths, sessions, tokenMatches } = ctx;
  const jsonReply = (res, code, obj) => {
    const body = JSON.stringify(obj);
    res.writeHead(code, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });
    res.end(body);
  };

  const httpServer = http.createServer(async (req, res) => {
    try {
      const urlObj = new URL(req.url || '/', 'http://127.0.0.1');
      if (req.method === 'GET' && urlObj.pathname === '/health') {
        const list = [...sessions.sessions.values()];
        const busy = list.some((s) => ['working', 'needs_approval'].includes(s.status) || s.currentTurn !== null);
        return jsonReply(res, 200, {
          ok: true,
          engine: ENGINE,
          version: VERSION,
          protocol: 'acp',
          busy,
          activeSessions: list.filter((s) => s.status === 'working' || s.status === 'needs_approval').length,
          totalSessions: list.length,
        });
      }

      const providedToken = extractHttpToken(req, urlObj);
      if (!tokenMatches(providedToken)) {
        return jsonReply(res, 401, { error: 'Unauthorized' });
      }

      if (req.method === 'GET' && urlObj.pathname === '/api/v2/sessions') {
        return jsonReply(res, 200, { sessions: sessions.summaries() });
      }

      const imgMatch = req.method === 'GET' && urlObj.pathname.match(/^\/api\/v2\/images\/([^/]+)\/([^/]+)$/);
      if (imgMatch) {
        const sid = decodeURIComponent(imgMatch[1]);
        const ref = decodeURIComponent(imgMatch[2]);
        if (!/^[\w-]+$/.test(sid) || !IMAGE_REF.test(ref)) {
          return jsonReply(res, 400, { error: 'Bad image ref' });
        }
        const file = path.join(paths.imagesDir, sid, ref);
        if (!fs.existsSync(file)) {
          return jsonReply(res, 404, { error: 'Image not found' });
        }
        const buf = fs.readFileSync(file);
        const ext = ref.split('.').pop();
        res.writeHead(200, {
          'content-type': IMAGE_MIME[ext] || 'application/octet-stream',
          'content-length': buf.length,
          'cache-control': 'private, max-age=86400',
        });
        res.end(buf);
        return;
      }

      const diffMatch = req.method === 'GET' && urlObj.pathname.match(/^\/api\/v2\/sessions\/([^/]+)\/diff$/);
      if (diffMatch) {
        const sid = decodeURIComponent(diffMatch[1]);
        const s = sessions.get(sid);
        if (!s) return jsonReply(res, 404, { error: 'Unknown session' });
        return jsonReply(res, 200, { sid: s.id, ...(await workingDiff(s.cwd)) });
      }

      return jsonReply(res, 404, { error: 'Not found' });
    } catch (e) {
      return jsonReply(res, 500, { error: String(e?.message ?? e) });
    }
  });

  httpServer.on('upgrade', (req, socket, head) => {
    const urlObj = new URL(req.url || '/', 'http://127.0.0.1');
    if (urlObj.pathname !== '/ws' && urlObj.pathname !== '/') {
      socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      return;
    }
    const providedToken = extractHttpToken(req, urlObj);
    if (providedToken !== null && !tokenMatches(providedToken)) {
      socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      return;
    }
    const key = req.headers['sec-websocket-key'];
    if (!key) {
      socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      return;
    }
    const accept = createHash('sha1').update(key + WS_GUID).digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    new WebSocketConnection(socket, head, ctx);
  });

  // Single-port TCP multiplexer: peeks at the first bytes to route HTTP/WebSocket vs raw NDJSON.
  const netServer = net.createServer((socket) => {
    socket.setNoDelay(true); // small messages must not wait for the last one's ACK
    let head = Buffer.alloc(0);
    let routed = false;
    const timeout = setTimeout(() => {
      if (!routed) socket.destroy();
    }, 10_000);
    timeout.unref?.();

    const route = () => {
      if (routed) return;
      const str = head.toString('latin1');
      const trimmed = str.trimStart();
      if (!trimmed.length && head.length < 16) return;
      const isHttp = HTTP_START_RE.test(trimmed);
      if (!isHttp && !trimmed.startsWith('{') && head.length < 4 && !str.includes('\n')) return;

      routed = true;
      clearTimeout(timeout);
      socket.off('data', onData);
      socket.pause();
      socket.unshift(head);
      if (isHttp) {
        httpServer.emit('connection', socket);
        socket.resume();
      } else {
        new NdjsonConnection(socket, ctx);
        socket.resume();
      }
    };

    const onData = (chunk) => {
      head = head.length ? Buffer.concat([head, chunk]) : chunk;
      route();
    };
    socket.on('data', onData);
    socket.on('error', () => {});
  });

  return { netServer, httpServer };
}
