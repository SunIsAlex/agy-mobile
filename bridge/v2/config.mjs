import { execFile } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const VERSION = 2;
export const ENGINE = 'v2';
export const MAX_EVENTS = 4000;
export const MAX_DIFF_BYTES = 1_000_000;
export const MAX_HISTORY_BYTES = 8 * 1024 * 1024;
export const CONTINUE_PROMPT = 'Your usage limit has reset. Continue where you left off.';
export const LIMIT_RETRY_MS = 10 * 60_000;
export const LIMIT_GRACE_MS = Number(process.env.CCM_LIMIT_GRACE_MS ?? 60_000);
export const RESUME_CHECK_MS = Number(process.env.CCM_RESUME_CHECK_MS ?? 30_000);
export const PORTS_CHECK_MS = Number(process.env.CCM_PORTS_CHECK_MS ?? 5000);
export const MAX_ATTACHMENTS = 10;
export const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;
export const INLINE_IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/gif', 'image/webp'];
export const MAX_INLINE_IMAGE_BYTES = 3_750_000; // ~5 MB once base64-encoded
export const HYBRID_SPILLOVER_MODEL = 'gemini-4-hydrogen';
export const MODES = ['fast', 'acceptEdits', 'plan', 'default', 'auto', 'manual', 'dontAsk', 'bypassPermissions'];

export const CHROOT_HOME = path.resolve(process.env.CCM_CHROOT_HOME || '/data/ccm/home');
export const CHROOT_ROOTFS = path.resolve(process.env.CCM_CHROOT_ROOTFS || '/data/ccm/rootfs');
export const BRIDGE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export function ensurePath() {
  const extraBins = [
    path.join(os.homedir(), '.local', 'bin'),
    '/data/data/com.termux/files/home/.local/bin',
    '/data/data/com.termux/files/home/.agy-termux-musl',
  ];
  const dirs = (process.env.PATH ?? '').split(':').filter(Boolean);
  for (const b of extraBins.reverse()) {
    if (fs.existsSync(b)) {
      const idx = dirs.indexOf(b);
      if (idx >= 0) dirs.splice(idx, 1);
      dirs.unshift(b);
    }
  }
  process.env.PATH = dirs.join(':');
}

export function parseArgs(argv) {
  const readable = (d) => {
    try {
      fs.accessSync(d, fs.constants.R_OK | fs.constants.X_OK);
      return fs.statSync(d).isDirectory();
    } catch {
      return false;
    }
  };
  const roots = [
    os.homedir(),
    ...(readable(CHROOT_HOME) && fs.realpathSync(CHROOT_HOME) !== fs.realpathSync(os.homedir()) ? [CHROOT_HOME] : []),
  ];
  const opts = { host: '127.0.0.1', port: 8765, roots, explicitRoots: false, pair: false, showToken: false, stateDir: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => argv[++i];
    if (a === '--host') opts.host = next();
    else if (a === '--port') opts.port = Number(next());
    else if (a === '--roots') {
      opts.roots = next().split(',').map((r) => path.resolve(r.replace(/^~/, os.homedir())));
      opts.explicitRoots = true;
    } else if (a === '--pair') opts.pair = true;
    else if (a === '--show-token') opts.showToken = true;
    else if (a === '--state-dir') opts.stateDir = next();
    else if (a === '-h' || a === '--help') {
      console.log(`Usage: agy-daemon [--host 127.0.0.1] [--port 8765] [--roots ~/src,~/work] [--pair] [--show-token]

  --host        Interface to listen on. Keep 127.0.0.1 on the phone.
  --port        Port for HTTP, WebSocket (/ws), and TCP NDJSON.
  --roots       Folders scanned (two levels deep) for git repositories.
  --pair        Open the app's pairing screen with this bridge's address and token.
  --show-token  Print the access token.`);
      process.exit(0);
    }
  }
  return opts;
}

