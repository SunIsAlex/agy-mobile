import { spawn } from 'node:child_process';
import readline from 'node:readline';
import { getGeminiApiKey } from './auth-quota.mjs';
import { HYBRID_SPILLOVER_MODEL } from './config.mjs';
import { applyProxyEnv } from './proxy.mjs';
import { findDescendantPids } from '../keeper-process.mjs';
import { parseAcpModelsList, resolveDynamicModelEffort } from '../model-catalog.mjs';

export function mapAppModeToAcpMode(appMode) {
  switch (appMode) {
    case 'plan': return 'plan';
    case 'fast':
    case 'acceptEdits':
    // YOLO (bypassPermissions) auto-approves all session/request_permission callbacks in the bridge;
    // avoid ACP 'auto' mode because agy's 'auto' mode forces the Linux namespace terminal sandbox on,
    // which fails with EINVAL (`fork/exec .../agy.bin: invalid argument`) on Android/Termux kernels.
    case 'bypassPermissions': return 'accept-edits';
    case 'auto': return 'auto';
    default: return 'default';
  }
}

/**
 * Resolves a requested app model + effort into the concrete ACP `modelId` and optional `thought_level`
 * accepted by `agy acp` (matching `models.availableModels` returned by `session/new` or `session/resume`).
 */
export function resolveAcpModelSelection(availableModels, rawModel, rawEffort, billing = 'sub') {
  const catalog = parseAcpModelsList(availableModels);
  const { model: baseModel, effort } = resolveDynamicModelEffort(catalog, rawModel, rawEffort, billing);
  if (!baseModel) {
    return { modelId: null, thoughtLevel: effort };
  }
  const availIds = Array.isArray(availableModels)
    ? availableModels.map((m) => m?.modelId ?? m).filter(Boolean)
    : [];
  const availSet = new Set(availIds);

  if (availSet.has(baseModel) && !effort) {
    return { modelId: baseModel, thoughtLevel: null };
  }
  if (effort && availSet.has(`${baseModel}-${effort}`)) {
    return { modelId: `${baseModel}-${effort}`, thoughtLevel: effort };
  }
  if (availSet.has(baseModel)) {
    return { modelId: baseModel, thoughtLevel: effort };
  }
  const matchEntry = catalog.models.find((m) => m.id === baseModel);
  if (matchEntry?.rawIds?.length) {
    return { modelId: matchEntry.rawIds[0], thoughtLevel: effort };
  }
  if (availIds.length === 0) {
    if (!effort || baseModel.startsWith('gpt-oss') || baseModel.includes('orchestrator')) {
      return { modelId: baseModel, thoughtLevel: null };
    }
    return { modelId: `${baseModel}-${effort}`, thoughtLevel: effort };
  }
  return { modelId: effort ? `${baseModel}-${effort}` : baseModel, thoughtLevel: effort };
}

/**
 * Wraps a single persistent `agy acp` child process speaking JSON-RPC 2.0 on stdio.
 * One AcpWorker serves multiple concurrent sessions across different `cwd`s.
 */
export class AcpWorker {
  constructor({ billing, agyBin, agyDataDir, stateDir, carbonGatewayUrl, onExit, log }) {
    this.billing = billing;
    this.agyBin = agyBin;
    this.agyDataDir = agyDataDir;
    this.stateDir = stateDir;
    this.carbonGatewayUrl = carbonGatewayUrl ?? null;
    this.onExit = onExit ?? (() => {});
    this.log = log ?? (() => {});

    this.proc = null;
    this.rl = null;
    this.nextRpcId = 1;
    this.pending = new Map();
    this.sessionHandlers = new Map(); // cliSessionId -> { onUpdate, onPermission }
    this.activeTurns = new Set(); // cliSessionId currently executing session/prompt
    this.draining = false;
    this.closed = false;
    this.availableModels = [];
    this.stderrTail = '';
    this.initPromise = null;
  }

  get pid() {
    return this.proc?.pid ?? null;
  }

  get alive() {
    return Boolean(this.proc && !this.closed && this.proc.exitCode === null && this.proc.signalCode === null);
  }

  buildEnv() {
    const useApi = this.billing === 'api';
    const apiKey = useApi ? getGeminiApiKey(this.stateDir, this.agyDataDir) : null;
    const noProxy = [process.env.NO_PROXY, '127.0.0.1', 'localhost', '::1'].filter(Boolean).join(',');
    const env = {
      ...process.env,
      AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
      ...(process.env.CCM_AGY_DIR ? { ANTIGRAVITY_APP_DATA_DIR: this.agyDataDir } : {}),
      ...(useApi && this.carbonGatewayUrl ? {
        AGY_LLM_GATEWAY_URL: this.carbonGatewayUrl,
        GOOGLE_GEMINI_BASE_URL: this.carbonGatewayUrl,
        NO_PROXY: noProxy,
        no_proxy: noProxy,
      } : {}),
    };
    // Scrub ambient parent agent variables so nested bridge/terminal contexts never collide.
    for (const k of [
      'AGY_SESSION_ID', 'CLAUDE_CODE_SESSION_ID', 'ANTIGRAVITY_CONVERSATION_ID',
      'ANTIGRAVITY_SOURCE_METADATA', 'ANTIGRAVITY_LS_ADDRESS', 'ANTIGRAVITY_CSRF_TOKEN',
      'ANTIGRAVITY_AGENT',
    ]) {
      delete env[k];
    }
    if (!useApi || !this.carbonGatewayUrl) {
      delete env.AGY_LLM_GATEWAY_URL;
      delete env.GOOGLE_GEMINI_BASE_URL;
    }
    if (useApi && apiKey) env.GEMINI_API_KEY = apiKey;
    else delete env.GEMINI_API_KEY;
    applyProxyEnv(this.stateDir, env, { requireLoopbackBypass: Boolean(useApi && this.carbonGatewayUrl) });
    return env;
  }