export function resolveRuntimePaths(opts) {
  const stateDir = opts.stateDir ?? path.join(process.env.XDG_STATE_HOME ?? path.join(os.homedir(), '.local', 'state'), 'ccm-bridge');
  const sessionsDir = path.join(stateDir, 'sessions');
  const attachmentsDir = path.join(stateDir, 'attachments');
  const imagesDir = path.join(stateDir, 'images');
  const keepersDir = path.join(stateDir, 'keepers');
  const processLogsDir = path.join(stateDir, 'process-logs');
  const dbPath = path.join(stateDir, 'daemon.db');
  const agyDataDir = process.env.CCM_AGY_DIR
    ?? process.env.AGY_DATA_DIR
    ?? process.env.ANTIGRAVITY_APP_DATA_DIR
    ?? path.join(os.homedir(), '.gemini', 'antigravity-cli');
  const claudeProjectsDir = path.join(process.env.CLAUDE_CONFIG_DIR ?? path.join(os.homedir(), '.claude'), 'projects');
  const claudeBin = process.env.CCM_AGY_BIN ?? process.env.CCM_CLAUDE_BIN ?? 'agy';
  fs.mkdirSync(sessionsDir, { recursive: true, mode: 0o700 });
  return {
    stateDir,
    sessionsDir,
    attachmentsDir,
    imagesDir,
    keepersDir,
    processLogsDir,
    dbPath,
    agyDataDir,
    claudeProjectsDir,
    claudeBin,
    ptyPy: path.join(BRIDGE_DIR, 'ptyhost.py'),
  };
}

export function loadToken(stateDir) {
  const file = path.join(stateDir, 'token');
  try {
    const t = fs.readFileSync(file, 'utf8').trim();
    if (t.length >= 32) return t;
  } catch {}
  const t = randomBytes(24).toString('base64url');
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, t + '\n', { mode: 0o600 });
  return t;
}

export function tokenMatches(expectedToken, candidate) {
  if (typeof candidate !== 'string') return false;
  const a = Buffer.from(candidate);
  const b = Buffer.from(expectedToken);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Ensures only one daemon instance owns stateDir. Supports --pair / --show-token handoff
 * when another bridge/daemon is already running.
 */
export async function acquirePidLock(stateDir, opts, token) {
  const pidFile = path.join(stateDir, 'bridge.pid');
  let other = 0;
  try { other = Number(fs.readFileSync(pidFile, 'utf8').trim()); } catch {}
  let running = false;
  if (other > 0 && other !== process.pid) {
    try {
      const cmd = fs.readFileSync(`/proc/${other}/cmdline`, 'utf8');
      running = cmd.includes('ccm-bridge') || cmd.includes('agy-daemon');
    } catch {}
  }
  if (running) {
    if (opts.pair || opts.showToken) {
      let host = '127.0.0.1';
      let port = '8765';
      try {
        const args = fs.readFileSync(`/proc/${other}/cmdline`, 'utf8').split('\0');
        const arg = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
        host = arg('--host', '127.0.0.1');
        port = arg('--port', '8765');
      } catch {}
      const url = `agymobile://pair?host=${encodeURIComponent(host === '0.0.0.0' ? '127.0.0.1' : host)}&port=${port}&token=${encodeURIComponent(token)}`;
      console.log(`agy-daemon is already running (pid ${other}).`);
      if (opts.showToken) console.log(`Token: ${token}\nPair link: ${url}`);
      if (opts.pair) {
        await new Promise((done) => execFile('am', ['start', '-a', 'android.intent.action.VIEW', '-d', url], (err) => {
          if (err) console.log(`Pair link: ${url}`);
          done();
        }));
      }
      process.exit(0);
    } else {
      console.error(`Another bridge (pid ${other}) is already using ${stateDir}. Stop it first, or use a different --state-dir.`);
      process.exit(1);
    }
  }
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(pidFile, String(process.pid), { mode: 0o600 });
  return pidFile;
}