  async ensureStarted() {
    if (this.initPromise) return this.initPromise;
    this.initPromise = (async () => {
      const env = this.buildEnv();
      const child = spawn(this.agyBin, ['acp'], {
        stdio: ['pipe', 'pipe', 'pipe'],
        env,
      });
      this.proc = child;
      child.stdin.on('error', () => {});
      child.stderr.on('data', (chunk) => {
        this.stderrTail = (this.stderrTail + chunk.toString('utf8')).slice(-4096);
      });
      this.rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
      this.rl.on('line', (line) => this.onLine(line));

      const cleanup = (code, signal) => {
        if (this.closed) return;
        this.closed = true;
        this.rl?.close();
        const reason = new Error(`agy acp exited (${code ?? signal}): ${this.stderrTail.trim().slice(-400)}`);
        for (const [, p] of this.pending) p.reject(reason);
        this.pending.clear();
        this.onExit(this, code, signal, this.stderrTail);
      };
      child.on('error', (err) => {
        this.stderrTail = (this.stderrTail + '\n' + (err?.message || String(err))).slice(-4096);
        cleanup(-1, null);
      });
      child.on('close', (code, signal) => cleanup(code, signal));

      await this.request('initialize', {
        protocolVersion: 1,
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
          elicitation: { form: {} },
        },
        clientInfo: { name: 'agy-mobile-bridge', version: '2.0.0' },
      });
      return this;
    })();
    return this.initPromise;
  }

  onLine(line) {
    if (!line || !line.trim()) return;
    let msg;
    try { msg = JSON.parse(line); } catch { return; }

    // Response to our outbound JSON-RPC request
    if (msg.id !== undefined && msg.id !== null && !msg.method) {
      const entry = this.pending.get(String(msg.id));
      if (!entry) return;
      this.pending.delete(String(msg.id));
      if (msg.error) {
        const err = new Error(msg.error.message || JSON.stringify(msg.error));
        err.code = msg.error.code;
        err.data = msg.error.data;
        entry.reject(err);
      } else {
        entry.resolve(msg.result);
      }
      return;
    }

    // Server -> Client request (e.g., session/request_permission, elicitation/create)
    if (msg.id !== undefined && msg.id !== null && msg.method) {
      if (msg.method === 'elicitation/create') {
        const sid = msg.params?.sessionId;
        const h = sid ? this.sessionHandlers.get(sid) : null;
        if (h?.onElicitation) {
          Promise.resolve(h.onElicitation(msg.id, msg.params)).catch(() => {
            this.replyElicitation(msg.id, { action: 'decline' });
          });
        } else {
          this.replyElicitation(msg.id, { action: 'decline' });
        }
        return;
      }
      if (msg.method === 'session/request_permission') {
        const sid = msg.params?.sessionId;
        const h = sid ? this.sessionHandlers.get(sid) : null;
        if (h?.onPermission) {
          Promise.resolve(h.onPermission(msg.id, msg.params)).catch(() => {
            this.replyPermission(msg.id, { outcome: { outcome: 'cancelled' } });
          });
        } else {
          this.replyPermission(msg.id, { outcome: { outcome: 'cancelled' } });
        }
        return;
      }
      this.writeRaw({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `Method not implemented: ${msg.method}` } });
      return;
    }

    // Server -> Client notification (session/update)
    if (msg.method === 'session/update') {
      const sid = msg.params?.sessionId;
      const update = msg.params?.update;
      if (sid && update) {
        const h = this.sessionHandlers.get(sid);
        h?.onUpdate?.(update, msg.params);
      }
    }
  }

  writeRaw(obj) {
    if (!this.alive || !this.proc?.stdin?.writable) return false;
    try {
      this.proc.stdin.write(JSON.stringify(obj) + '\n');
      return true;
    } catch {
      return false;
    }
  }

  request(method, params = {}) {
    if (this.closed) return Promise.reject(new Error('ACP worker is closed'));
    const id = this.nextRpcId++;
    return new Promise((resolve, reject) => {
      this.pending.set(String(id), { resolve, reject });
      if (!this.writeRaw({ jsonrpc: '2.0', id, method, params })) {
        this.pending.delete(String(id));
        reject(new Error('Failed to write to ACP worker stdin'));
      }
    });
  }

  notify(method, params = {}) {
    return this.writeRaw({ jsonrpc: '2.0', method, params });
  }

  replyPermission(rpcId, result) {
    return this.writeRaw({ jsonrpc: '2.0', id: rpcId, result });
  }

  replyElicitation(rpcId, result) {
    return this.writeRaw({ jsonrpc: '2.0', id: rpcId, result });
  }

  registerSession(cliSessionId, handlers) {
    this.sessionHandlers.set(cliSessionId, handlers);
  }

  unregisterSession(cliSessionId) {
    this.sessionHandlers.delete(cliSessionId);
  }

  async newSession({ cwd, additionalDirectories = [], mcpServers = [] }) {
    const res = await this.request('session/new', {
      cwd,
      mcpServers,
      ...(additionalDirectories.length ? { additionalDirectories } : {}),
    });
    if (Array.isArray(res?.models?.availableModels)) {
      this.availableModels = res.models.availableModels;
    }
    return res;
  }

  async resumeSession({ sessionId, cwd, additionalDirectories = [], mcpServers = [] }) {
    const res = await this.request('session/resume', {
      sessionId,
      cwd,
      mcpServers,
      ...(additionalDirectories.length ? { additionalDirectories } : {}),
    });
    if (Array.isArray(res?.models?.availableModels)) {
      this.availableModels = res.models.availableModels;
    }
    return res;
  }

  async setModel(sessionId, modelId) {
    if (!modelId) return;
    return this.request('session/set_model', { sessionId, modelId });
  }

  async setMode(sessionId, modeId) {
    if (!modeId) return;
    return this.request('session/set_mode', { sessionId, modeId });
  }

  async setConfigOption(sessionId, configId, value) {
    if (!configId || !value) return;
    return this.request('session/set_config_option', { sessionId, configId, value });
  }

  async closeSession(sessionId) {
    this.unregisterSession(sessionId);
    if (!this.alive) return;
    try { await this.request('session/close', { sessionId }); } catch {}
  }

  async prompt(sessionId, promptBlocks) {
    this.activeTurns.add(sessionId);
    try {
      return await this.request('session/prompt', { sessionId, prompt: promptBlocks });
    } finally {
      this.activeTurns.delete(sessionId);
      if (this.draining && this.activeTurns.size === 0) {
        this.shutdown();
      }
    }
  }

  async cancel(sessionId) {
    if (!this.alive) return;
    // Per ACP spec (and agy.bin), session/cancel is a JSON-RPC notification with no id/response.
    this.notify('session/cancel', { sessionId });
  }

  drain() {
    this.draining = true;
    if (this.activeTurns.size === 0) {
      this.shutdown();
    }
  }

  shutdown() {
    this.draining = true;
    if (!this.proc || this.closed) return;
    const p = this.proc;
    try { p.kill('SIGTERM'); } catch {}
    const killTimer = setTimeout(() => {
      try { if (p.exitCode === null && p.signalCode === null) p.kill('SIGKILL'); } catch {}
    }, 2000);
    killTimer.unref?.();
  }

  /** Ends the process now, with everything it is running. */
  forceKill() {
    this.draining = true;
    if (!this.proc || this.closed) return;
    for (const pid of findDescendantPids(this.pid, { runtime: true }).reverse()) {
      try { process.kill(pid, 'SIGKILL'); } catch {}
    }
    try { this.proc.kill('SIGKILL'); } catch {}
  }
}

export class AcpPool {
  constructor({ agyBin, agyDataDir, stateDir, getCarbonGatewayUrl, onWorkerExit, log }) {
    this.agyBin = agyBin;
    this.agyDataDir = agyDataDir;
    this.stateDir = stateDir;
    this.getCarbonGatewayUrl = getCarbonGatewayUrl;
    this.onWorkerExit = onWorkerExit ?? (() => {});
    this.log = log ?? (() => {});
    this.slots = new Map(); // billing -> AcpWorker
    this.drainingWorkers = new Set();
  }

  activePids() {
    const pids = [];
    for (const w of this.slots.values()) if (w.pid && w.alive) pids.push(w.pid);
    for (const w of this.drainingWorkers) if (w.pid && w.alive) pids.push(w.pid);
    return pids;
  }

  async getWorker(billing = 'sub') {
    const key = billing === 'api' ? 'api' : 'sub';
    let worker = this.slots.get(key);
    if (worker && !worker.closed && !worker.draining) {
      await worker.ensureStarted();
      return worker;
    }
    worker = new AcpWorker({
      billing: key,
      agyBin: this.agyBin,
      agyDataDir: this.agyDataDir,
      stateDir: this.stateDir,
      carbonGatewayUrl: this.getCarbonGatewayUrl(),
      log: this.log,
      onExit: (w, code, signal, stderr) => {
        if (this.slots.get(key) === w) this.slots.delete(key);
        this.drainingWorkers.delete(w);
        this.onWorkerExit(w, code, signal, stderr);
      },
    });
    this.slots.set(key, worker);
    try {
      await worker.ensureStarted();
      return worker;
    } catch (e) {
      if (this.slots.get(key) === worker) this.slots.delete(key);
      throw e;
    }
  }

  recycle(billing = null) {
    const keys = billing ? [billing] : [...this.slots.keys()];
    for (const k of keys) {
      const w = this.slots.get(k);
      if (!w) continue;
      this.slots.delete(k);
      this.drainingWorkers.add(w);
      w.drain();
    }
  }

  /**
   * Takes [worker] out of use because [cliSessionId] is stuck in it: at once, unless it is also
   * running other sessions' turns, which get to finish first.
   */
  retire(worker, cliSessionId) {
    if (!worker || worker.closed) return;
    if (this.slots.get(worker.billing) === worker) this.slots.delete(worker.billing);
    this.drainingWorkers.add(worker);
    worker.unregisterSession(cliSessionId);
    worker.activeTurns.delete(cliSessionId);
    worker.draining = true;
    if (worker.activeTurns.size === 0) worker.forceKill();
  }

  shutdown() {
    for (const w of this.slots.values()) w.shutdown();
    for (const w of this.drainingWorkers) w.shutdown();
    this.slots.clear();
  }
}

export { HYBRID_SPILLOVER_MODEL };
