#!/usr/bin/env node
// ccm-bridge: runs Antigravity CLI (agy) sessions and exposes them to the AGY Mobile app.
//
// Transport: newline-delimited JSON over TCP. The first line from a client must be
// {"op":"hello","token":"..."}; anything else closes the connection.
// Each session is an `agy -p=` process speaking stream-json on stdio.

import { spawn, execFile, execFileSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import dns from 'node:dns';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import { EventEmitter } from 'node:events';
import { fileURLToPath } from 'node:url';
import { VoiceStream } from './voice.mjs';
import { startCarbonGateway } from './carbon-gateway.mjs';
import {
  isSupportedEffortInCatalog,
  normalizeEffortId,
  parseAcpModelsList,
  parseAgyModelsOutput,
  resolveCatalogModelQuery,
  resolveDynamicModelEffort,
} from './model-catalog.mjs';
import { buildElicitationResult, elicitationParamsToQuestions } from './acp-elicitation.mjs';
import {
  EXTRA_HELP_FOOTER,
  PRINT_MODE_SLASH_RE,
  formatCliSubcommandReply,
  parseCliSubcommandSlash,
} from './slash-commands.mjs';
import { mapAppModeToAcpMode, resolveAcpModelSelection } from './v2/acp-client.mjs';
import { CancelController } from './cancel-controller.mjs';
import { KeeperLink } from './keeper-link.mjs';
import { alive, findDescendantPids, processClock, procStat, readText, signalKeeperTree, signalToolsSince } from './keeper-process.mjs';
import { createJsonlSearchCache, searchSessions } from './session-search.mjs';

const isFakeAcpBin = (() => {
  const bin = process.env.CCM_AGY_BIN || '';
  if (!bin) return false;
  if (bin.includes('fake-acp')) return true;
  try { return fs.readFileSync(bin, 'utf8').includes('fake-acp.mjs'); } catch { return false; }
})();
if (process.env.CCM_BRIDGE_ENGINE === 'acp' || (isFakeAcpBin && process.env.CCM_BRIDGE_ENGINE !== 'v1')) {
  const { runDaemon } = await import('./agy-daemon.mjs');
  await runDaemon(process.argv.slice(2));
} else {

dns.setDefaultResultOrder('ipv4first');

const VERSION = process.env.CCM_LEGACY_PROTO === '1' ? 1 : 2;
const MAX_EVENTS = 4000;
const MAX_DIFF_BYTES = 1_000_000;
// History sent when the app opens a task; older events are left out past this. The app reads
// each message as one line, and a 61 MB history crashed it with OutOfMemoryError.
const MAX_HISTORY_BYTES = 8 * 1024 * 1024;
// Sent for the user when a task continues after a usage limit resets.
const CONTINUE_PROMPT = 'Your usage limit has reset. Continue where you left off.';
// When a limit's reset time is unknown, retry after this long, doubling up to an hour.
const LIMIT_RETRY_MS = 10 * 60_000;
// Wait this long past a reset before continuing, so the first request isn't refused again.
const LIMIT_GRACE_MS = Number(process.env.CCM_LIMIT_GRACE_MS ?? 60_000);
// How often waiting tasks compare resumeAt with the wall clock. Not one long setTimeout: Node's
// timers stop while Android is in deep sleep, so a 3-hour wait could fire hours late. The app
// also wakes the phone at resumeAt and sends 'tick' (see ResumeAlarm in the app).
const RESUME_CHECK_MS = Number(process.env.CCM_RESUME_CHECK_MS ?? 30_000);
const MAX_ATTACHMENTS = 10;
const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;
// Image types and size kept inline in transcripts; other files are saved to disk for agy to view.
const INLINE_IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/gif', 'image/webp'];
const MAX_INLINE_IMAGE_BYTES = 3_750_000; // 5 MB once base64-encoded
// A finished turn leaves agy's process waiting for the next message, holding memory and waking
// the phone. It's stopped after this long idle; the next message resumes the session (--conversation).
const IDLE_EXIT_MS = Number(process.env.CCM_IDLE_EXIT_MS ?? 60_000);
// Google OAuth access tokens expire after ~1h; renew proactively before expiry and retry auth errors.
const OAUTH_RENEW_LEAD_MS = Number(process.env.CCM_OAUTH_RENEW_LEAD_MS ?? 10 * 60_000);
const OAUTH_RENEW_CHECK_MS = Number(process.env.CCM_OAUTH_RENEW_CHECK_MS ?? 60_000);
const MAX_AUTH_RETRIES_PER_TURN = 2;

// ---------- args & config ----------

const CHROOT_HOME = path.resolve(process.env.CCM_CHROOT_HOME || '/data/ccm/home');
const CHROOT_ROOTFS = path.resolve(process.env.CCM_CHROOT_ROOTFS || '/data/ccm/rootfs');

function parseArgs(argv) {
  // The Debian chroot's own storage (chroot/ccm-chroot) is a default root too, when this side can read it.
  const readable = (d) => { try { fs.accessSync(d, fs.constants.R_OK | fs.constants.X_OK); return fs.statSync(d).isDirectory(); } catch { return false; } };
  const roots = [os.homedir(), ...(readable(CHROOT_HOME) && fs.realpathSync(CHROOT_HOME) !== fs.realpathSync(os.homedir()) ? [CHROOT_HOME] : [])];
  const opts = { host: '127.0.0.1', port: 8765, roots, explicitRoots: false, pair: false, showToken: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => argv[++i];
    if (a === '--host') opts.host = next();
    else if (a === '--port') opts.port = Number(next());
    else if (a === '--roots') { opts.roots = next().split(',').map((r) => path.resolve(r.replace(/^~/, os.homedir()))); opts.explicitRoots = true; }
    else if (a === '--pair') opts.pair = true;
    else if (a === '--show-token') opts.showToken = true;
    else if (a === '--state-dir') opts.stateDir = next();
    else if (a === '-h' || a === '--help') {
      console.log(`Usage: ccm-bridge [--host 127.0.0.1] [--port 8765] [--roots ~/src,~/work] [--pair] [--show-token]

  --host        Interface to listen on. Keep 127.0.0.1 on the phone. On a computer,
                bind a private interface (e.g. Tailscale) — traffic is not encrypted.
  --roots       Folders scanned (two levels deep) for git repositories.
  --pair        Open the app's pairing screen with this bridge's address and token.
  --show-token  Print the access token.`);
      process.exit(0);
    }
  }
  return opts;
}

const opts = parseArgs(process.argv.slice(2));
const stateDir = opts.stateDir ?? path.join(process.env.XDG_STATE_HOME ?? path.join(os.homedir(), '.local', 'state'), 'ccm-bridge');
const sessionsDir = path.join(stateDir, 'sessions');
const attachmentsDir = path.join(stateDir, 'attachments');
// Images agy looked at, per session, named by content hash (see saveImage()).
const imagesDir = path.join(stateDir, 'images');
fs.mkdirSync(sessionsDir, { recursive: true, mode: 0o700 });
const ptyPy = path.join(path.dirname(fileURLToPath(import.meta.url)), 'ptyhost.py'); // not pty.py: that would shadow Python's pty
const keeperJs = path.join(path.dirname(fileURLToPath(import.meta.url)), 'keeper.mjs');
// One folder per running agy process; see keeper.mjs and keeper-link.mjs.
const keepersDir = path.join(stateDir, 'keepers');
// Ensure ~/.local/bin and Termux's agy wrapper directories are on PATH even when started from an app broadcast.
{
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
const claudeBin = process.env.CCM_AGY_BIN ?? process.env.CCM_CLAUDE_BIN ?? 'agy';
const agyDataDir = process.env.CCM_AGY_DIR ?? process.env.AGY_DATA_DIR ?? process.env.ANTIGRAVITY_APP_DATA_DIR ?? path.join(os.homedir(), '.gemini', 'antigravity-cli');
const claudeProjectsDir = path.join(process.env.CLAUDE_CONFIG_DIR ?? path.join(os.homedir(), '.claude'), 'projects');
const HYBRID_SPILLOVER_MODEL = 'gemini-4-hydrogen';
// bypassPermissions is the app's "YOLO" mode (--dangerously-skip-permissions).
const MODES = ['fast', 'acceptEdits', 'plan', 'default', 'auto', 'manual', 'dontAsk', 'bypassPermissions'];

function loadToken() {
  const file = path.join(stateDir, 'token');
  try {
    const t = fs.readFileSync(file, 'utf8').trim();
    if (t.length >= 32) return t;
  } catch {}
  const t = randomBytes(24).toString('base64url');
  fs.writeFileSync(file, t + '\n', { mode: 0o600 });
  return t;
}
const token = loadToken();

// Only one bridge may use a state folder: two would both read the keepers' output and clean up
// each other's keepers (a second bridge started by hand while a restart was under way did that).
const pidFile = path.join(stateDir, 'bridge.pid');
{
  let other = 0;
  try { other = Number(fs.readFileSync(pidFile, 'utf8')); } catch {}
  let running = false;
  try { running = other > 0 && other !== process.pid && fs.readFileSync(`/proc/${other}/cmdline`, 'utf8').includes('ccm-bridge'); } catch {}
  if (running) {
    // --pair or --show-token for the bridge that's already running: that's what the user wants.
    if (opts.pair || opts.showToken) {
      const args = fs.readFileSync(`/proc/${other}/cmdline`, 'utf8').split('\0');
      const arg = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
      const host = arg('--host', '127.0.0.1');
      const url = `agymobile://pair?host=${encodeURIComponent(host === '0.0.0.0' ? '127.0.0.1' : host)}&port=${arg('--port', '8765')}&token=${encodeURIComponent(token)}`;
      console.log(`ccm-bridge is already running (pid ${other}).`);
      if (opts.showToken) console.log(`Token: ${token}\nPair link: ${url}`);
      if (opts.pair) await new Promise((done) => execFile('am', ['start', '-a', 'android.intent.action.VIEW', '-d', url], (err) => { if (err) console.log(`Pair link: ${url}`); done(); }));
      process.exit(0);
    } else {
      console.error(`Another ccm-bridge (pid ${other}) is already using ${stateDir}. Stop it first, or use a different --state-dir.`);
      process.exit(1);
    }
  }
  fs.writeFileSync(pidFile, String(process.pid));
}

function tokenMatches(candidate) {
  if (typeof candidate !== 'string') return false;
  const a = Buffer.from(candidate);
  const b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}

// ---------- keepers ----------
// The bridge's end of a keeper is KeeperLink, in keeper-link.mjs.

/**
 * Inspects the initial JSON-RPC lines of an ACP keeper's `out` file so a restarted bridge
 * can reattach without re-sending `initialize` / `session/resume` or colliding JSON-RPC IDs.
 */
function readKeeperAcpBootstrap(keeperDir) {
  const result = {
    initialized: false,
    sessionId: null,
    availableModels: [],
    currentModeId: null,
    currentModelId: null,
    maxRpcId: 0,
  };
  const outFile = path.join(keeperDir, 'out');
  if (!fs.existsSync(outFile)) return result;
  try {
    const stat = fs.statSync(outFile);
    if (stat.size <= 0) return result;
    const headLen = Math.min(stat.size, 65536);
    const buf = Buffer.alloc(headLen);
    const fd = fs.openSync(outFile, 'r');
    try {
      fs.readSync(fd, buf, 0, headLen, 0);
    } finally {
      fs.closeSync(fd);
    }
    for (const raw of buf.toString('utf8').split('\n')) {
      const line = raw.trim();
      if (!line || !line.startsWith('{')) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      if (typeof msg.id === 'number' && msg.id > result.maxRpcId) result.maxRpcId = msg.id;
      if (msg.result && typeof msg.result === 'object') {
        if (msg.result.protocolVersion !== undefined) result.initialized = true;
        if (typeof msg.result.sessionId === 'string' && msg.result.sessionId) {
          result.initialized = true;
          result.sessionId = msg.result.sessionId;
        }
        if (Array.isArray(msg.result.models?.availableModels) && msg.result.models.availableModels.length) {
          result.availableModels = msg.result.models.availableModels;
        }
        if (typeof msg.result.modes?.currentModeId === 'string') {
          result.currentModeId = msg.result.modes.currentModeId;
        }
        if (typeof msg.result.models?.currentModelId === 'string') {
          result.currentModelId = msg.result.models.currentModelId;
        }
      }
    }
  } catch {}
  return result;
}

// ---------- sessions ----------

const IMAGE_EXT = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' };
const IMAGE_REF = /^[0-9a-f]{32}\.(png|jpg|gif|webp)$/;
const IMAGE_MIME = Object.fromEntries(Object.entries(IMAGE_EXT).map(([m, e]) => [e, m]));

/** Saves a base64 image for [sid] and returns its ref (file name), or null for other types. */
function saveImage(sid, mediaType, data) {
  const ext = IMAGE_EXT[mediaType];
  if (!ext || !sid) return null;
  const ref = `${createHash('sha256').update(data).digest('hex').slice(0, 32)}.${ext}`;
  const file = path.join(imagesDir, sid, ref);
  if (!fs.existsSync(file)) {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, Buffer.from(data, 'base64'), { mode: 0o600 });
  }
  return ref;
}

/**
 * When AGY reads an image file via `read_file` or `view_file`, returns tool_result content blocks
 * including the image so `slimEvent` stores a thumbnail ref for the app; otherwise returns `outText`.
 */
function extractViewedImage(toolName, input, isErr, outText) {
  if (isErr || (toolName !== 'read_file' && toolName !== 'view_file')) return outText;
  const viewedPath = [input?.Path, input?.AbsolutePath, input?.TargetFile].find((p) => typeof p === 'string' && p);
  if (!viewedPath) return outText;
  const ext = path.extname(viewedPath).toLowerCase().slice(1);
  const mime = IMAGE_MIME[ext === 'jpeg' ? 'jpg' : ext];
  if (!mime) return outText;
  try {
    const stat = fs.statSync(viewedPath);
    if (stat.isFile() && stat.size <= MAX_INLINE_IMAGE_BYTES) {
      const data = fs.readFileSync(viewedPath).toString('base64');
      return [
        ...(outText ? [{ type: 'text', text: outText }] : []),
        { type: 'image', source: { type: 'base64', media_type: mime, data } },
      ];
    }
  } catch {}
  return outText;
}

// Images and documents in transcripts (screenshots, video frames Claude Reads) are base64, often
// a megabyte each, too much to send with every message. Images are saved to disk and events keep
// a placeholder with a ref the app can fetch ('image' op); other data is only described.
// tool_use_result repeats the tool output and isn't used by the app, so it's dropped.
function slimEvent(msg, sid) {
  const content = msg?.message?.content;
  if (!msg?.tool_use_result && !Array.isArray(content)) return msg;
  const slimBlock = (b) => {
    if (typeof b?.source?.data === 'string') {
      const ref = b.type === 'image' ? saveImage(sid, b.source.media_type, b.source.data) : null;
      return {
        type: b.type, source: { type: b.source.type, media_type: b.source.media_type },
        omittedBytes: Math.floor(b.source.data.length * 3 / 4), ...(ref ? { ref } : {}),
      };
    }
    if (b?.type === 'tool_result' && Array.isArray(b.content)) return { ...b, content: b.content.map(slimBlock) };
    return b;
  };
  const { tool_use_result, ...rest } = msg;
  return Array.isArray(content) ? { ...rest, message: { ...msg.message, content: content.map(slimBlock) } } : rest;
}

/** The newest events that fit in MAX_HISTORY_BYTES, with a note in place of the rest. */
function historyEvents(events) {
  let bytes = 0;
  let i = events.length;
  while (i > 0) {
    const n = JSON.stringify(events[i - 1]).length;
    if (bytes + n > MAX_HISTORY_BYTES) break;
    bytes += n;
    i--;
  }
  if (i === 0) return events;
  return [{ type: 'bridge', subtype: 'note', message: `${i} earlier events not shown: too large to load on the phone.` }, ...events.slice(i)];
}

const VALID_STEP_STATUSES = new Set(['pending', 'in_progress', 'done', 'skipped', 'failed']);

/** Normalizes AGY `update_steps` or Claude Code `TodoWrite` tool input into `[{ title, status }]`, or null if unrelated. */
function normalizeSteps(toolName, input) {
  if (toolName !== 'update_steps' && toolName !== 'TodoWrite') return null;
  if (!input || typeof input !== 'object') return null;
  let raw = toolName === 'update_steps' ? input.steps : input.todos;
  if (typeof raw === 'string') {
    try { raw = JSON.parse(raw); } catch { return null; }
  }
  if (!Array.isArray(raw)) return null;
  const out = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const title = String(item.title ?? item.content ?? '').trim();
    if (!title) continue;
    let status = String(item.status ?? 'pending').trim().toLowerCase();
    if (status === 'completed') status = 'done';
    if (!VALID_STEP_STATUSES.has(status)) status = 'pending';
    out.push({ title: title.slice(0, 160), status });
    if (out.length >= 24) break;
  }
  return out;
}

/** Human-readable one-line summary of the current step checklist for session activity. */
function formatStepsActivity(steps) {
  if (!Array.isArray(steps) || !steps.length) return '';
  const total = steps.length;
  let done = 0;
  let skipped = 0;
  let failed = 0;
  let active = null;
  for (const s of steps) {
    if (s.status === 'done') done++;
    else if (s.status === 'skipped') skipped++;
    else if (s.status === 'failed') failed++;
    else if (s.status === 'in_progress' && !active) active = s;
  }
  if (active) return `${done}/${total} · ${active.title}`;
  const parts = [`${done}/${total} steps`];
  if (skipped) parts.push(`${skipped} skipped`);
  if (failed) parts.push(`${failed} failed`);
  return parts.join(' · ');
}

/** Recovers the latest step checklist from the current turn in an event list. */
function extractLatestStepsFromEvents(events) {
  if (!Array.isArray(events) || !events.length) return [];
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    if (!e || typeof e !== 'object') continue;
    if (e.type === 'assistant' && Array.isArray(e.message?.content)) {
      const blocks = e.message.content;
      for (let j = blocks.length - 1; j >= 0; j--) {
        const b = blocks[j];
        if (b?.type === 'tool_use') {
          const parsed = normalizeSteps(b.name, b.input);
          if (parsed !== null) return parsed;
        }
      }
    } else if (e.type === 'user') {
      const c = e.message?.content;
      const isUserPrompt = (typeof c === 'string' && c.trim().length > 0) ||
        (Array.isArray(c) && c.some((b) => b?.type === 'text' && String(b.text ?? '').trim().length > 0));
      if (isUserPrompt) break;
    }
  }
  return [];
}

/** Native swarm tool names whose wait/coordination turns must not be treated as hung commands. */
const SWARM_TOOLS = new Set(['swarm', 'post_message', 'read_board', 'swarm_wait']);
const SWARM_BOARD_ACTIVITY = {
  swarm_wait: 'Waiting for posts',
  read_board: 'Reading the board',
  post_message: 'Posting to the board',
};
const SWARM_DIRECTIVE =
  '[Swarm Mode: Execute this request using AGY native Swarm mode. Read ~/.gemini/antigravity-cli/builtin/skills/native_swarm/SKILL.md if needed, name the swarm with `swarm{action:"title", ...}`, add specialized workers via `swarm{action:"add", ...}`, and coordinate on the board with `post_message`, `read_board`, and `swarm_wait` until verified and done.]';

const INTERNAL_HIDDEN_SKILLS = new Set(['swarm_monitor', 'swarm_pane', 'swarm_narrator', 'native_swarm', 'swarm']);
const WORKSPACE_SKILL_DIRS = [
  '.agents/skills',
  '.agent/skills',
  '_agents/skills',
  '_agent/skills',
  '.gemini/skills',
  '.claude/skills',
];

function parseSkillFrontmatter(filePath) {
  let raw = '';
  try {
    const fd = fs.openSync(filePath, 'r');
    try {
      const buf = Buffer.allocUnsafe(16384);
      const bytes = fs.readSync(fd, buf, 0, buf.length, 0);
      raw = buf.toString('utf8', 0, bytes);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return { name: path.basename(path.dirname(filePath)), description: '', modelInvocable: true };
  }
  const fallbackName = path.basename(path.dirname(filePath));
  const m = raw.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!m) return { name: fallbackName, description: '', modelInvocable: true };

  const lines = m[1].split(/\r?\n/);
  let name = fallbackName;
  let description = '';
  let modelInvocable = true;

  for (let i = 0; i < lines.length; i++) {
    const kv = lines[i].match(/^([a-zA-Z0-9_-]+)\s*:\s*(.*)$/);
    if (!kv) continue;
    const key = kv[1].toLowerCase();
    const val = kv[2].trim();
    if (key === 'name' && val) {
      name = val.replace(/^['"]|['"]$/g, '').trim() || fallbackName;
    } else if (key === 'model_invocable') {
      const unquoted = val.replace(/^['"]|['"]$/g, '').trim().toLowerCase();
      if (unquoted === 'false' || unquoted === 'no') modelInvocable = false;
    } else if (key === 'description') {
      if (/^[>|][+-]?$/.test(val)) {
        const parts = [];
        while (i + 1 < lines.length) {
          const next = lines[i + 1];
          if (next.trim() === '') { i++; continue; }
          if (!/^\s+/.test(next)) break;
          parts.push(next.trim());
          i++;
        }
        description = parts.join(' ').replace(/\s+/g, ' ').trim();
      } else {
        description = val.replace(/^['"]|['"]$/g, '').replace(/\s+/g, ' ').trim();
      }
    }
  }
  return { name, description, modelInvocable };
}

function scanSkillsRoot(rootDir, scope, byName) {
  if (!rootDir || !fs.existsSync(rootDir)) return;
  let entries = [];
  try { entries = fs.readdirSync(rootDir, { withFileTypes: true }); } catch { return; }
  for (const entry of entries) {
    const subDir = path.join(rootDir, entry.name);
    let isDir = entry.isDirectory();
    if (!isDir && entry.isSymbolicLink()) {
      try { isDir = fs.statSync(subDir).isDirectory(); } catch { isDir = false; }
    }
    if (!isDir) continue;
    const skillMd = path.join(subDir, 'SKILL.md');
    if (!fs.existsSync(skillMd)) continue;
    const parsed = parseSkillFrontmatter(skillMd);
    const key = parsed.name.toLowerCase();
    if (INTERNAL_HIDDEN_SKILLS.has(key)) continue;
    if (scope === 'builtin' && !parsed.modelInvocable) continue;
    if (byName.has(key)) continue;
    byName.set(key, {
      name: parsed.name,
      description: parsed.description,
      path: skillMd,
      scope,
      builtin: scope === 'builtin',
    });
  }
}

/** Discovers AGY skills in workspace > global > built-in precedence order, deduplicated by name. */
function listSkills(cwd = null) {
  const byName = new Map();
  const home = safeRealpath(os.homedir());

  if (cwd) {
    let dir = safeRealpath(String(cwd));
    const visited = new Set();
    while (dir && !visited.has(dir) && dir !== home) {
      visited.add(dir);
      try {
        if (!fs.statSync(dir).isDirectory()) break;
      } catch {
        break;
      }
      for (const rel of WORKSPACE_SKILL_DIRS) {
        scanSkillsRoot(path.join(dir, rel), 'workspace', byName);
      }
      if (fs.existsSync(path.join(dir, '.git'))) break;
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }

  const globalDirs = [
    ...(process.env.AGY_SKILLS_DIR ? [path.resolve(process.env.AGY_SKILLS_DIR)] : []),
    path.join(os.homedir(), '.gemini', 'config', 'skills'),
    path.join(os.homedir(), '.agents', 'skills'),
    path.join(os.homedir(), '.gemini', 'skills'),
  ];
  for (const gd of globalDirs) scanSkillsRoot(gd, 'global', byName);

  scanSkillsRoot(path.join(agyDataDir, 'builtin', 'skills'), 'builtin', byName);

  const rank = { workspace: 0, global: 1, builtin: 2 };
  return [...byName.values()].sort((a, b) =>
    (rank[a.scope] ?? 9) - (rank[b.scope] ?? 9) || a.name.localeCompare(b.name),
  );
}

function formatSkillDirective(skillName, cwd) {
  const clean = String(skillName ?? '').trim();
  if (!clean) return '';
  const match = listSkills(cwd).find((sk) => sk.name.toLowerCase() === clean.toLowerCase());
  if (match) {
    return `[Selected Skill: ${match.name}]\nThe user explicitly selected the skill "${match.name}" (${match.path}) for this session. Read and strictly follow its SKILL.md instructions before proceeding, overriding other conflicting skills unless the user explicitly asks otherwise.`;
  }
  return `[Selected Skill: ${clean}]\nThe user explicitly selected the skill "${clean}" for this session. Read and strictly follow its SKILL.md instructions before proceeding, overriding other conflicting skills unless the user explicitly asks otherwise.`;
}

/** Returns `<agyDataDir>/brain/<convId>/.system_generated/swarm` when convId is valid, else null. */
function swarmDirForConv(convId) {
  if (!convId || !/^[\w-]+$/.test(String(convId))) return null;
  return path.join(agyDataDir, 'brain', String(convId), '.system_generated', 'swarm');
}

function unquoteSwarmArg(v) {
  if (typeof v !== 'string') return v == null ? '' : String(v);
  const s = v.trim();
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    try { return String(JSON.parse(s)); } catch { return s.slice(1, -1); }
  }
  return s;
}

function summarizeSwarmToolCall(tc) {
  const name = tc?.name || '';
  if (!name) return '';
  if (SWARM_BOARD_ACTIVITY[name]) return SWARM_BOARD_ACTIVITY[name];
  const args = tc.args && typeof tc.args === 'object' ? tc.args : {};
  const summary = unquoteSwarmArg(args.toolSummary || args.toolAction || '');
  if (summary) return summary.slice(0, 96);
  const target = unquoteSwarmArg(args.Path || args.TargetFile || args.AbsolutePath || args.CommandLine || args.Query || args.Pattern || '');
  if (target) return `${name} ${path.basename(target) || target}`.slice(0, 96);
  return name.slice(0, 96);
}

/**
 * Inspects the tail of a swarm member's compact transcript.jsonl to infer live idle/working status,
 * current activity label, and any terminal quota/step failure.
 */
function summarizeSwarmMemberTranscript(convId) {
  const file = convId ? findCliTranscript(convId) : null;
  if (!file || !fs.existsSync(file)) return { idle: null, activity: '', failure: null, mtimeMs: 0 };
  try {
    const stat = fs.statSync(file);
    const readLen = Math.min(stat.size, 32768);
    const buf = Buffer.alloc(readLen);
    const fd = fs.openSync(file, 'r');
    fs.readSync(fd, buf, 0, readLen, stat.size - readLen);
    fs.closeSync(fd);
    const steps = [];
    for (const line of buf.toString('utf8').split('\n')) {
      if (!line.trim()) continue;
      try {
        const obj = JSON.parse(line);
        if (obj && typeof obj === 'object' && obj.type) steps.push(obj);
      } catch {}
    }
    if (!steps.length) return { idle: null, activity: '', failure: null, mtimeMs: stat.mtimeMs };

    let activity = '';
    for (let i = steps.length - 1; i >= 0; i--) {
      const st = steps[i];
      if (st.type !== 'PLANNER_RESPONSE') continue;
      const calls = Array.isArray(st.tool_calls) ? st.tool_calls : [];
      if (calls.some((c) => c?.name === 'swarm_wait')) {
        activity = SWARM_BOARD_ACTIVITY.swarm_wait;
        break;
      }
      const labeled = calls.map(summarizeSwarmToolCall).filter(Boolean).pop();
      if (labeled) { activity = labeled; break; }
      const heading = String(st.thinking || '').split('\n').find((l) => /^#{1,3}\s+/.test(l))?.replace(/^#+\s*/, '').trim();
      if (heading) { activity = heading.slice(0, 96); break; }
    }

    let idle = false;
    const results = [];
    for (let i = steps.length - 1; i >= 0; i--) {
      const st = steps[i];
      if (st.type === 'GENERIC') {
        results.unshift(st);
        continue;
      }
      if (st.type === 'PLANNER_RESPONSE') {
        const calls = Array.isArray(st.tool_calls) ? st.tool_calls : [];
        if (calls.length === 0) {
          idle = results.length === 0;
        } else {
          const waitIdx = calls.findIndex((c) => c?.name === 'swarm_wait');
          idle = waitIdx >= 0 && results.length >= calls.length && results[waitIdx]?.status === 'DONE';
        }
        break;
      }
      break;
    }

    const last = steps[steps.length - 1];
    let failure = null;
    if (last?.type === 'ERROR_MESSAGE') {
      const text = String(last.error || last.content || 'Model error');
      failure = /quota|rate.?limit|\b429\b|resource_exhausted/i.test(text) ? 'quota' : 'error';
    } else if (last?.status === 'ERROR' && Date.now() - stat.mtimeMs >= 60_000) {
      failure = 'error';
    }
    return { idle, activity, failure, mtimeMs: stat.mtimeMs };
  } catch {
    return { idle: null, activity: '', failure: null, mtimeMs: 0 };
  }
}

/**
 * Reads native swarm state (`members.json` + `board.jsonl`) for coordinator conversation `convId`,
 * returning null if no swarm has been created for it.
 */
function readSwarmState(convId) {
  const dir = swarmDirForConv(convId);
  if (!dir) return null;
  const membersFile = path.join(dir, 'members.json');
  if (!fs.existsSync(membersFile)) return null;
  let roster;
  try {
    roster = JSON.parse(fs.readFileSync(membersFile, 'utf8'));
  } catch {
    return null;
  }
  if (!roster || typeof roster !== 'object' || !roster.members || typeof roster.members !== 'object') {
    return null;
  }

  const msgs = [];
  const postCounts = new Map();
  const boardFile = path.join(dir, 'board.jsonl');
  let boardStatKey = '0:0';
  try {
    const st = fs.statSync(boardFile);
    boardStatKey = `${st.mtimeMs}:${st.size}`;
    const raw = fs.readFileSync(boardFile, 'utf8');
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      try {
        const m = JSON.parse(line);
        if (!m || typeof m !== 'object' || m.control) continue;
        const agent = String(m.agent ?? '');
        postCounts.set(agent, (postCounts.get(agent) ?? 0) + 1);
        msgs.push({
          seq: Number(m.seq) || (msgs.length + 1),
          agent,
          text: String(m.text ?? ''),
          time: String(m.time ?? ''),
          ...(typeof m.channel === 'string' && m.channel && m.channel !== 'main' ? { channel: m.channel } : {}),
        });
      } catch {}
    }
  } catch {}
  const head = msgs.length ? Number(msgs[msgs.length - 1].seq) || msgs.length : 0;

  let working = 0;
  let waiting = 0;
  let killed = 0;
  const members = Object.entries(roster.members)
    .filter(([, m]) => m && typeof m === 'object')
    .map(([name, m]) => {
      const role = typeof m.role === 'string' && m.role ? m.role : (/^(narrator|monitor)(?:-\d+)?$/.test(name) ? name.replace(/-\d+$/, '') : 'worker');
      const tr = m.killed ? { idle: true, activity: '', failure: null, mtimeMs: 0 } : summarizeSwarmMemberTranscript(m.conversation_id);
      const status = m.killed
        ? 'killed'
        : (typeof tr.idle === 'boolean'
          ? (tr.idle ? 'waiting' : 'working')
          : (m.wake_mode === 'mentions' || m.wake_mode === 'anything' ? 'waiting' : 'working'));
      if (m.killed) killed++;
      else if (status === 'working') working++;
      else waiting++;
      return {
        name,
        role,
        model: String(m.model || ''),
        status,
        activity: tr.activity || '',
        killed: !!m.killed,
        posts: postCounts.get(name) ?? 0,
        ...(tr.failure ? { failure: tr.failure } : {}),
      };
    })
    .sort((a, b) => (a.role === 'coordinator' ? 0 : 1) - (b.role === 'coordinator' ? 0 : 1) || a.name.localeCompare(b.name));

  const recentMessages = msgs.slice(-120);
  const title = String(roster.title || '');
  const summary = {
    active: working > 0,
    working,
    waiting,
    killed,
    title,
    head,
    members,
  };
  const signature = `${title}|${head}|${boardStatKey}|${members.map((m) => `${m.name}:${m.status}:${m.model}:${m.failure || ''}:${m.activity}:${m.mtimeMs || 0}`).join(';')}`;
  return { summary, messages: recentMessages, signature };
}

/** Collects conversation IDs of all native swarm members so internal workers do not clutter the Resume list. */
function collectSwarmWorkerIds() {
  const ids = new Set();
  const brainDir = path.join(agyDataDir, 'brain');
  try {
    for (const convId of fs.readdirSync(brainDir)) {
      const mf = path.join(brainDir, convId, '.system_generated', 'swarm', 'members.json');
      if (!fs.existsSync(mf)) continue;
      try {
        const roster = JSON.parse(fs.readFileSync(mf, 'utf8'));
        for (const [name, m] of Object.entries(roster?.members || {})) {
          if (name !== 'coordinator' && m?.conversation_id) ids.add(m.conversation_id);
        }
      } catch {}
    }
  } catch {}
  return ids;
}

/** Returns true when new agy sessions should launch via `agy acp` (enables interactive choice boxes via elicitation/create). */
function shouldUseAcpProtocol() {
  if (process.env.CCM_LEGACY_PROTO === '1') return false;
  if (process.env.CCM_AGY_PROTOCOL === 'acp') return true;
  if (process.env.CCM_AGY_PROTOCOL === 'print') return false;
  if (process.env.FAKE_AGY_STREAM === '1') return false;
  return true;
}

// What a turn puts out, and what it asks of the user, by ACP name.
const ACP_OUTPUT = new Set(['agent_message_chunk', 'agent_thought_chunk', 'tool_call', 'tool_call_update']);
const ACP_ACTIONS = { 'session/request_permission': 'permission', 'elicitation/create': 'elicitation' };
const CANCELLED_REPLY = { permission: { outcome: { outcome: 'cancelled' } }, elicitation: { action: 'cancel' } };

function normalizeAcpUsage(u) {
  if (!u) return null;
  return {
    input_tokens: Number(u.inputTokens ?? u.input_tokens) || 0,
    output_tokens: Number(u.outputTokens ?? u.output_tokens) || 0,
    cache_read_input_tokens: Number(u.cachedReadTokens ?? u.cache_read_input_tokens) || 0,
    cache_creation_input_tokens: Number(u.cachedWriteTokens ?? u.cache_creation_input_tokens) || 0,
    thinking_tokens: Number(u.thoughtTokens ?? u.thinking_tokens) || 0,
  };
}

function parseAcpToolInput(raw) {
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

/** @type {Map<string, Session>} */
const sessions = new Map();
/** @type {Set<Client>} */
const clients = new Set();
const sessionSearchCache = createJsonlSearchCache();

class Session {
  constructor({ id, cwd, title, model, effort, mode, createdAt, status, autoContinue, resumeAt, cliSessionId, swarmMode, steps, skill = null }) {
    this.id = id;
    this.cliSessionId = cliSessionId ?? null;
    this.cwd = cwd;
    this.title = title;
    this.model = model ?? null;
    this.currentModel = this.model;
    this.effort = normalizeEffortId(effort);
    this.mode = mode ?? 'bypassPermissions';
    this.createdAt = createdAt ?? Date.now();
    this.updatedAt = this.createdAt;
    this.status = status ?? 'idle'; // working | needs_approval | idle | stopped | error
    this.lastActivity = '';
    this.events = [];
    this.pending = new Map(); // request_id -> control_request message
    this.link = null; // KeeperLink to the running agy process
    this.started = false; // true once agy has created this session id on disk
    this.costUsd = 0;
    this.costBase = 0; // totals from earlier processes, if one started counting from zero
    this.costLast = 0;
    this.inputTokens = 0;
    this.outputTokens = 0;
    this.thinkingTokens = 0;
    this.cacheReadTokens = 0;
    this.requests = 0;
    // Usage limits: a task that hits one waits in status 'limited' until resumeAt; with
    // autoContinue it then carries on by itself.
    this.autoContinue = !!autoContinue;
    this.resumeAt = resumeAt ?? null;
    this.limitHit = false; // this turn ended on a rate_limit error
    this.rejectedResetAt = null; // reset time from this turn's rejected rate_limit_event
    this.limitRetryMs = 0;
    // Background jobs agy started.
    this.background = [];
    this.swarmMode = !!swarmMode; // true when user requested Swarm mode for this session/next message
    this.lastSwarmSig = null;
    this.skill = typeof skill === 'string' && skill.trim() ? skill.trim() : null;
    this.idleTimer = null;
    this.idleExit = false; // agy's process is being stopped for being idle
    this.processInterrupted = false; // agy's process is being stopped due to user interrupt (print mode)
    this.printInterruptAt = 0;
    this.cancel = new CancelController({
      onNudge: () => this.nudgeCancel(),
      onForce: (reason) => this.forceStopTurn(reason),
      onQuiet: () => this.settleCancel(),
    });
    this.afterExit = []; // messages for agy sent meanwhile, for the process that resumes it
    this.stepText = new Map(); // step_index -> accumulated streamed text
    this.emittedTools = new Set(); // step_index where tool_use was emitted
    this.emittedToolNames = new Map(); // step_index -> tool name
    this.emittedThinking = new Set(); // step_index where thinking was emitted
    this.syncedTranscriptSteps = new Set(); // step_index synced from transcript while a background tool was running
    this.turnHadText = false;
    this.endedWithAgentResponse = false;
    this.turnStartedAt = 0;
    this.turnHadStepUsage = false;
    this.turnProducedSideEffects = false;
    this.lastTurnPrompt = null;
    this.lastTurnLegacyContent = null;
    this.activeBilling = null; // 'sub' | 'api'
    this.effectiveModel = this.model;
    this.bucketExhaustedUntil = {};
    this.subFallbackNotified = false;
    this.spilloverNotified = false;
    this.stuckToolDetectedAt = null;
    this.carbonNoticeShown = false; // "Gemini 4 Carbon needs ADC" note, once per launch attempt
    this.hydrogenNoticeShown = false;
    this.hydrogenSubUnsupported = false;
    this.lastErrorResultAt = 0;
    this.wakeupRecoveryActive = false;
    this.wakeupRetryCount = 0;
    this.wakeupRetryTimer = null;
    this.wakeupRetryScheduledAt = 0;
    this.wakeupStallTriggeredStep = -1;
    this.authRetryCount = 0;
    this.authRecoveryActive = false;
    this.lastResultResponse = '';
    this.lastAssistantText = '';
    this.lastSeq = 0;
    this.seqEvents = [];
    this.seenClientMsgs = new Set();
    this.steps = Array.isArray(steps) ? steps : [];
    // ACP-over-keeper state (active when launched with `agy acp`).
    this.acpMode = false;
    this.acpNextRpcId = 1;
    this.acpPendingRpc = new Map();
    this.acpPendingActions = new Map();
    this.acpSessionId = null;
    this.acpInitPromise = null;
    this.acpAvailableModels = [];
    this.acpAppliedMode = null;
    this.acpAppliedModelId = null;
    this.acpAppliedEffort = null;
    this.acpTurn = null;
    this.acpPromptQueue = []; // prompts for once the process is replaced or a cancel has ended
    this.acpPromptsSent = new Set(); // cancel tokens of the prompts agy hasn't replied to
    this.acpTurnReattached = false; // the reply due is to a prompt sent before the bridge restarted
    this.turnClock = 0; // processClock() at the start of the turn
  }

  /** Returns full swarm state (`{ summary, messages, signature }`) if this session has a native swarm dir. */
  readSwarmFull() {
    return readSwarmState(this.cliSessionId ?? this.id);
  }

  /** Returns true while any non-killed worker or coordinator in this session's swarm is mid-turn. */
  hasActiveSwarmWorkers() {
    return Boolean(this.readSwarmFull()?.summary?.active);
  }

  /** Checks for swarm board/worker changes and pushes updates to clients and subscribers. */
  syncSwarmState(force = false) {
    const state = this.readSwarmFull();
    const sig = state?.signature ?? null;
    if (!force && sig === this.lastSwarmSig) return;
    this.lastSwarmSig = sig;
    if (!state) return;
    broadcast({ ev: 'session', session: this.summary() });
    sendToSubscribers(this.id, { ev: 'swarm_board', sid: this.id, swarm: state.summary, messages: state.messages });
  }

  summary() {
    const swarm = this.readSwarmFull()?.summary ?? null;
    return {
      id: this.id, cwd: this.cwd, title: this.title, model: this.model,
      effectiveModel: this.effectiveModel ?? this.model,
      billing: this.activeBilling ?? this.resolveSessionRouting().billing,
      effort: this.effort, mode: this.mode,
      status: this.status, createdAt: this.createdAt, updatedAt: this.updatedAt,
      lastActivity: this.lastActivity, pending: this.pending.size, costUsd: this.costUsd,
      inputTokens: this.inputTokens, outputTokens: this.outputTokens, thinkingTokens: this.thinkingTokens,
      cacheReadTokens: this.cacheReadTokens, requests: this.requests,
      running: Boolean(this.link && !this.link.closed), autoContinue: this.autoContinue, resumeAt: this.resumeAt,
      background: this.background.map((t) => t.description),
      ports: this.ports ?? [],
      swarmMode: this.swarmMode,
      ...(swarm ? { swarm } : {}),
      steps: this.steps,
      skill: this.skill,
      stopping: this.interrupted && !this.acpPromptQueue.length,
    };
  }

  addUsage(u, billing = 'sub', model = null) {
    if (!u || typeof u !== 'object') return false;
    const inp = Number(u.input_tokens) || 0;
    const out = Number(u.output_tokens) || 0;
    const think = Number(u.thinking_tokens) || 0;
    const cacheRead = Number(u.cache_read_input_tokens ?? u.cache_read_tokens) || 0;
    if (!inp && !out && !think && !cacheRead) return false;
    const effectiveOut = out + think;
    this.inputTokens += inp;
    this.outputTokens += effectiveOut;
    this.thinkingTokens += think;
    this.cacheReadTokens += cacheRead;
    this.requests += 1;
    if (process.env.CCM_LEGACY_PROTO !== '1' && billing === 'api') {
      this.costUsd += estimateApiCostUsd(model ?? this.effectiveModel ?? this.currentModel ?? this.model, inp, effectiveOut, cacheRead);
    }
    return true;
  }

  get logFile() { return path.join(sessionsDir, `${this.id}.jsonl`); }
  get attachmentsDir() { return path.join(attachmentsDir, this.id); }

  persistMeta() {
    if (this.archived) return;
    // Pending requests and background jobs are restored if the keeper is still running after a restart.
    const meta = {
      ...this.summary(),
      cliSessionId: this.cliSessionId,
      bucketExhaustedUntil: this.bucketExhaustedUntil,
      started: this.started,
      cliSize: this.cliSize,
      pendingRequests: [...this.pending.values()],
      ...(this.acpPendingActions.size ? { acpPendingActions: [...this.acpPendingActions.entries()] } : {}),
      backgroundTasks: this.background,
    };
    fs.writeFileSync(path.join(sessionsDir, `${this.id}.json`), JSON.stringify(meta));
  }

  record(msg) {
    const u = msg?.type === 'assistant' && msg.message?.model !== '<synthetic>' ? msg.message?.usage : null;
    if (u && !msg.billing) {
      msg = { ...msg, billing: this.activeBilling ?? (isGeminiApiActive() ? 'api' : 'sub') };
    }
    const isEmptyAssistant = msg?.type === 'assistant' && Array.isArray(msg.message?.content) && msg.message.content.length === 0;
    let seq = null;
    if (!isEmptyAssistant) {
      seq = ++this.lastSeq;
      this.events.push(msg);
      this.seqEvents.push({ seq, msg });
      if (this.events.length > MAX_EVENTS) this.events.splice(0, this.events.length - MAX_EVENTS);
      if (this.seqEvents.length > MAX_EVENTS) this.seqEvents.splice(0, this.seqEvents.length - MAX_EVENTS);
    }
    try { fs.appendFileSync(this.logFile, JSON.stringify(msg) + '\n'); } catch {}
    if (u && this.addUsage(u, msg.billing, msg.message?.model)) {
      this.persistMeta();
      broadcast({ ev: 'session', session: this.summary() });
      broadcast({ ev: 'usage_tick', sid: this.id, t: Date.now() });
    }
    return seq;
  }

  setStatus(status, activity) {
    if (this.archived) return;
    this.status = status;
    if (activity !== undefined) this.lastActivity = activity;
    this.updatedAt = Date.now();
    this.persistMeta();
    broadcast({ ev: 'session', session: this.summary() });
    this.scheduleIdleExit();
    syncTermuxWakeLock();
  }

  /** Stops agy's process once the task has been idle for IDLE_EXIT_MS, unless something still needs it. */
  scheduleIdleExit() {
    clearTimeout(this.idleTimer);
    if (!this.link || this.idleExit || !['idle', 'error', 'limited'].includes(this.status)) return;
    this.idleTimer = setTimeout(() => {
      if (!this.link || this.idleExit || !['idle', 'error', 'limited'].includes(this.status) || this.pending.size) return;
      // Background jobs wake agy when they finish, and its child processes (a dev server, say) die with
      // it. Detached ones (a Gradle daemon, nohup jobs) outlive it, even when they listen on a port.
      // Active native swarm workers also run inside agy's process while the coordinator parks on swarm_wait.
      const busy = this.background.length
        || this.hasActiveSwarmWorkers()
        || listProcesses().some((p) => p.sid === this.id && p.role === 'job' && !p.detached);
      if (busy) { this.scheduleIdleExit(); return; } // look again later
      this.idleExit = true;
      this.link.kill();
    }, IDLE_EXIT_MS);
    this.idleTimer.unref();
  }

  /** The user has asked for the turn to end and it hasn't yet: nothing may retry or resume it. */
  get interrupted() { return this.processInterrupted || this.cancel.cancelling; }

  get keeperDir() { return path.join(keepersDir, this.id); }

  /**
   * Resolves --model and --effort for agy dynamically from the discovered model catalog.
   */
  resolveAgyModelEffort(rawModel, rawEffort, billing = 'sub') {
    return resolveDynamicModelEffort(
      { ...modelsCatalog, provider: getConfiguredProvider() },
      rawModel,
      rawEffort,
      billing,
    );
  }

  /** Prunes expired bucket cooldowns and returns true if any subscription bucket is currently marked exhausted. */
  hasActiveBucketCooldown(now = Date.now()) {
    let any = false;
    for (const [b, until] of Object.entries(this.bucketExhaustedUntil)) {
      if (until > now) any = true;
      else delete this.bucketExhaustedUntil[b];
    }
    return any;
  }

  /** Returns true if model's subscription bucket is currently in cooldown or exhausted in live limits. */
  isBucketExhausted(model, limitsObj = limits, now = Date.now()) {
    this.hasActiveBucketCooldown(now);
    const bucket = effectiveBucketForModel(model, limitsObj?.windows);
    return Boolean(this.bucketExhaustedUntil[bucket] > now) || isModelQuotaExhausted(model, limitsObj);
  }

  /** Clears all per-bucket exhaustion cooldowns and fallback notification flags. */
  clearBucketCooldowns() {
    this.bucketExhaustedUntil = {};
    this.subFallbackNotified = false;
    this.spilloverNotified = false;
  }

  /**
   * Decides whether the next agy process runs on Google Subscription ('sub', $0 marginal cost)
   * or the Gemini API ('api'), following the Hybrid cascade:
   * primary subscription model -> Gemini 4 Hydrogen subscription -> Gemini API.
   */
  resolveSessionRouting() {
    if (process.env.CCM_LEGACY_PROTO === '1') {
      return { billing: 'sub', model: this.model, effort: this.effort, reason: 'legacy' };
    }
    const provider = getConfiguredProvider();
    const apiKey = getGeminiApiKey();
    const hasOAuth = hasGoogleOAuthToken();
    const baseModel = this.model ? String(this.model).replace(/-(low|medium|high|xhigh)$/, '') : null;
    const isHydrogen = baseModel === 'gemini-4-hydrogen';
    const isSubOnlyModel = Boolean(baseModel && (baseModel.startsWith('claude-') || baseModel.startsWith('gpt-') || baseModel.includes('orchestrator')));

    if (provider === 'gemini' && apiKey) {
      const apiModel = isSubOnlyModel
        ? HYBRID_SPILLOVER_MODEL
        : this.model;
      return { billing: 'api', model: apiModel, effort: this.effort, reason: 'gemini_provider' };
    }

    if (provider === 'hybrid') {
      if (!hasOAuth) {
        if (!apiKey) return { billing: 'sub', model: this.model, effort: this.effort, reason: 'subscription' };
        const apiModel = isSubOnlyModel
          ? HYBRID_SPILLOVER_MODEL
          : (this.model || HYBRID_SPILLOVER_MODEL);
        return { billing: 'api', model: apiModel, effort: this.effort ?? 'medium', reason: 'no_oauth' };
      }
      if (isHydrogen && this.hydrogenSubUnsupported && apiKey) {
        const cap = getDailyApiLimitUsd();
        const spent = cap > 0 ? todayApiCostUsd() : 0;
        if (!(cap > 0 && spent >= cap)) {
          return { billing: 'api', model: this.model, effort: this.effort, reason: 'hydrogen_sub_unsupported' };
        }
        return { billing: 'sub', model: null, effort: this.effort, reason: 'api_cap_fallback_sub' };
      }
      const targetSubModel = this.model ?? 'agy';
      const targetBucket = effectiveBucketForModel(targetSubModel, limits?.windows);
      if (this.isBucketExhausted(targetSubModel, limits)) {
        const canTryHydrogenSub = !isHydrogen && targetBucket !== 'gemini' && !this.hydrogenSubUnsupported;
        if (canTryHydrogenSub && !this.isBucketExhausted(HYBRID_SPILLOVER_MODEL, limits)) {
          return { billing: 'sub', model: HYBRID_SPILLOVER_MODEL, effort: this.effort, reason: 'hybrid_sub_fallback' };
        }
        if (apiKey) {
          const cap = getDailyApiLimitUsd();
          const spent = cap > 0 ? todayApiCostUsd() : 0;
          if (!(cap > 0 && spent >= cap)) {
            const spilloverModel = baseModel === 'gemini-4-carbon' ? this.model : HYBRID_SPILLOVER_MODEL;
            const spilloverEffort = this.effort ?? 'medium';
            return { billing: 'api', model: spilloverModel, effort: spilloverEffort, reason: 'hybrid_spillover' };
          }
          return { billing: 'sub', model: this.model, effort: this.effort, reason: 'api_cap_reached' };
        }
      }
    }

    return { billing: 'sub', model: this.model, effort: this.effort, reason: 'subscription' };
  }

  ensureProcess() {
    if (this.link && !this.link.closed) return;
    if (this.link?.closed) this.link = null;
    this.idleExit = false;
    this.carbonNoticeShown = false;
    this.hydrogenNoticeShown = false;
    const route = this.resolveSessionRouting();
    const prevBilling = this.activeBilling;
    const prevEffectiveModel = this.effectiveModel;
    this.activeBilling = route.billing;
    this.effectiveModel = route.model;
    if (route.billing === 'sub') {
      if (route.reason === 'subscription') {
        if (prevBilling === 'api' && this.spilloverNotified) {
          this.emitLocal({ type: 'bridge', subtype: 'note', message: 'Subscription quota reset — switched back to Google subscription.' });
        } else if (this.subFallbackNotified && prevEffectiveModel !== route.model) {
          this.emitLocal({ type: 'bridge', subtype: 'note', message: `Subscription quota reset — switched back to ${route.model ?? 'primary model'}.` });
        }
        this.subFallbackNotified = false;
        this.spilloverNotified = false;
      } else if (route.reason === 'hybrid_sub_fallback') {
        if (prevBilling === 'api' && this.spilloverNotified) {
          this.emitLocal({ type: 'bridge', subtype: 'note', message: 'Gemini subscription quota reset — switched back from Gemini API to Google Subscription (Gemini 4 Hydrogen).' });
        } else if (!this.subFallbackNotified) {
          this.emitLocal({
            type: 'bridge',
            subtype: 'note',
            message: 'Subscription quota full — continuing on Google Subscription (Gemini 4 Hydrogen) until primary quota resets.',
          });
        }
        this.spilloverNotified = false;
        this.subFallbackNotified = true;
      }
    } else if (route.reason === 'hybrid_spillover' && !this.spilloverNotified) {
      this.spilloverNotified = true;
      this.emitLocal({
        type: 'bridge',
        subtype: 'note',
        message: 'Subscription quota full — running on Gemini API (Gemini 4 Hydrogen) until subscription quota resets.',
      });
    }

    const useAcp = shouldUseAcpProtocol();
    this.acpMode = useAcp;
    this.resetAcpState();

    // Attachments are saved here; allowing the folder and workspace lets agy access them directly.
    fs.mkdirSync(this.attachmentsDir, { recursive: true, mode: 0o700 });

    const args = useAcp
      ? ['acp']
      : ['-p=', '--input-format', 'stream-json', '--output-format', 'stream-json'];
    if (!useAcp) {
      if (process.env.CCM_LEGACY_PROTO === '1') {
        args.push('--permission-mode', this.mode, '--allow-dangerously-skip-permissions');
        if (this.effort) args.push('--effort', this.effort);
        if (this.model) args.push('--model', this.model);
        args.push(...(this.started ? ['--resume', this.id] : ['--session-id', this.id]));
      } else {
        if (this.mode === 'plan') {
          args.push('--mode', 'plan');
        } else if (this.mode === 'fast' || this.mode === 'acceptEdits') {
          args.push('--mode', 'accept-edits');
        } else if (this.mode === 'bypassPermissions') {
          args.push('--dangerously-skip-permissions');
        }
        const { model, effort } = this.resolveAgyModelEffort(route.model, route.effort, route.billing);
        if (model) args.push('--model', model);
        if (effort) args.push('--effort', effort);
        if (this.cliSessionId) args.push('--conversation', this.cliSessionId);
      }
      args.push('--add-dir', this.cwd, '--add-dir', this.attachmentsDir);
    }

    // agy runs under a keeper, detached, so it outlives the bridge (see keeper.mjs).
    const dir = this.keeperDir;
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    execFileSync('mkfifo', ['-m', '600', path.join(dir, 'in')]);
    const useApi = route.billing === 'api';
    const geminiApiKey = useApi ? getGeminiApiKey() : null;
    // AGY's subscription backend supports Google Pro models directly via OAuth; point Gemini API
    // billing sessions at the local gateway so API keys and thinking parameters route cleanly.
    const carbonTask = String(route.model ?? '').includes('carbon');
    const useGateway = Boolean(carbonGatewayUrl) && useApi;
    const useAdcAuth = !useApi && carbonTask && !hasGoogleOAuthToken() && adcConfigured();
    const noProxy = [process.env.NO_PROXY, '127.0.0.1', 'localhost', '::1'].filter(Boolean).join(',');
    const env = {
      ...process.env,
      AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
      ...(useAcp ? {} : { AGY_SESSION_ID: this.id, CLAUDE_CODE_SESSION_ID: this.id }),
      ...(process.env.CCM_AGY_DIR ? { ANTIGRAVITY_APP_DATA_DIR: agyDataDir } : {}),
      ...(useAdcAuth ? { AGY_ADC_AUTH: '1' } : {}),
      ...(useGateway ? { AGY_LLM_GATEWAY_URL: carbonGatewayUrl, NO_PROXY: noProxy, no_proxy: noProxy } : {}),
      ...(useApi && carbonGatewayUrl ? { GOOGLE_GEMINI_BASE_URL: carbonGatewayUrl } : {}),
    };
    if (useAcp) {
      for (const k of [
        'AGY_SESSION_ID', 'CLAUDE_CODE_SESSION_ID', 'ANTIGRAVITY_CONVERSATION_ID',
        'ANTIGRAVITY_SOURCE_METADATA', 'ANTIGRAVITY_LS_ADDRESS', 'ANTIGRAVITY_CSRF_TOKEN',
        'ANTIGRAVITY_AGENT',
      ]) {
        delete env[k];
      }
    }
    if (!useAdcAuth) delete env.AGY_ADC_AUTH;
    if (!useGateway) delete env.AGY_LLM_GATEWAY_URL;
    if (!(useApi && carbonGatewayUrl)) delete env.GOOGLE_GEMINI_BASE_URL;
    if (geminiApiKey) env.GEMINI_API_KEY = geminiApiKey;
    else delete env.GEMINI_API_KEY;
    applyProxyEnv(env, { requireLoopbackBypass: useGateway });
    spawn(process.execPath, [keeperJs, dir, this.cwd, claudeBin, ...args], { detached: true, stdio: 'ignore', env }).unref();
    this.started = true;
    this.attach();
    this.persistMeta();
    if (process.env.CCM_LEGACY_PROTO === '1') {
      this.writeCli({ type: 'control_request', request_id: `init-${randomUUID()}`, request: { subtype: 'initialize' } });
    }
  }

  resetAcpState() {
    for (const [, p] of this.acpPendingRpc) {
      try { p.reject(new Error('ACP session reset')); } catch {}
    }
    this.acpPendingRpc.clear();
    this.acpPendingActions.clear();
    this.acpSessionId = null;
    this.acpInitPromise = null;
    this.acpAvailableModels = [];
    this.acpAppliedMode = null;
    this.acpAppliedModelId = null;
    this.acpAppliedEffort = null;
    this.acpTurn = null;
  }

  attach(reattaching = false) {
    const info = (() => {
      try { return JSON.parse(fs.readFileSync(path.join(this.keeperDir, 'keeper.json'), 'utf8')); } catch { return null; }
    })();
    const link = new KeeperLink(this.keeperDir, {
      onLine: (line) => this.onLine(line),
      onExit: (code, signal, stderr) => this.onProcessExit(code, signal, stderr, link),
      onTick: () => this.checkStuckTools(),
      reattached: reattaching,
    });
    this.link = link;
    if (reattaching) {
      const proto = info?.protocol;
      this.acpMode = proto === 'acp';
      if (this.acpMode) {
        const acpMeta = readKeeperAcpBootstrap(this.keeperDir);
        this.acpSessionId = acpMeta.sessionId ?? this.cliSessionId ?? null;
        if (this.acpSessionId && !this.cliSessionId) this.cliSessionId = this.acpSessionId;
        if (acpMeta.availableModels.length) this.acpAvailableModels = acpMeta.availableModels;
        if (acpMeta.currentModeId) this.acpAppliedMode = acpMeta.currentModeId;
        if (acpMeta.currentModelId) this.acpAppliedModelId = acpMeta.currentModelId;
        if (acpMeta.initialized) {
          this.acpNextRpcId = Math.max(this.acpNextRpcId, acpMeta.maxRpcId + 1, 1000);
          if (this.acpSessionId) this.acpInitPromise = Promise.resolve();
        }
        if (this.status === 'working' || this.status === 'needs_approval') {
          this.beginAcpTurn();
          this.acpTurnReattached = true;
        }
      }
    }
  }

  beginAcpTurn() {
    this.acpTurn = { turnId: randomUUID(), textBuf: '', thoughtBuf: '', tools: new Map(), msgSeq: 0, toolSeq: 0 };
  }

  /** Closes any in-flight tool_use items so they do not spin indefinitely after an interrupt, stop, or crash. */
  closeRunningTools(reason, isError = true) {
    if (!this.emittedTools.size) return;
    const indices = [...this.emittedTools];
    this.emittedTools.clear();
    this.emittedToolNames.clear();
    for (const idx of indices) {
      this.emitLocal({
        type: 'user',
        uuid: `step-${idx}-result`,
        message: {
          role: 'user',
          content: [{
            type: 'tool_result',
            tool_use_id: `tool-${idx}`,
            content: reason,
            is_error: isError,
          }],
        },
      });
    }
  }

  onProcessExit(code, signal, stderr, exitedLink = null) {
    if (exitedLink && this.link && this.link !== exitedLink) return;
    this.link = null;
    const wasAcp = this.acpMode;
    this.stuckToolDetectedAt = null;
    clearTimeout(this.idleTimer);
    try { this.cliSize = fs.statSync(findCliTranscript(this.cliSessionId ?? this.id)).size; } catch {}
    if (wasAcp) {
      const exitReason = new Error(`agy acp exited (${code ?? signal}): ${String(stderr || '').trim().slice(-300)}`);
      for (const [, p] of this.acpPendingRpc) {
        try { p.reject(exitReason); } catch {}
      }
      this.acpPendingRpc.clear();
      this.acpPendingActions.clear();
      this.acpInitPromise = null;
      this.acpSessionId = null;
      this.acpTurn = null;
      this.acpTurnReattached = false;
      this.acpPromptsSent.clear();
    }
    const cancelled = this.interrupted;
    this.cancel.settle();
    this.processInterrupted = false;
    if (this.archived) {
      this.pending.clear();
      this.background = [];
      syncTermuxWakeLock();
      return;
    }
    if (this.idleExit) {
      // Stopped for being idle: the task itself hasn't changed, unless a message came meanwhile.
      this.idleExit = false;
      const queued = this.afterExit.splice(0);
      const queuedAcp = this.acpPromptQueue.splice(0);
      if ((queued.length || queuedAcp.length) && !this.archived) {
        this.ensureProcess();
        queued.forEach((m) => this.writeCli(m));
        for (const q of queuedAcp) this.runAcpPrompt(q.promptText, q.savedAttachments);
        if (queuedAcp.length) this.setStatus('working', 'Thinking');
        return;
      } else if (cancelled) {
        this.setStatus('idle', 'Interrupted');
        return;
      }
      this.persistMeta();
      broadcast({ ev: 'session', session: this.summary() });
      return;
    }
    this.pending.clear();
    if (this.background.length) {
      this.emitLocal({ type: 'bridge', subtype: 'error', message: `Background work stopped with agy's process: ${this.background.map((t) => t.description).join(', ')}` });
      this.background = [];
    }
    if (cancelled) {
      this.cancelWakeupRetry();
      this.stepText.clear();
      this.closeRunningTools('Interrupted');
      this.turnHadText = false;
      this.endedWithAgentResponse = false;
      this.turnStartedAt = 0;
      this.turnHadStepUsage = false;
      if (this.sendQueuedPrompts()) return;
      this.setStatus('idle', 'Interrupted');
      return;
    }
    this.stepText.clear();
    this.turnHadText = false;
    this.endedWithAgentResponse = false;
    this.turnStartedAt = 0;
    this.turnHadStepUsage = false;
    if (this.status === 'stopped') {
      this.cancelWakeupRetry();
      this.closeRunningTools('Stopped');
      this.setStatus('stopped');
      return;
    }
    if (this.status === 'limited') {
      this.closeRunningTools('Usage limit reached');
      this.setStatus('limited');
      return;
    }
    if (this.wakeupRetryTimer || this.authRecoveryActive) {
      return;
    }
    const unhandledWakeup = this.findUnhandledTaskWakeup();
    if (code === 0 || signal === 'SIGTERM' || code === 143 || (this.status === 'idle' && /stream input cancelled/i.test(String(stderr ?? '')))) {
      if (unhandledWakeup && this.tryRecoverUnhandledWakeup(unhandledWakeup, '', false)) return;
      this.closeRunningTools('Stopped');
      this.setStatus('idle');
    } else {
      const stderrStr = String(stderr ?? '');
      if (this.activeBilling === 'sub' && /rate.?limit|quota|429|resource_exhausted/i.test(stderrStr) && !/prepayment credits are depleted|AI Studio/i.test(stderrStr)) {
        this.closeRunningTools('Usage limit reached');
        if (this.tryHybridSpillover()) return;
      }
      if (this.tryHydrogenApiFallback(stderrStr)) return;
      if (this.tryRecoverAuthFailure(stderrStr, true)) return;
      if (this.tryRecoverUnhandledWakeup(unhandledWakeup, stderrStr, true)) return;
      this.closeRunningTools(`agy exited (${code ?? signal})`);
      this.noteUnavailableCarbon(stderrStr);
      this.emitLocal({ type: 'bridge', subtype: 'error', message: `agy exited (${code ?? signal}). ${stderrStr.trim().slice(-800)}` });
      this.setStatus('error', 'agy exited unexpectedly');
    }
  }

  cancelWakeupRetry() {
    if (this.wakeupRetryTimer) {
      clearTimeout(this.wakeupRetryTimer);
      this.wakeupRetryTimer = null;
    }
    this.wakeupRecoveryActive = false;
    this.wakeupRetryCount = 0;
    this.wakeupRetryScheduledAt = 0;
  }

  /**
   * Inspects the tail of AGY's transcript.jsonl for a high-priority SYSTEM_MESSAGE wakeup
   * (e.g. `Task id ".../task-N" finished with result:` or subagent/schedule notification)
   * that has no subsequent PLANNER_RESPONSE, GENERIC, or USER_INPUT step.
   */
  findUnhandledTaskWakeup() {
    if (process.env.CCM_LEGACY_PROTO === '1') return null;
    const file = findCliTranscript(this.cliSessionId ?? this.id);
    if (!file || !fs.existsSync(file)) return null;
    try {
      const stat = fs.statSync(file);
      const readLen = Math.min(stat.size, 65536);
      const buf = Buffer.alloc(readLen);
      const fd = fs.openSync(file, 'r');
      fs.readSync(fd, buf, 0, readLen, stat.size - readLen);
      fs.closeSync(fd);
      const entries = [];
      for (const line of buf.toString('utf8').split('\n')) {
        if (!line.includes('"step_index"')) continue;
        try {
          const r = JSON.parse(line);
          if (typeof r.step_index === 'number') entries.push(r);
        } catch {}
      }
      if (!entries.length) return null;
      entries.sort((a, b) => a.step_index - b.step_index);
      let wakeupIdx = -1;
      for (let i = entries.length - 1; i >= 0; i--) {
        const r = entries[i];
        if (r.type === 'SYSTEM_MESSAGE' && typeof r.content === 'string' &&
            (/Task id "[^"]*\/task-\d+" (?:finished with result:|was canceled)/i.test(r.content) ||
             /priority=MESSAGE_PRIORITY_HIGH/i.test(r.content))) {
          wakeupIdx = i;
          break;
        }
      }
      if (wakeupIdx < 0) return null;
      const wakeup = entries[wakeupIdx];
      let hasErrorAfter = false;
      let lastErrorText = '';
      for (let j = wakeupIdx + 1; j < entries.length; j++) {
        const after = entries[j];
        if (after.type === 'PLANNER_RESPONSE' || after.type === 'GENERIC' || after.type === 'USER_INPUT') {
          return null;
        }
        if (after.type === 'ERROR_MESSAGE') {
          hasErrorAfter = true;
          lastErrorText = String(after.error || after.content || '');
        }
      }
      const lastEntry = entries[entries.length - 1];
      const lastTs = Date.parse(lastEntry.created_at || wakeup.created_at || '') || stat.mtimeMs;
      return {
        stepIndex: wakeup.step_index,
        hasErrorAfter,
        lastErrorText,
        lastEntryAgeMs: Math.max(0, Date.now() - lastTs),
      };
    } catch {
      return null;
    }
  }

  /**
   * Automatically wakes or reconnects AGY when a background task finished (SYSTEM_MESSAGE written
   * to transcript.jsonl) but AGY failed to process the wakeup due to Android Doze / stale HTTP/2
   * sockets / transient network drops, or exited before handling the wakeup.
   */
  tryRecoverUnhandledWakeup(unhandled, errorText = '', isError = false) {
    if (process.env.CCM_LEGACY_PROTO === '1') return false;
    if (this.archived || this.interrupted || this.status === 'stopped') return false;
    if (this.wakeupRetryTimer) return true;
    const isTransientNet = Boolean(errorText) &&
      /unexpected eof|client conn could not be established|timeout awaiting response headers|connection reset|connection refused|network is unreachable|no such host|dial tcp|tls handshake timeout|temporary failure|fetch failed|stream.*interrupted|broken pipe|\b(?:502|503|504)\b|unavailable|internal error/i.test(errorText);
    if (!unhandled && !(this.wakeupRecoveryActive && isError && isTransientNet)) {
      return false;
    }
    const maxRetries = Number(process.env.CCM_MAX_WAKEUP_RETRIES ?? 12);
    if (this.wakeupRetryCount >= maxRetries) {
      this.wakeupRecoveryActive = false;
      return false;
    }
    this.wakeupRecoveryActive = true;
    this.wakeupRetryCount += 1;
    if (unhandled) this.wakeupStallTriggeredStep = unhandled.stepIndex;
    const backoffTable = [2_000, 5_000, 12_000, 25_000, 45_000, 60_000];
    const defaultDelay = (!isError && unhandled && !unhandled.hasErrorAfter)
      ? 500
      : backoffTable[Math.min(this.wakeupRetryCount - 1, backoffTable.length - 1)];
    const delayMs = process.env.CCM_WAKEUP_RETRY_MS ? Number(process.env.CCM_WAKEUP_RETRY_MS) : defaultDelay;
    if (this.wakeupRetryCount === 1) {
      this.emitLocal({
        type: 'bridge',
        subtype: 'note',
        message: isError || unhandled?.hasErrorAfter
          ? 'Background task finished while network was reconnecting — waking AGY to continue…'
          : 'Background task finished — waking AGY to continue…',
      });
    }
    this.wakeupRetryScheduledAt = Date.now();
    this.wakeupRetryTimer = setTimeout(() => this.runPendingWakeupRetry(), delayMs);
    this.wakeupRetryTimer.unref?.();
    this.setStatus('working', isError || unhandled?.hasErrorAfter
      ? `Reconnecting AGY to continue background task (attempt ${this.wakeupRetryCount})…`
      : 'Continuing after background task…');
    return true;
  }

  runPendingWakeupRetry() {
    if (this.wakeupRetryTimer) {
      clearTimeout(this.wakeupRetryTimer);
      this.wakeupRetryTimer = null;
    }
    this.wakeupRetryScheduledAt = 0;
    if (this.archived || this.interrupted || this.status === 'stopped') {
      this.wakeupRecoveryActive = false;
      syncTermuxWakeLock();
      return;
    }
    this.turnHadText = false;
    this.endedWithAgentResponse = false;
    this.turnStartedAt = Date.now();
    this.turnHadStepUsage = false;
    this.turnProducedSideEffects = false;
    this.restartAfterTurn = false;
    this.lastErrorResultAt = 0;
    if (this.link) {
      this.idleExit = true;
      this.link.kill();
    } else {
      this.ensureProcess();
    }
    this.dispatchUserPrompt('Background task finished — review its output above and continue.');
    this.setStatus('working', 'Thinking');
  }

  /**
   * When a Google Subscription plan does not recognize gemini-4-hydrogen and Hybrid mode has a
   * Gemini API key under the daily cap, automatically retries the turn on the Gemini API.
   */
  tryHydrogenApiFallback(output) {
    if (process.env.CCM_LEGACY_PROTO === '1') return false;
    if (this.activeBilling !== 'sub' || this.hydrogenSubUnsupported) return false;
    const text = String(output ?? '');
    if (!/gemini-4-hydrogen/i.test(text) || !/not recognized|effort is not supported/i.test(text)) return false;
    if (getConfiguredProvider() !== 'hybrid' || !getGeminiApiKey()) return false;
    const cap = getDailyApiLimitUsd();
    const spent = cap > 0 ? todayApiCostUsd() : 0;
    if (cap > 0 && spent >= cap) return false;
    this.hydrogenSubUnsupported = true;
    this.closeRunningTools('Retrying on Gemini API');
    this.emitLocal({
      type: 'bridge',
      subtype: 'note',
      message: 'This Google subscription plan does not include Gemini 4 Hydrogen — continuing on Gemini API.',
    });
    const retryPrompt = this.lastTurnPrompt || CONTINUE_PROMPT;
    this.turnHadText = false;
    this.endedWithAgentResponse = false;
    this.turnStartedAt = Date.now();
    this.turnHadStepUsage = false;
    this.turnProducedSideEffects = false;
    this.restartAfterTurn = false;
    if (this.link) {
      this.idleExit = true;
      this.link.kill();
    } else {
      this.ensureProcess();
    }
    this.dispatchUserPrompt(retryPrompt);
    this.setStatus('working', 'Continuing on Gemini API (4 Hydrogen)…');
    return true;
  }

  /**
   * Automatically renews the Google OAuth session and retries/continues the interrupted turn
   * when AGY fails with an authentication error (401 UNAUTHENTICATED, expired token, etc.).
   */
  tryRecoverAuthFailure(errorText, fromProcessExit = false) {
    if (process.env.CCM_LEGACY_PROTO === '1') return false;
    if (this.archived || this.interrupted || this.status === 'stopped') return false;
    if (this.authRecoveryActive) return true;
    if (!isAutoRenewEnabled()) return false;
    if (this.activeBilling === 'api' || isGeminiApiActive()) return false;
    const oauth = readGoogleOAuthInfo();
    if (!oauth?.hasRefreshToken) return false;
    if (!isAuthFailureText(errorText)) return false;
    if (this.authRetryCount >= MAX_AUTH_RETRIES_PER_TURN) return false;

    this.authRetryCount += 1;
    this.authRecoveryActive = true;
    if (fromProcessExit || this.link) {
      this.closeRunningTools('Renewing Google login…', true);
    }
    this.emitLocal({
      type: 'bridge',
      subtype: 'note',
      message: 'Google session token expired — renewing login and retrying…',
    });
    this.setStatus('working', 'Renewing Google login…');
    if (this.link) {
      this.idleExit = true;
      this.link.kill();
    }

    (async () => {
      try {
        const res = await renewGoogleOAuth({ force: true, reason: 'session_auth_error' });
        if (!this.authRecoveryActive || this.archived || this.interrupted || this.status === 'stopped') return;
        if (!res.ok) {
          this.authRecoveryActive = false;
          const msg = res.needsRelogin
            ? `Google login expired (${res.error || 're-authentication required'}). Open Settings to log in again.`
            : `Google login auto-renewal failed: ${res.error || errorText}`;
          this.emitLocal({ type: 'bridge', subtype: 'error', message: msg });
          this.setStatus('error', res.needsRelogin ? 'Google login expired — sign in again' : 'Google login renewal failed');
          return;
        }
        const retryPrompt = (!this.cliSessionId || !this.turnProducedSideEffects) && this.lastTurnPrompt
          ? this.lastTurnPrompt
          : 'Google authentication has been renewed. Continue where you left off.';
        this.emitLocal({ type: 'bridge', subtype: 'note', message: 'Google login renewed automatically — continuing.' });
        this.turnHadText = false;
        this.endedWithAgentResponse = false;
        this.turnStartedAt = Date.now();
        this.turnHadStepUsage = false;
        this.turnProducedSideEffects = false;
        this.restartAfterTurn = false;
        this.lastErrorResultAt = 0;
        if (!this.link) {
          this.idleExit = false;
          this.ensureProcess();
        }
        this.dispatchUserPrompt(retryPrompt);
        this.authRecoveryActive = false;
        this.setStatus('working', 'Continuing after login renewal');
      } catch (e) {
        this.authRecoveryActive = false;
        if (this.archived || this.interrupted || this.status === 'stopped') return;
        this.emitLocal({ type: 'bridge', subtype: 'error', message: `Google login auto-renewal failed: ${e?.message || e}` });
        this.setStatus('error', 'Google login renewal failed');
      }
    })();
    return true;
  }

  /**
   * Explains when Gemini 4 Carbon or Gemini 4 Hydrogen needs ADC or a Gemini API key instead of
   * leaving only a raw CLI rejection message.
   */
  noteUnavailableCarbon(output) {
    const text = String(output ?? '');
    if (!this.hydrogenNoticeShown && /gemini-4-hydrogen/.test(text) && /not recognized|effort is not supported/i.test(text)) {
      this.hydrogenNoticeShown = true;
      this.emitLocal({
        type: 'bridge',
        subtype: 'note',
        message: 'Gemini 4 Hydrogen is not available on this Google subscription plan. Switch models or add a Gemini API key in Settings › AGY account (Hybrid or Gemini API mode).',
      });
      return;
    }
    if (this.carbonNoticeShown) return;
    if (!/gemini-4-carbon/.test(text) || !/not recognized|effort is not supported/i.test(text)) return;
    this.carbonNoticeShown = true;
    const message = 'Gemini 4 Carbon is not available on this Google subscription plan. Switch models or add a Gemini API key in Settings › AGY account (Hybrid or Gemini API mode).';
    this.emitLocal({ type: 'bridge', subtype: 'note', message });
  }

  writeCli(obj) {
    if (this.idleExit) { this.afterExit.push(obj); return true; }
    if (!this.link || this.link.closed) return false;
    return this.link.write(JSON.stringify(obj));
  }

  onLine(line) {
    line = line.trim();
    if (!line) return;
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    if (this.acpMode || msg.jsonrpc === '2.0') {
      this.acpMode = true;
      this.onAcpLine(msg);
      return;
    }
    this.onCliMessage(msg);
  }

  acpWriteRaw(obj) {
    if (!this.link || this.link.closed) return false;
    return this.link.write(JSON.stringify(obj));
  }

  acpRequest(method, params = {}, timeoutMs = 0) {
    if (!this.link || this.link.closed) return Promise.reject(new Error('ACP keeper is not running'));
    const id = this.acpNextRpcId++;
    return new Promise((resolve, reject) => {
      let timer = null;
      const done = (fn, val) => {
        if (timer) { clearTimeout(timer); timer = null; }
        fn(val);
      };
      this.acpPendingRpc.set(String(id), {
        resolve: (val) => done(resolve, val),
        reject: (err) => done(reject, err),
      });
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          const pending = this.acpPendingRpc.get(String(id));
          if (!pending) return;
          this.acpPendingRpc.delete(String(id));
          pending.reject(new Error(`ACP request "${method}" timed out after ${Math.round(timeoutMs / 1000)}s`));
        }, timeoutMs);
        timer.unref?.();
      }
      if (!this.acpWriteRaw({ jsonrpc: '2.0', id, method, params })) {
        this.acpPendingRpc.delete(String(id));
        if (timer) { clearTimeout(timer); timer = null; }
        reject(new Error('Failed to write to ACP keeper stdin'));
      }
    });
  }

  acpNotify(method, params = {}) {
    return this.acpWriteRaw({ jsonrpc: '2.0', method, params });
  }

  async ensureAcpSession(route) {
    if (this.acpSessionId && this.acpInitPromise) {
      await this.acpInitPromise;
      await this.applyAcpSessionOptions(route);
      return this.acpSessionId;
    }
    if (this.acpInitPromise) {
      await this.acpInitPromise;
      await this.applyAcpSessionOptions(route);
      return this.acpSessionId;
    }
    this.acpInitPromise = (async () => {
      await this.acpRequest('initialize', {
        protocolVersion: 1,
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
          elicitation: { form: {} },
        },
        clientInfo: { name: 'agy-mobile-bridge', version: '0.3.0' },
      }, 30_000);

      const additionalDirectories = [this.cwd, this.attachmentsDir].filter(Boolean);
      let res = null;
      if (this.cliSessionId) {
        try {
          res = await this.acpRequest('session/resume', {
            sessionId: this.cliSessionId,
            cwd: this.cwd,
            mcpServers: [],
            additionalDirectories,
          }, 45_000);
        } catch {
          res = null;
        }
      }
      if (!res) {
        res = await this.acpRequest('session/new', {
          cwd: this.cwd,
          mcpServers: [],
          additionalDirectories,
        }, 45_000);
      }
      this.acpSessionId = res?.sessionId ?? this.cliSessionId;
      if (this.acpSessionId) this.cliSessionId = this.acpSessionId;
      if (Array.isArray(res?.models?.availableModels)) {
        this.acpAvailableModels = res.models.availableModels;
      }
      this.acpAppliedMode = res?.modes?.currentModeId ?? null;
      this.acpAppliedModelId = res?.models?.currentModelId ?? null;
      this.acpAppliedEffort = null;

      const hasInit = this.events.some((e) => e?.type === 'system' && e?.subtype === 'init' && e?.session_id === this.cliSessionId);
      if (!hasInit) {
        this.onCliMessage({
          type: 'system',
          subtype: 'init',
          model: this.effectiveModel ?? this.model ?? this.acpAppliedModelId ?? 'agy',
          cwd: this.cwd,
          permissionMode: this.mode,
          session_id: this.cliSessionId,
        });
      }
    })();
    try {
      await this.acpInitPromise;
    } catch (e) {
      this.acpInitPromise = null;
      throw e;
    }
    await this.applyAcpSessionOptions(route);
    return this.acpSessionId;
  }

  async applyAcpSessionOptions(route) {
    if (!this.acpSessionId || !this.link || this.link.closed) return;
    const acpMode = mapAppModeToAcpMode(this.mode);
    if (acpMode !== this.acpAppliedMode) {
      try {
        await this.acpRequest('session/set_mode', { sessionId: this.acpSessionId, modeId: acpMode }, 15_000);
        this.acpAppliedMode = acpMode;
      } catch {}
    }

    const avail = this.acpAvailableModels.length ? this.acpAvailableModels : modelsCatalog.models.flatMap((m) => (
      m.efforts?.length ? m.efforts.map((e) => ({ modelId: e.variantId || `${m.id}-${e.id}`, name: `${m.label} (${e.label})` })) : [{ modelId: m.id, name: m.label }]
    ));
    const { modelId, thoughtLevel } = resolveAcpModelSelection(avail, route.model, route.effort, route.billing);
    if (modelId && modelId !== this.acpAppliedModelId) {
      try {
        await this.acpRequest('session/set_model', { sessionId: this.acpSessionId, modelId }, 15_000);
        this.acpAppliedModelId = modelId;
        this.currentModel = modelId;
      } catch {}
    }
    if (thoughtLevel && thoughtLevel !== this.acpAppliedEffort) {
      try {
        await this.acpRequest('session/set_config_option', {
          sessionId: this.acpSessionId,
          configId: 'thought_level',
          value: thoughtLevel,
        }, 15_000);
        this.acpAppliedEffort = thoughtLevel;
      } catch {}
    }
  }

  flushAcpTurnText(usage = null) {
    const turn = this.acpTurn;
    if (!turn) return false;
    const text = turn.textBuf;
    const thinking = turn.thoughtBuf;
    turn.textBuf = '';
    turn.thoughtBuf = '';
    const blocks = [];
    if (thinking && thinking.trim()) blocks.push({ type: 'thinking', thinking: thinking.trim() });
    if (text && text.trim()) blocks.push({ type: 'text', text });
    if (!blocks.length && !usage) return false;
    turn.msgSeq += 1;
    const msgId = `${this.cliSessionId ?? this.id}-acp-${turn.turnId.slice(0, 8)}-${turn.msgSeq}`;
    this.onCliMessage({
      type: 'assistant',
      uuid: msgId,
      timestamp: new Date().toISOString(),
      cwd: this.cwd,
      billing: this.activeBilling ?? (isGeminiApiActive() ? 'api' : 'sub'),
      message: {
        id: msgId,
        model: this.effectiveModel ?? this.currentModel ?? this.model ?? this.acpAppliedModelId ?? 'agy',
        role: 'assistant',
        content: blocks,
        ...(usage ? { usage } : {}),
      },
    });
    if (text && text.trim()) this.turnHadText = true;
    return true;
  }

  closeAcpTools(reason, isError = true) {
    const turn = this.acpTurn;
    if (!turn) return;
    for (const [toolCallId, rec] of turn.tools.entries()) {
      if (rec.closed) continue;
      rec.closed = true;
      this.onCliMessage({
        type: 'user',
        uuid: `${turn.turnId}-tool-res-${toolCallId}`,
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: toolCallId, content: reason, is_error: isError }],
        },
      });
    }
  }

  onAcpLine(msg) {
    // 1. Response to an outbound JSON-RPC request
    if (msg.id !== undefined && msg.id !== null && !msg.method) {
      const entry = this.acpPendingRpc.get(String(msg.id));
      if (!entry) {
        if (this.acpTurnReattached && this.cancel.cancelling && (msg.error || msg.result?.stopReason)) {
          this.recordCancelledUsage(msg.result);
          this.settleCancel();
          return;
        }
        // Reattached mid-turn after a bridge restart: the original `session/prompt` caller's
        // Promise was lost across restart, so finalize the turn directly when its response arrives.
        if (this.acpTurn && (this.status === 'working' || this.status === 'needs_approval')) {
          if (msg.error) {
            const err = new Error(msg.error.message || JSON.stringify(msg.error));
            err.code = msg.error.code;
            err.data = msg.error.data;
            this.finishAcpTurnError(err);
          } else if (msg.result && typeof msg.result === 'object' && 'stopReason' in msg.result) {
            this.finishAcpTurnSuccess(msg.result);
          }
        }
        return;
      }
      this.acpPendingRpc.delete(String(msg.id));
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

    // 2. Server -> Client request (elicitation/create for ask_question, or session/request_permission)
    if (msg.id !== undefined && msg.id !== null && msg.method) {
      const action = ACP_ACTIONS[msg.method];
      if (action && !this.cancel.admit()) {
        this.acpWriteRaw({ jsonrpc: '2.0', id: msg.id, result: CANCELLED_REPLY[action] });
        return;
      }
      if (msg.method === 'elicitation/create') {
        this.flushAcpTurnText();
        const parsed = elicitationParamsToQuestions(msg.params);
        if (!parsed.questions.length) {
          this.acpWriteRaw({ jsonrpc: '2.0', id: msg.id, result: { action: 'decline' } });
          return;
        }
        const requestId = `elicit-${msg.id}-${randomUUID().slice(0, 8)}`;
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
        this.acpPendingActions.set(requestId, { kind: 'elicitation', rpcId: msg.id, parsed });
        this.onCliMessage(controlReq);
        return;
      }

      if (msg.method === 'session/request_permission') {
        const tc = msg.params?.toolCall ?? {};
        const options = Array.isArray(msg.params?.options) ? msg.params.options : [];
        const name = tc.name || tc.title || 'Tool';
        const input = parseAcpToolInput(tc.args ?? tc.rawInput ?? {});
        const pickAllow = (always) => (always
          ? (options.find((o) => o.kind === 'allow_always') ?? options.find((o) => o.kind === 'allow_once' || /allow/i.test(o.optionId || o.name || '')) ?? options[0])
          : (options.find((o) => o.kind === 'allow_once') ?? options.find((o) => o.kind === 'allow_always' || /allow/i.test(o.optionId || o.name || '')) ?? options[0]));
        const pickReject = (always) => (always
          ? (options.find((o) => o.kind === 'reject_always') ?? options.find((o) => o.kind === 'reject_once' || /deny|reject/i.test(o.optionId || o.name || '')))
          : (options.find((o) => o.kind === 'reject_once') ?? options.find((o) => o.kind === 'reject_always' || /deny|reject/i.test(o.optionId || o.name || ''))));

        if (this.mode === 'bypassPermissions') {
          const opt = pickAllow(false);
          this.acpWriteRaw({
            jsonrpc: '2.0',
            id: msg.id,
            result: opt ? { outcome: { outcome: 'selected', optionId: opt.optionId } } : { outcome: { outcome: 'cancelled' } },
          });
          return;
        }
        if (this.mode === 'dontAsk') {
          const opt = pickReject(false);
          this.acpWriteRaw({
            jsonrpc: '2.0',
            id: msg.id,
            result: opt ? { outcome: { outcome: 'selected', optionId: opt.optionId } } : { outcome: { outcome: 'cancelled' } },
          });
          return;
        }
        this.flushAcpTurnText();
        const requestId = `perm-${msg.id}-${randomUUID().slice(0, 8)}`;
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
        this.acpPendingActions.set(requestId, { kind: 'permission', rpcId: msg.id, options });
        this.onCliMessage(controlReq);
        return;
      }

      this.acpWriteRaw({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `Method not implemented: ${msg.method}` } });
      return;
    }

    // 3. Server -> Client notification (session/update)
    if (msg.method === 'session/update') {
      const update = msg.params?.update;
      if (!update) return;
      const type = update.sessionUpdate;
      if (ACP_OUTPUT.has(type)) {
        if (!this.cancel.admit()) return; // what was still on its way when the turn was cancelled
        if (!this.acpTurn) this.beginAcpTurn();
      }
      const turn = this.acpTurn;

      if (type === 'agent_thought_chunk') {
        const text = update?.content?.text ?? (typeof update?.content === 'string' ? update.content : '');
        if (text && turn) turn.thoughtBuf += text;
        if (this.status === 'working' && this.lastActivity !== 'Thinking…') {
          this.setStatus('working', 'Thinking…');
        }
        return;
      }

      if (type === 'agent_message_chunk') {
        const text = update?.content?.text ?? (typeof update?.content === 'string' ? update.content : '');
        if (!text || !turn) return;
        turn.textBuf += text;
        this.onCliMessage({ type: 'stream_event', text_delta: text });
        return;
      }

      if (type === 'tool_call') {
        if (!turn) return;
        this.flushAcpTurnText();
        const toolCallId = update.toolCallId || `tool-${++turn.toolSeq}`;
        if (turn.tools.has(toolCallId)) return;
        const name = update.name || update.title || 'Tool';
        const input = parseAcpToolInput(update.args ?? update.rawInput ?? {});
        turn.tools.set(toolCallId, { name, input, closed: false });
        this.onCliMessage({
          type: 'assistant',
          uuid: `${turn.turnId}-tool-use-${toolCallId}`,
          timestamp: new Date().toISOString(),
          cwd: this.cwd,
          message: {
            id: `${this.cliSessionId ?? this.id}-tool-${toolCallId}`,
            model: this.effectiveModel ?? this.currentModel ?? this.model ?? this.acpAppliedModelId ?? 'agy',
            role: 'assistant',
            content: [{ type: 'tool_use', id: toolCallId, name, input }],
          },
        });
        if (SWARM_TOOLS.has(name)) this.syncSwarmState(true);
        return;
      }

      if (type === 'tool_call_update') {
        if (!turn) return;
        const toolCallId = update.toolCallId;
        if (!toolCallId) return;
        let rec = turn.tools.get(toolCallId);
        if (!rec) {
          this.flushAcpTurnText();
          const name = update.name || update.title || 'Tool';
          const input = parseAcpToolInput(update.args ?? update.rawInput ?? {});
          rec = { name, input, closed: false };
          turn.tools.set(toolCallId, rec);
          this.onCliMessage({
            type: 'assistant',
            uuid: `${turn.turnId}-tool-use-${toolCallId}`,
            timestamp: new Date().toISOString(),
            cwd: this.cwd,
            message: {
              id: `${this.cliSessionId ?? this.id}-tool-${toolCallId}`,
              model: this.effectiveModel ?? this.currentModel ?? this.model ?? this.acpAppliedModelId ?? 'agy',
              role: 'assistant',
              content: [{ type: 'tool_use', id: toolCallId, name, input }],
            },
          });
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
          this.onCliMessage({
            type: 'user',
            uuid: `${turn.turnId}-tool-res-${toolCallId}`,
            message: {
              role: 'user',
              content: [{ type: 'tool_result', tool_use_id: toolCallId, content, is_error: isErr }],
            },
          });
          if (SWARM_TOOLS.has(rec.name)) this.syncSwarmState(true);
        }
        return;
      }

      if (type === 'current_mode_update' && update.currentModeId) {
        this.acpAppliedMode = update.currentModeId;
      }
    }
  }

  finishAcpTurnSuccess(res) {
    this.flushAcpTurnText(normalizeAcpUsage(res?.usage));
    if (res?.stopReason === 'cancelled') this.closeAcpTools('Interrupted', true);
    else this.closeAcpTools('Done', false);
    this.acpTurn = null;
    this.acpTurnReattached = false;
    clearOAuthRenewalError(true);
    this.onCliMessage({
      type: 'result',
      subtype: res?.stopReason === 'cancelled' ? 'cancelled' : 'success',
      is_error: false,
      result: this.lastAssistantText || '',
      duration_ms: this.turnStartedAt ? Date.now() - this.turnStartedAt : 0,
      num_turns: 1,
      total_cost_usd: this.costUsd,
    });
    this.syncSwarmState();
    refreshAgyLimits(true);
  }

  finishAcpTurnError(err) {
    const errText = String(err?.message || err || 'ACP turn failed');
    this.flushAcpTurnText();
    this.closeAcpTools(errText, true);
    this.acpTurn = null;
    this.acpTurnReattached = false;
    if (this.archived || this.status === 'stopped') return;
    if (this.tryHydrogenApiFallback(errText)) return;
    if (this.tryRecoverAuthFailure(errText, false)) return;
    if (/rate.?limit|quota|429|resource_exhausted|individual quota reached/i.test(errText) &&
        !/prepayment credits are depleted|AI Studio/i.test(errText)) {
      this.limitHit = true;
      this.markBucketExhausted(this.effectiveModel ?? this.currentModel ?? this.model ?? 'agy', null);
      if (this.tryHybridSpillover()) {
        this.limitHit = false;
        return;
      }
    }
    this.noteUnavailableCarbon(errText);
    this.onCliMessage({
      type: 'result',
      subtype: 'error',
      is_error: true,
      result: errText,
      duration_ms: this.turnStartedAt ? Date.now() - this.turnStartedAt : 0,
      num_turns: 1,
      total_cost_usd: this.costUsd,
    });
  }

  runAcpPrompt(promptText, savedAttachments = []) {
    if (this.idleExit && (!this.link || this.link.closed)) this.idleExit = false;
    if (this.idleExit || this.cancel.cancelling) {
      this.acpPromptQueue.push({ promptText, savedAttachments });
      if (this.cancel.cancelling) this.cancel.hurry();
      return;
    }
    if (!this.link || this.link.closed) this.ensureProcess();
    const link = this.link;
    const route = this.resolveSessionRouting();
    const promptBlocks = [
      ...savedAttachments.filter((a) => a.inline).map((a) => ({ type: 'image', data: a.data, mimeType: a.mime })),
      { type: 'text', text: promptText },
    ];
    const turn = this.cancel.begin();
    this.turnClock = processClock();
    const ready = this.ensureAcpSession(route).catch((err) => {
      if (/ACP request "(?:initialize|session\/resume|session\/new)" timed out/.test(String(err?.message || '')) && link && !link.closed) {
        link.kill();
      }
      throw err;
    });

    (async () => {
      try {
        // Cancelled while starting: agy never hears of the prompt, and keeps starting for the next.
        if ((await this.cancel.guard(ready, turn, 'start')).cancelled || turn.cancelled) return;
        if (!this.acpTurn) this.beginAcpTurn();
        this.acpPromptsSent.add(turn);
        const reply = await this.cancel.guard(this.acpRequest('session/prompt', {
          sessionId: this.acpSessionId,
          prompt: promptBlocks,
        }), turn);
        if (reply.cancelled) return; // settled without a reply
        this.acpPromptsSent.delete(turn);
        if (turn.cancelled) {
          this.recordCancelledUsage(reply.value);
          if (!this.acpPromptsSent.size) this.settleCancel();
        } else if (this.acpPromptsSent.size > 0) {
          // A newer prompt is already in flight (e.g. follow-up sent while a background task kept
          // the earlier prompt open): flush the earlier turn's text/usage without flipping to idle.
          this.flushAcpTurnText(normalizeAcpUsage(reply.value?.usage));
          if (!this.acpTurn) this.beginAcpTurn();
        } else {
          this.finishAcpTurnSuccess(reply.value);
        }
      } catch (err) {
        this.acpPromptsSent.delete(turn);
        if (!turn.cancelled) {
          if (this.acpPromptsSent.size > 0) {
            this.flushAcpTurnText();
            if (!this.acpTurn) this.beginAcpTurn();
          } else {
            this.finishAcpTurnError(err);
          }
        } else if (!this.acpPromptsSent.size) {
          this.settleCancel();
        }
      }
    })();
  }

  /** Sends the messages that waited for a cancel to end or the process to be replaced, if any. */
  sendQueuedPrompts() {
    if (this.idleExit || !this.acpPromptQueue.length) return false;
    for (const q of this.acpPromptQueue.splice(0)) this.runAcpPrompt(q.promptText, q.savedAttachments);
    this.setStatus('working', 'Thinking');
    return true;
  }

  dispatchUserPrompt(promptText, savedAttachments = [], legacyContent = null) {
    const liveLink = this.link && !this.link.closed;
    if (process.env.CCM_LEGACY_PROTO === '1') {
      this.writeCli({ type: 'user', message: { role: 'user', content: legacyContent ?? promptText } });
    } else if (this.acpMode || (!liveLink && shouldUseAcpProtocol())) {
      this.runAcpPrompt(promptText, savedAttachments);
    } else {
      this.writeCli({
        event: 'user',
        message: { role: 'user', content: [{ type: 'text', text: promptText }] },
      });
    }
  }

  /** Reads the model's internal thinking for a step from agy's transcript.jsonl if available. */
  readStepThinking(stepIndex) {
    if (this.emittedThinking.has(stepIndex)) return null;
    const convId = this.cliSessionId ?? this.id;
    const file = path.join(agyDataDir, 'brain', convId, '.system_generated', 'logs', 'transcript.jsonl');
    try {
      const lines = fs.readFileSync(file, 'utf8').split('\n');
      for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i];
        if (!line || !line.includes(`"step_index":${stepIndex}`)) continue;
        const r = JSON.parse(line);
        if (r.step_index === stepIndex && typeof r.thinking === 'string' && r.thinking.trim()) {
          this.emittedThinking.add(stepIndex);
          return r.thinking.trim();
        }
      }
    } catch {}
    return null;
  }

  /**
   * Detects and unblocks background commands that have been backgrounded by AGY CLI
   * but whose child process is still running and blocking the sequential stream-json emitter.
   */
  checkStuckTools() {
    this.syncSwarmState();
    if (this.acpMode || this.pending.size > 0 || this.status !== 'working' || !this.link) {
      this.stuckToolDetectedAt = null;
      return;
    }
    const claudePid = this.link.info?.claudePid;
    if (!claudePid || !alive(claudePid)) return;

    if (this.emittedTools.size === 0) {
      this.stuckToolDetectedAt = null;
      if (this.pending.size === 0 && !this.wakeupRetryTimer) {
        const unhandled = this.findUnhandledTaskWakeup();
        if (unhandled && unhandled.stepIndex !== this.wakeupStallTriggeredStep) {
          const stallMs = process.env.CCM_UNHANDLED_WAKEUP_STALL_MS
            ? Number(process.env.CCM_UNHANDLED_WAKEUP_STALL_MS)
            : (unhandled.hasErrorAfter ? 45_000 : 90_000);
          if (unhandled.lastEntryAgeMs >= stallMs) {
            this.tryRecoverUnhandledWakeup(unhandled, unhandled.lastErrorText, unhandled.hasErrorAfter);
          }
        }
      }
      return;
    }

    if ([...this.emittedTools].every((idx) => SWARM_TOOLS.has(this.emittedToolNames.get(idx)))) {
      this.stuckToolDetectedAt = null;
      return;
    }

    const file = findCliTranscript(this.cliSessionId ?? this.id);
    if (!file || !fs.existsSync(file)) return;

    const minActiveStep = Math.min(...this.emittedTools);
    let maxTranscriptStep = -1;
    let taskKilled = false;
    let minActiveStepDone = false;
    const stepsByIndex = new Map();
    const completedBgTasks = new Map(); // taskStepIdx -> { state, output }
    try {
      const stat = fs.statSync(file);
      const readLen = Math.min(stat.size, 65536);
      const buf = Buffer.alloc(readLen);
      const fd = fs.openSync(file, 'r');
      fs.readSync(fd, buf, 0, readLen, stat.size - readLen);
      fs.closeSync(fd);
      const lines = buf.toString('utf8').split('\n');
      for (const line of lines) {
        if (!line.includes('"step_index"')) continue;
        try {
          const r = JSON.parse(line);
          if (typeof r.step_index === 'number') {
            stepsByIndex.set(r.step_index, r);
            if (r.step_index > maxTranscriptStep) maxTranscriptStep = r.step_index;
            if (r.step_index > minActiveStep && line.includes('manage_task') && line.includes('kill')) {
              taskKilled = true;
            }
            if (r.step_index === minActiveStep && r.type === 'GENERIC' && r.status === 'DONE') {
              minActiveStepDone = true;
            }
            if (r.type === 'SYSTEM_MESSAGE' && typeof r.content === 'string') {
              const m = r.content.match(/Task id "[^"]*\/task-(\d+)" (finished with result:|was canceled(?: with result:)?)\s*([\s\S]*?)(?:\n\nLog: file:\/\/|\n<\/SYSTEM_MESSAGE>|$)/);
              if (m) {
                const taskStep = Number(m[1]);
                const canceled = m[2].startsWith('was canceled');
                completedBgTasks.set(taskStep, {
                  state: canceled ? 'CANCELED' : 'DONE',
                  output: (m[3] ?? '').trim(),
                });
              }
            }
          }
        } catch {}
      }
    } catch {}

    const findToolCallForStep = (stepIdx) => {
      for (let pIdx = stepIdx - 1; pIdx >= Math.max(0, stepIdx - 10); pIdx--) {
        const p = stepsByIndex.get(pIdx);
        if (!p) break;
        if (p.type === 'PLANNER_RESPONSE' && Array.isArray(p.tool_calls) && p.tool_calls.length > 0) {
          return p.tool_calls[stepIdx - pIdx - 1] ?? p.tool_calls[0];
        }
        if (p.type !== 'GENERIC') break;
      }
      return null;
    };

    // If a background task (task-N) has already finished and posted its SYSTEM_MESSAGE wakeup to
    // transcript.jsonl, complete its tool step immediately without killing any processes.
    for (const [taskStep, info] of completedBgTasks.entries()) {
      if (this.emittedTools.has(taskStep) && !this.syncedTranscriptSteps.has(taskStep)) {
        const tc = findToolCallForStep(taskStep);
        const toolName = tc?.name || 'run_command';
        const params = tc ? parseAgyToolArgs(tc.args) : {};
        this.syncedTranscriptSteps.add(taskStep);
        this.onAgyMessage({
          event: 'step_update',
          step_update: {
            step_index: taskStep,
            step_type: 'tool',
            state: info.state,
            tool_name: toolName,
            tool_info: {
              name: toolName,
              parameters: params,
              output: info.output,
              ...(info.state === 'CANCELED' ? { error: { message: info.output || 'Task canceled' } } : {}),
            },
          },
        }, true);
      }
    }

    // While a legitimate background task (minActiveStep) is still RUNNING, AGY's sequential stdout
    // emitter buffers subsequent completed steps (like view_file on a QR image, an assistant status
    // message, or wakeup steps) until minActiveStep finishes. Sync those completed steps from
    // transcript.jsonl immediately so the user sees them in real time without killing the task.
    if (!taskKilled && maxTranscriptStep > minActiveStep) {
      const sorted = [...stepsByIndex.entries()].sort((a, b) => a[0] - b[0]);
      for (const [stepIdx, r] of sorted) {
        if (stepIdx <= minActiveStep || this.syncedTranscriptSteps.has(stepIdx)) continue;
        if (r.type === 'PLANNER_RESPONSE' && r.status === 'DONE') {
          const hasText = typeof r.content === 'string' && r.content.trim().length > 0;
          const hasPureThinking = (!Array.isArray(r.tool_calls) || r.tool_calls.length === 0) &&
            typeof r.thinking === 'string' && r.thinking.trim().length > 0;
          if ((hasText || hasPureThinking) && !this.stepText.has(stepIdx)) {
            this.syncedTranscriptSteps.add(stepIdx);
            if (hasText) this.stepText.set(stepIdx, r.content);
            this.onAgyMessage({
              event: 'step_update',
              step_update: {
                step_index: stepIdx,
                step_type: 'agent_response',
                state: 'DONE',
              },
            }, true);
          }
        } else if (r.type === 'GENERIC' && (r.status === 'DONE' || r.status === 'ERROR' || r.status === 'CANCELED')) {
          const tc = findToolCallForStep(stepIdx);
          if (tc) {
            const toolName = tc.name || 'tool';
            const params = parseAgyToolArgs(tc.args);
            this.syncedTranscriptSteps.add(stepIdx);
            this.onAgyMessage({
              event: 'step_update',
              step_update: {
                step_index: stepIdx,
                step_type: 'tool',
                state: r.status,
                tool_name: toolName,
                tool_info: {
                  name: toolName,
                  parameters: params,
                  output: r.content ?? '',
                  ...(r.status === 'ERROR' ? { error: { message: r.content || 'Tool error' } } : {}),
                },
              },
            }, true);
          }
        }
      }
    }

    const forcedGraceMs = process.env.CCM_STUCK_TOOL_GRACE_MS ? Number(process.env.CCM_STUCK_TOOL_GRACE_MS) : null;
    const isStuck =
      this.emittedTools.size > 0 &&
      maxTranscriptStep > minActiveStep &&
      (forcedGraceMs !== null || taskKilled || minActiveStepDone);

    if (isStuck) {
      const now = Date.now();
      if (!this.stuckToolDetectedAt) {
        this.stuckToolDetectedAt = now;
        return;
      }
      const defaultGraceMs = taskKilled ? 2_000 : (minActiveStepDone ? 3_000 : 10_000);
      const graceMs = forcedGraceMs ?? defaultGraceMs;
      if (now - this.stuckToolDetectedAt >= graceMs) {
        const descendants = findDescendantPids(claudePid);
        if (descendants.length > 0) {
          this.emitLocal({
            type: 'bridge',
            subtype: 'note',
            message: `Unblocking AGY stream: terminating stuck background tool process(es) (PID ${descendants.join(', ')})`,
          });
          for (const pid of [...descendants].reverse()) {
            try { process.kill(pid, 'SIGTERM'); } catch {}
          }
          setTimeout(() => {
            for (const pid of [...descendants].reverse()) {
              if (alive(pid)) {
                try { process.kill(pid, 'SIGKILL'); } catch {}
              }
            }
          }, 500).unref();
        }
        this.stuckToolDetectedAt = null;
      }
    } else {
      this.stuckToolDetectedAt = null;
    }
  }

  /** Normalizes agy's stream-json events ({event: 'init' | 'step_update' | 'result'}) into bridge events. */
  onAgyMessage(msg, fromTranscriptSync = false) {
    if (msg.event === 'init') {
      this.lastErrorResultAt = 0;
      if (msg.conversation_id && this.cliSessionId !== msg.conversation_id) {
        this.cliSessionId = msg.conversation_id;
        this.persistMeta();
      }
      const init = msg.init ?? {};
      this.currentModel = init.model || this.model || 'agy';
      this.onCliMessage({
        type: 'system',
        subtype: 'init',
        model: this.currentModel,
        cwd: init.cwd || this.cwd,
        permissionMode: this.mode,
        session_id: this.cliSessionId ?? this.id,
      });
      return;
    }

    if (msg.event === 'step_update') {
      const su = msg.step_update;
      if (!su) return;
      if (!this.turnStartedAt) this.turnStartedAt = Date.now();
      if (su.conversation_id && !this.cliSessionId) {
        this.cliSessionId = su.conversation_id;
        this.persistMeta();
      }
      const idx = su.step_index ?? 0;
      if (!fromTranscriptSync && this.syncedTranscriptSteps.has(idx)) return;
      if (!fromTranscriptSync && (su.step_type === 'tool' || (su.step_type === 'agent_response' && (su.text_delta || su.state === 'DONE')))) {
        this.lastErrorResultAt = 0;
        if (this.wakeupRecoveryActive) {
          this.wakeupRecoveryActive = false;
          this.wakeupRetryCount = 0;
        }
      }

      if (su.step_type === 'agent_response') {
        if (typeof su.text_delta === 'string' && su.text_delta.length > 0) {
          const prev = this.stepText.get(idx) ?? '';
          const next = prev + su.text_delta;
          this.stepText.set(idx, next);
          sendToSubscribers(this.id, {
            ev: 'cli',
            sid: this.id,
            msg: { type: 'stream_event', step_index: idx, text_delta: su.text_delta },
          });
          if (this.status !== 'needs_approval') {
            this.setStatus('working', next.trim().slice(0, 120) || 'Thinking');
          }
        }
        if (su.state === 'DONE' || su.state === 'ERROR' || su.state === 'CANCELED') {
          const text = this.stepText.get(idx) ?? '';
          this.stepText.delete(idx);
          this.endedWithAgentResponse = Boolean(su.state === 'DONE' && text.trim());
          const thinking = this.readStepThinking(idx);
          const content = [];
          if (thinking) content.push({ type: 'thinking', thinking });
          if (text) content.push({ type: 'text', text });
          const usage = su.usage ? {
            input_tokens: su.usage.input_tokens ?? 0,
            output_tokens: su.usage.output_tokens ?? 0,
            cache_read_input_tokens: su.usage.cache_read_tokens ?? 0,
            cache_creation_input_tokens: 0,
            thinking_tokens: su.usage.thinking_tokens ?? 0,
          } : undefined;
          if (content.length > 0 || usage) {
            if (text) {
              this.turnHadText = true;
              this.turnProducedSideEffects = true;
            }
            if (usage) this.turnHadStepUsage = true;
            this.onCliMessage({
              type: 'assistant',
              uuid: `step-${idx}`,
              timestamp: new Date().toISOString(),
              cwd: this.cwd,
              message: {
                id: `${this.cliSessionId ?? this.id}-step-${idx}`,
                model: this.currentModel ?? this.model ?? 'agy',
                role: 'assistant',
                content,
                ...(usage ? { usage } : {}),
              },
            });
            if (usage) refreshAgyLimits(false);
          }
        }
        return;
      }

      if (su.step_type === 'tool') {
        this.endedWithAgentResponse = false;
        const toolName = su.tool_info?.name || su.tool_name || (su.subagent_info ? 'invoke_subagent' : 'tool');
        const toolId = `tool-${idx}`;
        let input = su.tool_info?.parameters ?? {};
        if (su.subagent_info?.subagents?.length && !Object.keys(input).length) {
          input = {
            Subagents: su.subagent_info.subagents,
            description: su.subagent_info.subagents.map((s) => s.role || s.type_name).join(', '),
          };
        }
        if (!this.emittedTools.has(idx)) {
          this.emittedTools.add(idx);
          this.emittedToolNames.set(idx, toolName);
          this.turnProducedSideEffects = true;
          const priorThinking = idx > 0 ? this.readStepThinking(idx - 1) : null;
          const content = [];
          if (priorThinking) content.push({ type: 'thinking', thinking: priorThinking });
          content.push({ type: 'tool_use', id: toolId, name: toolName, input });
          this.onCliMessage({
            type: 'assistant',
            uuid: `step-${idx}-call`,
            timestamp: new Date().toISOString(),
            cwd: this.cwd,
            message: {
              id: `${this.cliSessionId ?? this.id}-step-${idx}-call`,
              model: this.currentModel ?? this.model ?? 'agy',
              role: 'assistant',
              content,
            },
          });
        }
        if (su.state === 'DONE' || su.state === 'ERROR' || su.state === 'CANCELED') {
          this.emittedTools.delete(idx);
          this.emittedToolNames.delete(idx);
          const isErr = su.state === 'ERROR' || !!su.tool_info?.error;
          const outText = isErr
            ? (su.tool_info?.error?.message || su.tool_info?.output || 'Tool error')
            : (su.tool_info?.output ?? '');
          // If read_file or view_file read an image on disk, attach the image block so slimEvent saves it for the app.
          const resultContent = extractViewedImage(toolName, input, isErr, outText);
          const usage = su.usage ? {
            input_tokens: su.usage.input_tokens ?? 0,
            output_tokens: su.usage.output_tokens ?? 0,
            cache_read_input_tokens: su.usage.cache_read_tokens ?? 0,
            cache_creation_input_tokens: 0,
            thinking_tokens: su.usage.thinking_tokens ?? 0,
          } : undefined;
          if (usage) {
            this.turnHadStepUsage = true;
            this.record({
              type: 'assistant',
              uuid: `step-${idx}-usage`,
              timestamp: new Date().toISOString(),
              cwd: this.cwd,
              message: {
                id: `${this.cliSessionId ?? this.id}-step-${idx}-usage`,
                model: this.currentModel ?? this.model ?? 'agy',
                role: 'assistant',
                content: [],
                usage,
              },
            });
            refreshAgyLimits(false);
          }
          this.onCliMessage({
            type: 'user',
            uuid: `step-${idx}-result`,
            message: {
              role: 'user',
              content: [{
                type: 'tool_result',
                tool_use_id: toolId,
                content: resultContent,
                is_error: isErr,
              }],
            },
          });
          if (SWARM_TOOLS.has(toolName)) this.syncSwarmState(true);
        }
        return;
      }

      if (su.step_type === 'system_message' && su.state === 'DONE' && su.text_delta) {
        this.emitLocal({ type: 'bridge', subtype: 'note', message: su.text_delta });
      }
      return;
    }

    if (msg.event === 'result') {
      const res = msg.result ?? {};
      if (res.conversation_id && !this.cliSessionId) {
        this.cliSessionId = res.conversation_id;
        this.persistMeta();
      }
      // When tearing down an AGY process (idle timeout, restart, stop, or interrupt),
      // agy.bin flushes a final shutdown `result` echoing the prior turn's response and
      // cumulative session usage. Drop it so it never duplicates the reply or tokens.
      if (this.idleExit || this.status === 'stopped' || this.interrupted) {
        this.stepText.clear();
        this.turnHadText = false;
        this.endedWithAgentResponse = false;
        this.turnHadStepUsage = false;
        this.turnStartedAt = 0;
        return;
      }
      for (const [idx, text] of this.stepText.entries()) {
        if (text) {
          this.turnHadText = true;
          if (text.trim()) this.endedWithAgentResponse = true;
          this.onCliMessage({
            type: 'assistant',
            uuid: `step-${idx}`,
            timestamp: new Date().toISOString(),
            cwd: this.cwd,
            message: {
              id: `${this.cliSessionId ?? this.id}-step-${idx}`,
              model: this.currentModel ?? this.model ?? 'agy',
              role: 'assistant',
              content: [{ type: 'text', text }],
            },
          });
        }
      }
      this.stepText.clear();

      let isError = res.status ? res.status !== 'SUCCESS' : !!res.error;
      const rawErrorText = String(res.error || (res.status === 'ERROR' ? res.response : '') || '');
      if (isError && /stream input cancelled/i.test(rawErrorText) && (this.idleExit || this.status === 'idle' || this.status === 'stopped' || this.interrupted)) {
        this.turnHadText = false;
        this.endedWithAgentResponse = false;
        this.turnHadStepUsage = false;
        this.turnStartedAt = 0;
        return;
      }
      const resText = typeof res.response === 'string' ? res.response.trim() : '';
      const noTurnActivity = !this.turnHadText && !this.endedWithAgentResponse && this.stepText.size === 0 && this.emittedTools.size === 0 && this.turnStartedAt === 0;
      if (!isError && this.status === 'idle' && noTurnActivity && (!resText || resText === this.lastResultResponse || resText === this.lastAssistantText)) {
        this.turnHadText = false;
        this.endedWithAgentResponse = false;
        this.turnHadStepUsage = false;
        this.turnStartedAt = 0;
        return;
      }
      // When AGY's autonomous background-task wakeup fails, AGY emits an ERROR result for the failed
      // wakeup sub-turn followed milliseconds later by a bogus outer SUCCESS result echoing stale text
      // from before the background task. Suppress any trailing SUCCESS result while recovery is pending
      // or immediately after an ERROR result.
      if (!isError && (this.wakeupRetryTimer || (this.lastErrorResultAt > 0 && Date.now() - this.lastErrorResultAt < 10_000))) {
        return;
      }
      const isRateLimit = isError && /rate.?limit|quota|429|resource_exhausted/i.test(rawErrorText) &&
        !/prepayment credits are depleted|AI Studio/i.test(rawErrorText);
      const isStreamInterrupted = isError && /stream.*interrupted|interrupted.*stream/i.test(rawErrorText);
      const hasDistinctResponse = typeof res.response === 'string' &&
        res.response.trim().length > 0 &&
        res.response.trim() !== rawErrorText.trim();
      const unhandledWakeup = !this.interrupted && this.status !== 'stopped' ? this.findUnhandledTaskWakeup() : null;
      const finalResponseDelivered = !unhandledWakeup &&
        (this.endedWithAgentResponse || (!this.turnProducedSideEffects && hasDistinctResponse)) &&
        this.emittedTools.size === 0;

      // If the turn delivered its final assistant response (with no running or failed post-tool turn),
      // transient mid-turn retry errors (e.g. "API error (attempt 1): ..."), stale quota messages,
      // or post-response stream interruptions must not mark the completed turn as failed.
      if (finalResponseDelivered && isError) {
        isError = false;
      }

      if (isError && isRateLimit) {
        const durMatch = /resets?\s+in\s+(?:(\d+)h)?\s*(?:(\d+)m)?\s*(?:(\d+(?:\.\d+)?)s)?/i.exec(rawErrorText);
        if (durMatch && (durMatch[1] || durMatch[2] || durMatch[3])) {
          const ms = (Number(durMatch[1] || 0) * 3600 + Number(durMatch[2] || 0) * 60 + Number(durMatch[3] || 0)) * 1000;
          if (ms > 0) this.rejectedResetAt = Date.now() + Math.round(ms);
        }
      }

      const errText = isError ? rawErrorText : '';
      if (isError && this.tryHydrogenApiFallback(rawErrorText)) return;
      if (isError && this.tryRecoverAuthFailure(rawErrorText, false)) return;
      if (!isRateLimit && this.tryRecoverUnhandledWakeup(unhandledWakeup, rawErrorText, isError)) {
        if (isError) this.lastErrorResultAt = Date.now();
        this.turnHadText = false;
        this.endedWithAgentResponse = false;
        this.turnHadStepUsage = false;
        this.turnStartedAt = 0;
        return;
      }
      if (isError) this.lastErrorResultAt = Date.now();
      this.closeRunningTools(isError ? (errText || 'Stopped') : '', isError);
      if (isError) this.noteUnavailableCarbon(rawErrorText);
      const turnUsage = res.usage ? {
        input_tokens: res.usage.input_tokens ?? 0,
        output_tokens: res.usage.output_tokens ?? 0,
        cache_read_input_tokens: res.usage.cache_read_tokens ?? 0,
        cache_creation_input_tokens: 0,
        thinking_tokens: res.usage.thinking_tokens ?? 0,
      } : undefined;
      if (!this.turnHadText && !isError && typeof res.response === 'string' && res.response.trim() && !isStreamInterrupted) {
        this.onCliMessage({
          type: 'assistant',
          uuid: `turn-${Date.now()}`,
          timestamp: new Date().toISOString(),
          cwd: this.cwd,
          message: {
            id: `${this.cliSessionId ?? this.id}-turn-${Date.now()}`,
            model: this.currentModel ?? this.model ?? 'agy',
            role: 'assistant',
            content: [{ type: 'text', text: res.response }],
            ...(!this.turnHadStepUsage && turnUsage ? { usage: turnUsage } : {}),
          },
        });
      }
      this.turnHadText = false;
      this.endedWithAgentResponse = false;
      this.turnHadStepUsage = false;

      const cliDurationMs = Math.round((res.duration_seconds ?? 0) * 1000);
      const wallDurationMs = this.turnStartedAt > 0 ? Math.max(0, Date.now() - this.turnStartedAt) : 0;
      const durationMs = wallDurationMs > 0 && cliDurationMs > wallDurationMs + 5_000 ? wallDurationMs : cliDurationMs;
      this.turnStartedAt = 0;

      if (Array.isArray(res.denied_actions) && res.denied_actions.length) {
        const names = res.denied_actions.map((d) => d.display_name || d.action).join(', ');
        this.emitLocal({
          type: 'bridge',
          subtype: 'note',
          message: `Denied in ${this.mode} mode: ${names}. Switch mode to YOLO to allow all tool actions automatically.`,
        });
      }
      if (isError && (this.idleExit || this.status === 'idle' || /stream input cancelled/i.test(errText))) {
        return;
      }
      if (isError && isRateLimit) {
        this.limitHit = true;
      }
      this.onCliMessage({
        type: 'result',
        subtype: isError ? 'error' : 'success',
        is_error: isError,
        result: isError ? (errText || 'Error') : (res.response ?? ''),
        duration_ms: durationMs,
        num_turns: res.num_turns ?? 1,
        total_cost_usd: 0,
        ...(turnUsage ? { usage: turnUsage } : {}),
      });
      if (!isError) {
        this.authRetryCount = 0;
        if (this.activeBilling !== 'api' && !isGeminiApiActive()) {
          clearOAuthRenewalError(true);
        }
      }
      this.syncSwarmState();
      refreshAgyLimits(true);
    }
  }

  onCliMessage(msg) {
    if (typeof msg.event === 'string' && !msg.type) {
      this.onAgyMessage(msg);
      return;
    }
    // The initialize reply lists every command and skill: large and not useful to the app.
    if (msg.type === 'control_response') return;
    // Partial deltas are forwarded live but not stored; the final message replaces them.
    if (msg.type === 'stream_event') { sendToSubscribers(this.id, { ev: 'cli', sid: this.id, msg }); return; }
    if (msg.type === 'rate_limit_event') {
      onRateLimit(msg.rate_limit_info);
      if (msg.rate_limit_info?.status === 'rejected') this.rejectedResetAt = limitResetAt(msg.rate_limit_info);
      return;
    }
    if (msg.type === 'system' && msg.subtype === 'thinking_tokens') return;
    if (msg.type === 'system' && msg.subtype === 'background_tasks_changed' && Array.isArray(msg.tasks)) {
      this.background = msg.tasks.map((t) => ({ id: t.task_id, description: t.description || 'Background task' }));
      if (this.status === 'idle') this.lastActivity = this.background.length ? `In the background: ${this.background[0].description}` : 'Waiting for you';
      this.setStatus(this.status);
    }
    if (msg.type === 'system' && msg.subtype === 'init') {
      msg = { type: 'system', subtype: 'init', model: msg.model, cwd: msg.cwd, permissionMode: msg.permissionMode, session_id: msg.session_id };
    }
    if (msg.type === 'result' && this.limitHit && this.tryHybridSpillover()) {
      this.limitHit = false;
      this.rejectedResetAt = null;
      return;
    }

    msg = slimEvent(msg, this.id);
    const seq = this.record(msg);
    sendToSubscribers(this.id, { ev: 'cli', sid: this.id, ...(seq != null ? { seq } : {}), msg });

    if (msg.type === 'control_request' && msg.request?.subtype === 'can_use_tool') {
      this.pending.set(msg.request_id, msg);
      this.setStatus('needs_approval', `${msg.request.display_name ?? msg.request.tool_name}: ${describeInput(msg.request.input)}`);
      broadcast({ ev: 'approval', sid: this.id, title: this.title, request: msg });
    } else if (msg.type === 'control_cancel_request') {
      this.pending.delete(msg.request_id);
      if (this.pending.size === 0 && this.status === 'needs_approval') this.setStatus('working');
    } else if (msg.type === 'assistant') {
      if (msg.error === 'rate_limit') {
        const activeModel = this.effectiveModel ?? this.currentModel ?? this.model ?? 'agy';
        const hasKnownLimits = Array.isArray(limits?.windows) && limits.windows.length > 0;
        if (!hasKnownLimits || isModelQuotaExhausted(activeModel, limits)) {
          this.limitHit = true;
        }
      }
      const content = Array.isArray(msg.message?.content) ? msg.message.content : [];
      const toolBlocks = content.filter((c) => c?.type === 'tool_use');
      let stepsUpdated = false;
      for (const tb of toolBlocks) {
        const parsed = normalizeSteps(tb.name, tb.input);
        if (parsed !== null) {
          this.steps = parsed;
          stepsUpdated = true;
        }
      }
      const tool = toolBlocks.find((c) => c.name !== 'update_steps' && c.name !== 'TodoWrite') ?? toolBlocks[0];
      const text = content.find((c) => c?.type === 'text');
      if (text?.text?.trim()) this.lastAssistantText = text.text.trim();
      if (tool || text) this.turnProducedSideEffects = true;
      if (this.status !== 'needs_approval' && (tool || text)) {
        const activity = tool
          ? ((tool.name === 'update_steps' || tool.name === 'TodoWrite')
            ? (formatStepsActivity(this.steps) || 'Updating steps')
            : `${tool.name}: ${describeInput(tool.input)}`)
          : text.text.slice(0, 120);
        this.setStatus('working', activity);
      } else if (stepsUpdated) {
        this.persistMeta();
        broadcast({ ev: 'session', session: this.summary() });
      }
    } else if (msg.type === 'result') {
      this.addCost(msg.total_cost_usd);
      const limited = this.limitHit;
      this.limitHit = false;
      if (limited) { this.onLimited(); this.rejectedResetAt = null; return; }
      this.clearResume();
      this.rejectedResetAt = null;
      this.limitRetryMs = 0;
      if (!msg.is_error) {
        this.lastTurnPrompt = null;
        this.lastTurnLegacyContent = null;
        if (typeof msg.result === 'string' && msg.result.trim()) {
          this.lastResultResponse = msg.result.trim();
        }
      }
      this.turnProducedSideEffects = false;
      const waiting = this.background.length ? `In the background: ${this.background[0].description}` : 'Waiting for you';
      this.setStatus(msg.is_error ? 'error' : 'idle', msg.is_error ? (msg.result ?? 'Error') : waiting);
      if (this.restartAfterTurn && this.link) {
        this.restartAfterTurn = false;
        this.idleExit = true;
        this.link.kill();
      }
    }
  }

  // Events the bridge itself adds to a transcript (errors, user prompts).
  emitLocal(msg) {
    msg = slimEvent(msg, this.id);
    const seq = this.record(msg);
    sendToSubscribers(this.id, { ev: 'cli', sid: this.id, ...(seq != null ? { seq } : {}), msg });
  }

  /** Responds to `/models` (or bare `/model`) using the live discovered model catalog, falling back to CLI print mode if empty. */
  async handleModelsSlashCommand() {
    const catalog = await refreshAgyModels(true);
    if (!catalog?.models?.length) {
      this.runSlashCommand('/models');
      return;
    }
    const lines = catalog.models.map((m) => {
      const effStr = m.efforts?.length ? ` [${m.efforts.map((e) => e.id).join(', ')}]` : ' [fixed]';
      return `- ${m.id} — ${m.label}${effStr}`;
    });
    const reply = `Available models:\n${lines.join('\n')}`;
    this.onCliMessage({
      type: 'assistant',
      uuid: `slash-${Date.now()}`,
      timestamp: new Date().toISOString(),
      cwd: this.cwd,
      message: {
        id: `${this.id}-slash-${Date.now()}`,
        model: this.currentModel ?? this.model ?? 'agy',
        role: 'assistant',
        content: [{ type: 'text', text: reply }],
      },
    });
    this.onCliMessage({
      type: 'result',
      subtype: 'success',
      is_error: false,
      result: reply,
      duration_ms: 0,
      num_turns: 1,
      total_cost_usd: 0,
    });
  }

  /** Executes built-in agy CLI slash commands (/usage, /quota, /models, /skills, etc.) that run as one-shot print commands. */
  runSlashCommand(cmd) {
    const args = ['-p', cmd, '--output-format', 'json'];
    if (this.cliSessionId) args.push('--conversation', this.cliSessionId);
    const isUsageCmd = /^\/(usage|quota|credits)(\s|$)/i.test(cmd.trim());
    const isModelsCmd = /^\/models(\s|$)/i.test(cmd.trim());
    const useApi = !isUsageCmd && isGeminiApiActive();
    const geminiApiKey = useApi ? getGeminiApiKey() : null;
    const noProxy = [process.env.NO_PROXY, '127.0.0.1', 'localhost'].filter(Boolean).join(',');
    const env = {
      ...process.env,
      AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
      ...(process.env.CCM_AGY_DIR ? { ANTIGRAVITY_APP_DATA_DIR: agyDataDir } : {}),
      ...(useApi && carbonGatewayUrl ? { AGY_LLM_GATEWAY_URL: carbonGatewayUrl, GOOGLE_GEMINI_BASE_URL: carbonGatewayUrl, NO_PROXY: noProxy, no_proxy: noProxy } : {}),
    };
    if (!(useApi && carbonGatewayUrl)) {
      delete env.AGY_LLM_GATEWAY_URL;
      delete env.GOOGLE_GEMINI_BASE_URL;
    }
    if (geminiApiKey) env.GEMINI_API_KEY = geminiApiKey;
    else delete env.GEMINI_API_KEY;
    applyProxyEnv(env, { requireLoopbackBypass: Boolean(useApi && carbonGatewayUrl) });
    const slashProc = execFile(claudeBin, args, {
      cwd: this.cwd,
      timeout: 30_000,
      env,
    }, (err, stdout, stderr) => {
      let reply = '';
      let isError = false;
      try {
        const parsed = JSON.parse(stdout);
        const isCmdError = parsed.status ? parsed.status !== 'SUCCESS' : (parsed.status === 'ERROR' || !!parsed.error);
        if (isCmdError) {
          isError = true;
          reply = parsed.error || parsed.response || 'Command error';
        } else {
          reply = parsed.response || (parsed.command ? JSON.stringify(parsed.command.data, null, 2) : stdout.trim());
        }
        if (parsed.command?.name === 'usage' || parsed.command?.name === 'quota') {
          parseAgyLimitsOutput(parsed);
        }
      } catch {
        isError = !!err;
        reply = (stdout || stderr || err?.message || 'Command failed').trim();
      }
      if (!isError && isModelsCmd && reply && carbonGatewayUrl) {
        const extra = [];
        if (getGeminiApiKey() && !/gemini-4-hydrogen/i.test(reply)) extra.push('gemini-4-hydrogen (Gemini API)');
        if (getGeminiApiKey() && !/gemini-4-neon/i.test(reply)) extra.push('gemini-4-neon (Gemini API)');
        if (getGeminiApiKey() && !/gemini-(?:4-)?helium/i.test(reply)) extra.push('gemini-helium (Gemini API)');
        if ((adcConfigured() || getGeminiApiKey()) && !/gemini-4-carbon/i.test(reply)) extra.push('gemini-4-carbon');
        if (extra.length) reply = `${reply}\nBridge gateway models: ${extra.join(', ')}`;
      }
      if (!isError && /^\/help(\s|$)/i.test(cmd.trim())) {
        reply = `${reply}${EXTRA_HELP_FOOTER}`;
      }
      if (reply) {
        this.onCliMessage({
          type: 'assistant',
          uuid: `slash-${Date.now()}`,
          timestamp: new Date().toISOString(),
          cwd: this.cwd,
          message: {
            id: `${this.id}-slash-${Date.now()}`,
            model: this.currentModel ?? this.model ?? 'agy',
            role: 'assistant',
            content: [{ type: 'text', text: reply }],
          },
        });
      }
      this.onCliMessage({
        type: 'result',
        subtype: isError ? 'error' : 'success',
        is_error: isError,
        result: reply,
        duration_ms: 0,
        num_turns: 1,
        total_cost_usd: 0,
      });
    });
    try { slashProc.stdin?.end(); } catch {}
  }

  /**
   * Executes CLI-subcommand-backed slash commands such as `/mcp ...` -> `agy mcp ...` and
   * `/plugin ...` -> `agy plugin ...` (which are interactive-only in `agy -p` print mode).
   */
  runCliSubcommandSlash(parsed) {
    const env = {
      ...process.env,
      AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
      ...(process.env.CCM_AGY_DIR ? { ANTIGRAVITY_APP_DATA_DIR: agyDataDir } : {}),
    };
    applyProxyEnv(env);
    const proc = execFile(claudeBin, parsed.args, {
      cwd: this.cwd,
      timeout: 30_000,
      env,
    }, (err, stdout, stderr) => {
      const isError = Boolean(err);
      const reply = formatCliSubcommandReply(parsed, stdout, stderr, isError);
      if (!isError && parsed.mutating) {
        this.restartProcessForNextTurn();
      }
      if (reply) {
        this.onCliMessage({
          type: 'assistant',
          uuid: `slash-${Date.now()}`,
          timestamp: new Date().toISOString(),
          cwd: this.cwd,
          message: {
            id: `${this.id}-slash-${Date.now()}`,
            model: this.currentModel ?? this.model ?? 'agy',
            role: 'assistant',
            content: [{ type: 'text', text: reply }],
          },
        });
      }
      this.onCliMessage({
        type: 'result',
        subtype: isError ? 'error' : 'success',
        is_error: isError,
        result: reply,
        duration_ms: 0,
        num_turns: 1,
        total_cost_usd: 0,
      });
    });
    try { proc.stdin?.end(); } catch {}
  }

  setSwarmMode(on) {
    this.swarmMode = !!on;
    this.emitLocal({
      type: 'bridge',
      subtype: 'note',
      message: this.swarmMode
        ? 'Swarm mode enabled for the next message.'
        : 'Swarm mode turned off.',
    });
    this.setStatus(this.status);
  }

  setSkill(skill) {
    const next = typeof skill === 'string' && skill.trim() ? skill.trim() : null;
    this.skill = next;
    this.emitLocal({
      type: 'bridge',
      subtype: 'note',
      message: next ? `Skill pinned: ${next}` : 'Skill: Auto (cleared)',
    });
    this.setStatus(this.status);
  }

  /**
   * Collects unanswered local user prompts since the last completed turn or assistant output
   * (excluding local-only slash toggles), skipping prompts already recorded unanswered in AGY's transcript.
   */
  collectPriorUnansweredPrompts() {
    if (process.env.CCM_LEGACY_PROTO === '1') return [];
    const collected = [];
    for (let i = this.events.length - 1; i >= 0; i--) {
      const e = this.events[i];
      if (e.type === 'result' && !e.is_error) break;
      if (e.type === 'assistant' && Array.isArray(e.message?.content) &&
          e.message.content.some((b) => (b?.type === 'text' && b.text?.trim()) || b?.type === 'tool_use')) {
        break;
      }
      if (e.type === 'user' && e.local && typeof e.message?.content === 'string') {
        const msg = e.message.content.trim();
        if (!msg) continue;
        if (/^\/(?:model|models|fast(?:mode)?|yolo|effort|swarm)(?:\s+(?:on|off|default|auto|low|medium|high|xhigh|max))?$/i.test(msg)) continue;
        if (/^\/skill(?:\s+\S+)?$/i.test(msg)) continue;
        if (/^\/(?:mcp|plugins?)(?:\s|$)/i.test(msg) || PRINT_MODE_SLASH_RE.test(msg)) continue;
        collected.unshift(msg);
      }
    }
    if (!collected.length || !this.cliSessionId) return collected;
    const file = findCliTranscript(this.cliSessionId);
    if (!file || !fs.existsSync(file)) return collected;
    try {
      const tail = readJsonl(file).slice(-40);
      const pendingInCli = new Set();
      for (let i = tail.length - 1; i >= 0; i--) {
        const r = tail[i];
        if (r?.type === 'PLANNER_RESPONSE') break;
        if (r?.type === 'USER_INPUT') {
          const stripped = stripUserRequestTags(r.content ?? '');
          if (stripped) pendingInCli.add(stripped);
        }
      }
      return collected.filter((p) => !pendingInCli.has(p));
    } catch {
      return collected;
    }
  }

  sendUser(text, attachments = [], options = {}) {
    this.clearResume();
    this.cancelWakeupRetry();
    this.authRecoveryActive = false;
    this.authRetryCount = 0;
    this.lastErrorResultAt = 0;
    const saved = this.saveAttachments(attachments);
    const trimmed = String(text ?? '').trim();
    const modelsCmd = !saved.length && trimmed.match(/^\/models(?:\s+.*)?$/i);
    if (modelsCmd) {
      this.emitLocal({ type: 'user', message: { role: 'user', content: text }, local: true });
      this.setStatus('working', trimmed);
      this.handleModelsSlashCommand();
      return;
    }
    const modelCmd = !saved.length && trimmed.match(/^\/model(?:\s+(.*))?$/i);
    if (modelCmd) {
      this.emitLocal({ type: 'user', message: { role: 'user', content: text }, local: true });
      const arg = (modelCmd[1] ?? '').trim();
      if (!arg) {
        this.setStatus('working', trimmed);
        this.handleModelsSlashCommand();
        return;
      }
      const resolved = resolveCatalogModelQuery(modelsCatalog, arg);
      this.setModel(resolved);
      return;
    }
    const fastCmd = !saved.length && trimmed.match(/^\/fast(?:mode)?(?:\s+(.*))?$/i);
    if (fastCmd) {
      this.emitLocal({ type: 'user', message: { role: 'user', content: text }, local: true });
      const arg = (fastCmd[1] ?? '').trim().toLowerCase();
      const enable = arg === 'on' ? true : (arg === 'off' ? false : (this.mode !== 'fast' && this.mode !== 'acceptEdits'));
      this.setMode(enable ? 'fast' : 'default');
      return;
    }
    const planCmd = !saved.length && trimmed.match(/^\/plan(?:\s+(.*))?$/i);
    if (planCmd) {
      const arg = (planCmd[1] ?? '').trim();
      this.setMode('plan');
      if (!arg) {
        this.emitLocal({ type: 'user', message: { role: 'user', content: text }, local: true });
        return;
      }
      text = arg;
    }
    const yoloCmd = !saved.length && trimmed.match(/^\/yolo(?:\s+(.*))?$/i);
    if (yoloCmd) {
      this.emitLocal({ type: 'user', message: { role: 'user', content: text }, local: true });
      const arg = (yoloCmd[1] ?? '').trim().toLowerCase();
      const enable = arg === 'on' ? true : (arg === 'off' ? false : this.mode !== 'bypassPermissions');
      this.setMode(enable ? 'bypassPermissions' : 'default');
      return;
    }
    const effortCmd = !saved.length && trimmed.match(/^\/effort(?:\s+(.*))?$/i);
    if (effortCmd) {
      const arg = (effortCmd[1] ?? '').trim().toLowerCase();
      if (arg && (arg === 'default' || arg === 'auto' || isSupportedEffortInCatalog(modelsCatalog, arg))) {
        this.emitLocal({ type: 'user', message: { role: 'user', content: text }, local: true });
        this.setEffort(arg === 'default' || arg === 'auto' ? null : normalizeEffortId(arg));
        return;
      }
    }
    let useSwarm = Boolean(options?.swarm || this.swarmMode);
    let activeSkill = typeof options?.skill === 'string' && options.skill.trim() ? options.skill.trim() : this.skill;
    const skillCmd = !saved.length && trimmed.match(/^\/skill(?:\s+([\s\S]*))?$/i);
    if (skillCmd) {
      const arg = (skillCmd[1] ?? '').trim();
      const lower = arg.toLowerCase();
      if (!arg) {
        this.emitLocal({ type: 'user', message: { role: 'user', content: text }, local: true });
        const available = listSkills(this.cwd);
        const listLines = available.slice(0, 20).map((sk) => `- ${sk.name} (${sk.scope})`).join('\n');
        this.emitLocal({
          type: 'bridge',
          subtype: 'note',
          message: `Current skill: ${this.skill || 'Auto'}${listLines ? `\nAvailable skills:\n${listLines}` : ''}`,
        });
        return;
      }
      if (['off', 'auto', 'clear', 'none', 'default'].includes(lower)) {
        this.emitLocal({ type: 'user', message: { role: 'user', content: text }, local: true });
        this.setSkill(null);
        return;
      }
      const m = arg.match(/^([^\s]+)(?:\s+([\s\S]+))?$/);
      const chosen = m[1].trim();
      const rest = (m[2] ?? '').trim();
      const matched = listSkills(this.cwd).find((sk) => sk.name.toLowerCase() === chosen.toLowerCase());
      const canonical = matched ? matched.name : chosen;
      if (!rest) {
        this.emitLocal({ type: 'user', message: { role: 'user', content: text }, local: true });
        this.setSkill(canonical);
        return;
      }
      this.skill = canonical;
      activeSkill = canonical;
      text = rest;
    }
    const swarmCmd = !saved.length && trimmed.match(/^\/swarm(?:\s+([\s\S]*))?$/i);
    if (swarmCmd) {
      const arg = (swarmCmd[1] ?? '').trim();
      const lower = arg.toLowerCase();
      if (!arg || lower === 'on' || lower === 'off') {
        this.emitLocal({ type: 'user', message: { role: 'user', content: text }, local: true });
        if (!arg) {
          const state = this.readSwarmFull();
          if (state?.summary?.members?.length) {
            const lines = state.summary.members.map((m) => `- ${m.name} (${m.role}): ${m.status}${m.activity ? ` — ${m.activity}` : ''}`);
            this.emitLocal({
              type: 'bridge',
              subtype: 'note',
              message: `Swarm${state.summary.title ? ` (${state.summary.title})` : ''}: ${state.summary.working} working, ${state.summary.waiting} waiting\n${lines.join('\n')}`,
            });
          } else {
            this.setSwarmMode(!this.swarmMode);
          }
        } else {
          this.setSwarmMode(lower === 'on');
        }
        return;
      }
      useSwarm = true;
      text = arg;
    }
    // CLI-subcommand-backed slash commands (/mcp, /plugin, /plugins) that are interactive-only in print mode.
    if (!saved.length && /^\/(mcp|plugins?)(\s|$)/i.test(trimmed)) {
      this.emitLocal({ type: 'user', message: { role: 'user', content: text }, local: true });
      let parsed = null;
      try {
        parsed = parseCliSubcommandSlash(trimmed);
      } catch (e) {
        const msg = String(e?.message || e || 'Invalid command syntax');
        this.onCliMessage({
          type: 'assistant',
          uuid: `slash-${Date.now()}`,
          timestamp: new Date().toISOString(),
          cwd: this.cwd,
          message: {
            id: `${this.id}-slash-${Date.now()}`,
            model: this.currentModel ?? this.model ?? 'agy',
            role: 'assistant',
            content: [{ type: 'text', text: msg }],
          },
        });
        this.onCliMessage({
          type: 'result',
          subtype: 'error',
          is_error: true,
          result: msg,
          duration_ms: 0,
          num_turns: 1,
          total_cost_usd: 0,
        });
        return;
      }
      if (parsed) {
        this.setStatus('working', trimmed);
        this.runCliSubcommandSlash(parsed);
        return;
      }
    }
    // Built-in CLI slash commands cannot be sent over stream-json stdin in agy; run them via one-shot print mode.
    if (!saved.length && PRINT_MODE_SLASH_RE.test(trimmed)) {
      this.emitLocal({ type: 'user', message: { role: 'user', content: text }, local: true });
      this.setStatus('working', trimmed);
      this.runSlashCommand(trimmed);
      return;
    }

    if (this.link && !this.idleExit) {
      const desired = this.resolveSessionRouting();
      const cur = this.resolveAgyModelEffort(this.effectiveModel, this.effort, this.activeBilling ?? 'sub');
      const next = this.resolveAgyModelEffort(desired.model, desired.effort, desired.billing);
      if ((this.activeBilling && desired.billing !== this.activeBilling) || cur.model !== next.model) {
        this.idleExit = true;
        this.link.kill();
      }
    }
    const priorUnansweredPrompts = (this.status === 'working' || this.acpPromptsSent.size > 0)
      ? []
      : this.collectPriorUnansweredPrompts();
    this.ensureProcess();
    let promptText = text;
    if (useSwarm && process.env.CCM_LEGACY_PROTO !== '1') {
      promptText = `${SWARM_DIRECTIVE}\n\n${promptText}`;
    }
    if (activeSkill) {
      const skillDirective = formatSkillDirective(activeSkill, this.cwd);
      if (skillDirective) promptText = `${skillDirective}\n\n${promptText}`;
    }
    if (priorUnansweredPrompts.length) {
      const earlier = priorUnansweredPrompts.map((p) => `- ${p}`).join('\n');
      const label = this.cliSessionId
        ? 'Earlier message(s) in this task whose turn failed before a reply'
        : 'Earlier messages in this task before the session started';
      promptText = `[${label}:\n${earlier}\n]\n\n${promptText}`;
    }
    let legacyContent = activeSkill ? promptText : text;
    if (saved.length) {
      const list = saved.map((a) => `- ${a.path} (${a.mime}, ${formatBytes(a.size)})`).join('\n');
      const basePrompt = promptText || 'See the attached files.';
      promptText = `${basePrompt}\n\nAttached files, saved on this machine (use read_file to read or view them):\n${list}`;
      legacyContent = [
        { type: 'text', text: promptText },
        ...saved.filter((a) => a.inline).map((a) => ({ type: 'image', source: { type: 'base64', media_type: a.mime, data: a.data } })),
      ];
    }
    // Consume the one-shot swarm toggle once dispatched (setStatus('working') below persists & broadcasts).
    if (this.swarmMode && process.env.CCM_LEGACY_PROTO !== '1') {
      this.swarmMode = false;
    }
    // The stored copy keeps file names, not file contents.
    this.emitLocal({
      type: 'user', message: { role: 'user', content: (swarmCmd || skillCmd) ? trimmed : text }, local: true,
      ...(saved.length ? { attachments: saved.map(({ name, mime, size, path: p }) => ({ name, mime, size, path: p })) } : {}),
    });
    if (this.status !== 'working') this.steps = [];
    this.turnHadText = false;
    this.endedWithAgentResponse = false;
    this.turnStartedAt = Date.now();
    this.turnHadStepUsage = false;
    this.turnProducedSideEffects = false;
    this.lastTurnPrompt = promptText;
    this.lastTurnLegacyContent = legacyContent;
    this.dispatchUserPrompt(promptText, saved, legacyContent);
    this.setStatus('working', (this.cancel.cancelling || this.idleExit) ? 'Finishing cancel…' : 'Thinking');
  }

  /** Writes attachments ({name, mime, data: base64}) to this session's folder. */
  saveAttachments(list) {
    if (!Array.isArray(list) || !list.length) return [];
    if (list.length > MAX_ATTACHMENTS) throw new Error(`At most ${MAX_ATTACHMENTS} attachments per message`);
    fs.mkdirSync(this.attachmentsDir, { recursive: true, mode: 0o700 });
    return list.map((a) => {
      const bytes = Buffer.from(String(a.data ?? ''), 'base64');
      if (!bytes.length) throw new Error(`Attachment ${a.name} is empty`);
      if (bytes.length > MAX_ATTACHMENT_BYTES) throw new Error(`Attachment ${a.name} is over ${formatBytes(MAX_ATTACHMENT_BYTES)}`);
      const name = uniqueName(this.attachmentsDir, path.basename(String(a.name || 'file')).replace(/[\x00-\x1f/\\]/g, '_').replace(/^\.+/, '') || 'file');
      const file = path.join(this.attachmentsDir, name);
      fs.writeFileSync(file, bytes, { mode: 0o600 });
      const mime = String(a.mime || 'application/octet-stream');
      const inline = INLINE_IMAGE_TYPES.includes(mime) && bytes.length <= MAX_INLINE_IMAGE_BYTES;
      return { name, mime, size: bytes.length, path: file, inline, data: inline ? bytes.toString('base64') : undefined };
    });
  }

  /**
   * Moves the task to another working folder. agy restarts there on the next message and resumes
   * the same conversation (--conversation <id>). Refused while agy is busy.
   */
  async moveTo(dir) {
    const target = path.resolve(String(dir ?? '').replace(/^~(?=$|\/)/, os.homedir()));
    if (isChrootHomePath(target)) await ensureChrootHomeAccess(target);
    if (!fs.existsSync(target) || !fs.statSync(target).isDirectory()) throw new Error(`Not a folder: ${target}`);
    if (target === this.cwd) return;
    if (['working', 'needs_approval'].includes(this.status) || this.background.length) {
      throw new Error('AGY is busy in this task. Wait for it to finish, or stop it, then change the folder.');
    }
    if (this.link) {
      this.link.kill();
      for (let i = 0; i < 100 && this.link; i++) await new Promise((r) => setTimeout(r, 100));
      if (this.link) throw new Error("AGY didn't stop; try again.");
    }
    const from = this.cwd;
    this.cwd = target;
    this.ports = [];
    this.emitLocal({ type: 'bridge', subtype: 'note', message: `Working folder: ${target} (was ${from})` });
    this.setStatus(this.status === 'stopped' || this.status === 'error' ? 'idle' : this.status);
  }

  /**
   * [answers] replies to AskUserQuestion / ask_question: {question text: chosen label(s) or the user's own words}.
   */
  answer(requestId, decision, always, message, answers) {
    const req = this.pending.get(requestId);
    if (!req) return false;
    this.pending.delete(requestId);
    const acpAction = this.acpPendingActions.get(requestId);
    if (acpAction) {
      this.acpPendingActions.delete(requestId);
      if (acpAction.kind === 'elicitation') {
        const result = buildElicitationResult(acpAction.parsed, decision, answers);
        this.acpWriteRaw({ jsonrpc: '2.0', id: acpAction.rpcId, result });
        this.emitLocal({
          type: 'bridge',
          subtype: 'permission_answer',
          request_id: requestId,
          decision: result.action === 'accept' ? 'allow' : 'deny',
          always: false,
        });
        if (this.pending.size === 0) this.setStatus('working', result.action === 'accept' ? 'Answered' : 'Skipped');
        return true;
      }
      if (acpAction.kind === 'permission') {
        const options = Array.isArray(acpAction.options) ? acpAction.options : [];
        const opt = decision === 'allow'
          ? (always
            ? (options.find((o) => o.kind === 'allow_always') ?? options.find((o) => o.kind === 'allow_once' || /allow/i.test(o.optionId || o.name || '')) ?? options[0])
            : (options.find((o) => o.kind === 'allow_once') ?? options.find((o) => o.kind === 'allow_always' || /allow/i.test(o.optionId || o.name || '')) ?? options[0]))
          : (always
            ? (options.find((o) => o.kind === 'reject_always') ?? options.find((o) => o.kind === 'reject_once' || /deny|reject/i.test(o.optionId || o.name || '')))
            : (options.find((o) => o.kind === 'reject_once') ?? options.find((o) => o.kind === 'reject_always' || /deny|reject/i.test(o.optionId || o.name || ''))));
        this.acpWriteRaw({
          jsonrpc: '2.0',
          id: acpAction.rpcId,
          result: opt ? { outcome: { outcome: 'selected', optionId: opt.optionId } } : { outcome: { outcome: 'cancelled' } },
        });
        this.emitLocal({ type: 'bridge', subtype: 'permission_answer', request_id: requestId, decision, always: !!always });
        if (this.pending.size === 0) this.setStatus('working', decision === 'allow' ? 'Approved' : 'Denied');
        return true;
      }
    }
    const ok = answers && typeof answers === 'object' && Object.values(answers).every((v) => typeof v === 'string');
    const input = ok ? { ...req.request.input, answers } : req.request.input;
    const response = decision === 'allow'
      ? { behavior: 'allow', updatedInput: input, ...(always && req.request.permission_suggestions ? { updatedPermissions: req.request.permission_suggestions.filter((s) => s.type === 'addRules') } : {}) }
      : { behavior: 'deny', message: message || 'The user denied this from the AGY Mobile app.' };
    this.writeCli({ type: 'control_response', response: { subtype: 'success', request_id: requestId, response } });
    this.emitLocal({ type: 'bridge', subtype: 'permission_answer', request_id: requestId, decision, always: !!always });
    if (this.pending.size === 0) this.setStatus('working', decision === 'allow' ? 'Approved' : 'Denied');
    return true;
  }

  restartProcessForNextTurn() {
    if (!this.link) return;
    if (this.status === 'working' || this.status === 'needs_approval' || this.background.length || this.hasActiveSwarmWorkers()) {
      this.restartAfterTurn = true;
    } else {
      this.idleExit = true;
      this.link.kill();
    }
  }

  setMode(mode) {
    this.mode = mode;
    if (process.env.CCM_LEGACY_PROTO === '1') {
      this.writeCli({ type: 'control_request', request_id: `mode-${randomUUID()}`, request: { subtype: 'set_permission_mode', mode } });
    } else if (this.acpMode && this.link && this.acpSessionId) {
      const acpMode = mapAppModeToAcpMode(mode);
      if (acpMode !== this.acpAppliedMode) {
        this.acpRequest('session/set_mode', { sessionId: this.acpSessionId, modeId: acpMode })
          .then(() => { this.acpAppliedMode = acpMode; })
          .catch(() => {});
      }
    } else {
      this.restartProcessForNextTurn();
    }
    const label = mode === 'fast' || mode === 'acceptEdits'
      ? 'Fast mode: AGY executes edits directly without an upfront plan'
      : (mode === 'plan' ? 'Planning mode: AGY analyzes and creates a plan before making changes'
        : (mode === 'bypassPermissions' ? 'YOLO mode on: tools run without asking' : `Agent mode: Ask first`));
    this.emitLocal({ type: 'bridge', subtype: 'note', message: label });
    this.setStatus(this.status);
  }

  setModel(model) {
    this.model = model || null;
    this.currentModel = this.model;
    this.effectiveModel = this.model;
    const targetSubModel = this.model ?? 'agy';
    const nextBucket = effectiveBucketForModel(targetSubModel, limits?.windows);
    if (this.bucketExhaustedUntil[nextBucket] && limits?.windows?.length &&
        !isModelQuotaExhausted(targetSubModel, limits)) {
      delete this.bucketExhaustedUntil[nextBucket];
    }
    this.subFallbackNotified = false;
    if (!this.isBucketExhausted(targetSubModel, limits)) {
      this.spilloverNotified = false;
    }
    if (!['working', 'needs_approval'].includes(this.status)) {
      const desired = this.resolveSessionRouting();
      if (this.activeBilling || desired.model !== this.model) {
        this.activeBilling = desired.billing;
        this.effectiveModel = desired.model ?? this.model;
      }
      if (desired.billing === 'sub' && desired.reason === 'subscription') {
        this.spilloverNotified = false;
      }
    }
    if (process.env.CCM_LEGACY_PROTO !== '1') {
      const desired = this.resolveSessionRouting();
      if (this.acpMode && this.link && this.acpSessionId && (!this.activeBilling || desired.billing === this.activeBilling)) {
        this.applyAcpSessionOptions(desired).catch(() => {});
      } else {
        this.restartProcessForNextTurn();
      }
    }
    this.emitLocal({ type: 'bridge', subtype: 'note', message: `Model: ${this.model ?? 'default'}` });
    this.setStatus(this.status);
  }

  setEffort(effort) {
    this.effort = effort;
    if (process.env.CCM_LEGACY_PROTO === '1' && this.link) {
      this.writeCli({ type: 'control_request', request_id: `effort-${randomUUID()}`, request: { subtype: 'apply_flag_settings', settings: { effortLevel: effort } } });
    } else if (this.acpMode && this.link && this.acpSessionId) {
      const desired = this.resolveSessionRouting();
      this.applyAcpSessionOptions(desired).catch(() => {});
    } else {
      this.restartProcessForNextTurn();
    }
    this.emitLocal({ type: 'bridge', subtype: 'note', message: `Reasoning effort: ${effort ?? 'model default'}` });
    this.setStatus(this.status);
  }

  /**
   * Ends the current turn: at once for the user, and for agy as soon as it lets go, by force if it
   * doesn't (see CancelController). [force], or asking again, skips the wait.
   */
  interrupt({ force = false } = {}) {
    this.cancelWakeupRetry();
    this.authRecoveryActive = false;
    if (process.env.CCM_LEGACY_PROTO === '1') {
      if (force && this.link) this.interruptProcess(true);
      else this.writeCli({ type: 'control_request', request_id: `int-${randomUUID()}`, request: { subtype: 'interrupt' } });
      return;
    }
    if (!this.acpMode) { this.interruptPrintMode(force); return; }
    if (this.cancel.cancelling) {
      this.acpPromptQueue.length = 0; // stop means the messages sent since, too
      this.cancel.request({ force });
      if (this.cancel.cancelling) this.setStatus(this.status, 'Stopping…');
      return;
    }
    const running = this.acpPromptsSent.size > 0 || this.acpTurnReattached;
    if (!running && !this.acpTurn && !['working', 'needs_approval'].includes(this.status)) {
      broadcast({ ev: 'session', session: this.summary() }); // the app is behind: show it the task isn't running
      return;
    }
    const activeTurn = running || Boolean(this.acpTurn);
    if (activeTurn && !this.idleExit) this.sendCancel();
    this.closeCancelledTurn();
    this.cancel.request({ force: force && activeTurn, awaitReply: running });
    // Nothing had reached agy (it was still starting, or waiting to retry): that's all there is to it.
    if (!activeTurn) this.settleCancel();
    if (this.cancel.cancelling) this.setStatus('working', 'Stopping…');
  }

  /** The cancel itself, then replies to what agy is asking, which it may be waiting on. */
  sendCancel() {
    if (this.acpSessionId) this.acpNotify('session/cancel', { sessionId: this.acpSessionId });
    for (const { kind, rpcId } of this.acpPendingActions.values()) {
      this.acpWriteRaw({ jsonrpc: '2.0', id: rpcId, result: CANCELLED_REPLY[kind] });
    }
    this.acpPendingActions.clear();
  }

  /** Finishes the turn in the transcript. The fence keeps anything after this out of it. */
  closeCancelledTurn() {
    this.acpPromptQueue.length = 0;
    this.limitHit = false;
    for (const requestId of [...this.pending.keys()]) {
      this.pending.delete(requestId);
      this.emitLocal({ type: 'control_cancel_request', request_id: requestId });
      broadcast({ ev: 'approval_done', sid: this.id, requestId });
    }
    this.flushAcpTurnText();
    this.closeAcpTools('Interrupted', true);
    this.emitLocal({
      type: 'result',
      subtype: 'cancelled',
      is_error: false,
      result: 'Interrupted',
      duration_ms: this.turnStartedAt ? Date.now() - this.turnStartedAt : 0,
      num_turns: 1,
      total_cost_usd: this.costUsd,
    });
    this.lastTurnPrompt = null;
    this.lastTurnLegacyContent = null;
    this.turnStartedAt = 0;
    this.turnProducedSideEffects = false;
  }

  /** agy hasn't reacted: it may have missed the cancel, or be waiting on a command it started. */
  nudgeCancel() {
    if (!this.link || this.link.closed) { this.settleCancel(); return; }
    this.sendCancel();
    signalToolsSince(this.link.info?.claudePid, this.turnClock, 'SIGTERM');
  }

  /** Replaces agy's process. The task is ready straight away: a message sent now waits for the new one. */
  forceStopTurn(reason) {
    if (this.link && !this.link.closed) {
      signalToolsSince(this.link.info?.claudePid, this.turnClock, 'SIGKILL');
      this.idleExit = true;
      this.restartAfterTurn = false;
      this.link.hardKill();
      this.emitLocal({
        type: 'bridge',
        subtype: 'note',
        message: reason === 'timeout' ? 'AGY did not stop in time, so its process was ended. The task continues with your next message.'
          : 'AGY\'s process was ended. The task continues with your next message.',
      });
    }
    this.settleCancel();
  }

  recordCancelledUsage(res) {
    const usage = normalizeAcpUsage(res?.usage);
    if (!usage) return;
    if (!this.acpTurn) this.beginAcpTurn();
    this.flushAcpTurnText(usage);
  }

  /** agy is done with the cancelled turn, or gone. */
  settleCancel() {
    if (!this.cancel.settle()) return;
    this.acpTurn = null;
    this.acpTurnReattached = false;
    this.acpPromptsSent.clear();
    if (this.archived || this.status === 'stopped') return;
    if (this.restartAfterTurn && this.link) {
      this.restartAfterTurn = false;
      this.idleExit = true;
      this.link.kill();
    }
    if (!this.sendQueuedPrompts() && !this.acpPromptQueue.length) this.setStatus('idle', 'Interrupted');
    this.syncSwarmState();
  }

  /** stream-json mode has no cancel: stop the command agy is running, or else (or if asked again) agy. */
  interruptPrintMode(force) {
    if (!this.link) return;
    const again = Date.now() - this.printInterruptAt < 10_000;
    this.printInterruptAt = Date.now();
    const descendants = force || again ? [] : findDescendantPids(this.link.info?.claudePid);
    if (descendants.length > 0) {
      this.emitLocal({ type: 'bridge', subtype: 'note', message: 'Stopping running command' });
      for (const pid of descendants.reverse()) {
        try { process.kill(pid, 'SIGINT'); process.kill(pid, 'SIGTERM'); } catch {}
      }
      return;
    }
    this.interruptProcess(force);
  }

  interruptProcess(force) {
    this.processInterrupted = true;
    if (force) this.link.hardKill();
    else this.link.kill();
    if (this.link) this.setStatus(this.status, 'Stopping…');
  }

  /**
   * total_cost_usd is the session's running total at API list prices (it carries over --resume),
   * not the turn's cost. If it ever drops, a process started from zero: keep the earlier total.
   */
  addCost(total) {
    if (!(total > 0)) return; // interrupted or limited turns report 0
    if (total < this.costLast) this.costBase += this.costLast;
    this.costLast = total;
    this.costUsd = this.costBase + total;
  }

  /** Kills the current CLI process (forcing fresh route resolution on respawn) and replays the interrupted turn. */
  relaunchInterruptedTurn(activity) {
    const useContinue = Boolean(this.turnProducedSideEffects && this.cliSessionId);
    const retryPrompt = useContinue ? 'Continue where you left off.' : (this.lastTurnPrompt || CONTINUE_PROMPT);
    this.turnHadText = false;
    this.endedWithAgentResponse = false;
    this.turnStartedAt = Date.now();
    this.turnHadStepUsage = false;
    this.turnProducedSideEffects = false;
    this.restartAfterTurn = false;
    if (this.link) {
      this.idleExit = true;
      this.link.kill();
    } else {
      this.ensureProcess();
    }
    this.dispatchUserPrompt(retryPrompt);
    this.setStatus('working', activity);
    return true;
  }

  /**
   * When Hybrid mode is active and a Google Subscription turn hits a usage/rate limit,
   * cascades cleanly: primary subscription model -> Gemini 4 Hydrogen subscription ->
   * Gemini API (unless the daily API budget cap has been reached).
   */
  tryHybridSpillover() {
    if (process.env.CCM_LEGACY_PROTO === '1') return false;
    if (getConfiguredProvider() !== 'hybrid' || this.activeBilling !== 'sub') return false;
    const now = Date.now();
    const failedModel = this.effectiveModel ?? this.currentModel ?? this.model ?? 'agy';
    const failedBucket = effectiveBucketForModel(failedModel, limits?.windows);
    const modelWin = windowForModel(failedModel, limits?.windows);
    const winResetAt = modelWin?.resetsAt > now ? modelWin.resetsAt : null;
    const resetAt = this.rejectedResetAt > now ? this.rejectedResetAt : winResetAt;
    this.bucketExhaustedUntil[failedBucket] = resetAt ? resetAt + LIMIT_GRACE_MS : now + 30 * 60_000;

    const nextRoute = this.resolveSessionRouting();
    if (nextRoute.reason === 'hybrid_sub_fallback') {
      this.subFallbackNotified = true;
      this.emitLocal({
        type: 'bridge',
        subtype: 'note',
        message: 'Subscription limit reached — continuing on Google Subscription (Gemini 4 Hydrogen) until primary quota resets.',
      });
      return this.relaunchInterruptedTurn('Continuing on Google Subscription (4 Hydrogen)…');
    }
    if (nextRoute.reason === 'api_cap_reached') {
      const cap = getDailyApiLimitUsd();
      const spent = todayApiCostUsd();
      this.emitLocal({
        type: 'bridge',
        subtype: 'note',
        message: `Daily Gemini API cap ($${cap.toFixed(2)}) reached ($${spent.toFixed(2)} used today) — waiting for Google subscription quota reset.`,
      });
      return false;
    }
    if (nextRoute.billing !== 'api') return false;

    this.spilloverNotified = true;
    const baseModel = this.model ? String(this.model).replace(/-(low|medium|high|xhigh)$/, '') : null;
    const spilloverLabel = baseModel === 'gemini-4-carbon' ? 'Gemini 4 Carbon' : 'Gemini 4 Hydrogen';
    this.emitLocal({
      type: 'bridge',
      subtype: 'note',
      message: `Subscription limit reached — continuing on Gemini API (${spilloverLabel}) until subscription quota resets.`,
    });
    return this.relaunchInterruptedTurn(`Continuing on Gemini API (${spilloverLabel})…`);
  }

  /** The turn ended because a usage limit was reached: wait for it to reset. */
  onLimited() {
    if (this.tryHybridSpillover()) return;
    const now = Date.now();
    const activeModel = this.currentModel ?? this.model ?? 'agy';
    const modelWin = windowForModel(activeModel, limits?.windows);
    const winResetAt = modelWin?.resetsAt > now ? modelWin.resetsAt : null;
    const resetAt = this.rejectedResetAt > now ? this.rejectedResetAt : winResetAt;
    this.limitRetryMs = resetAt ? 0 : Math.min(this.limitRetryMs ? this.limitRetryMs * 2 : LIMIT_RETRY_MS, 60 * 60_000);
    this.resumeAt = resetAt ? resetAt + LIMIT_GRACE_MS : now + this.limitRetryMs;
    this.setStatus('limited', resetAt ? 'Usage limit reached' : 'Rate limited');
    this.resumeIfDue();
  }

  /** Continues a task waiting out a usage limit once its reset time has passed, if it should. */
  resumeIfDue() {
    if (!this.autoContinue || this.status !== 'limited' || !this.resumeAt || this.archived) return;
    if (Date.now() < this.resumeAt) return;
    this.emitLocal({ type: 'bridge', subtype: 'note', message: 'Usage limit reset: continuing automatically' });
    this.sendUser(CONTINUE_PROMPT);
  }

  clearResume() {
    this.resumeAt = null;
    this.limitRetryMs = 0;
  }

  setAutoContinue(on) {
    this.autoContinue = on;
    this.emitLocal({ type: 'bridge', subtype: 'note', message: on ? 'Will continue automatically when usage limits reset' : 'Won\'t continue automatically after usage limits' });
    this.resumeIfDue();
    this.setStatus(this.status);
  }

  stop() {
    this.clearResume();
    this.cancelWakeupRetry();
    this.authRecoveryActive = false;
    this.afterExit.length = 0;
    this.acpPromptQueue.length = 0;
    this.idleExit = false;
    this.restartAfterTurn = false;
    this.pending.clear();
    this.status = 'stopped';
    this.cancel.settle();
    if (this.link) {
      if (!this.archived) {
        this.persistMeta();
        broadcast({ ev: 'session', session: this.summary() });
      }
      this.link.kill();
    } else {
      this.setStatus('stopped');
    }
  }

  /**
   * Gives image placeholders that have no ref (logs slimmed before images were kept) their
   * image back from the CLI's transcript, which still has them. Runs once per session.
   */
  backfillImages() {
    if (this.imagesBackfilled) return;
    this.imagesBackfilled = true;
    const missing = (b) => b?.type === 'image' && b.omittedBytes && !b.ref && !b.missing;
    const results = (e) => (e.type === 'user' && Array.isArray(e.message?.content) ? e.message.content : [])
      .filter((b) => b?.type === 'tool_result' && Array.isArray(b.content) && b.content.some(missing));
    if (!this.events.some((e) => results(e).length)) return;
    const found = new Map(); // tool_use_id -> image blocks with data
    const file = findCliTranscript(this.cliSessionId ?? this.id);
    if (file) {
      for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
        if (!line.includes('"image"')) continue;
        let r;
        try { r = JSON.parse(line); } catch { continue; }
        for (const b of Array.isArray(r.message?.content) ? r.message.content : []) {
          if (b?.type !== 'tool_result' || !Array.isArray(b.content)) continue;
          const images = b.content.filter((x) => x?.type === 'image' && typeof x.source?.data === 'string');
          if (images.length) found.set(b.tool_use_id, images);
        }
      }
    }
    for (const e of this.events) {
      for (const result of results(e)) {
        const images = found.get(result.tool_use_id) ?? [];
        let i = 0;
        result.content = result.content.map((b) => {
          if (b?.type !== 'image') return b;
          const src = images[i++];
          if (!missing(b)) return b;
          const ref = src ? saveImage(this.id, src.source.media_type, src.source.data) : null;
          return ref ? { ...b, ref } : { ...b, missing: true };
        });
      }
    }
    fs.writeFileSync(this.logFile, this.events.map((e) => JSON.stringify(e) + '\n').join(''));
  }

  syncFromCli() {
    if (this.link) return;
    const file = findCliTranscript(this.cliSessionId ?? this.id);
    if (!file) return;
    const { size, mtimeMs } = fs.statSync(file);
    const prevSize = this.cliSize ?? 0;
    if (size === prevSize) return;
    this.cliSize = size;
    const known = new Set(this.events.map((e) => e.uuid).filter(Boolean));
    const opts = { sessionId: this.cliSessionId ?? this.id, cwd: this.cwd, model: this.currentModel ?? this.model };
    const records = cliRecordsToEvents(readJsonl(file), opts);
    const last = records.findLastIndex((r) => known.has(r.uuid));
    let fresh;
    if (last >= 0) {
      fresh = records.slice(last + 1).filter((e) => !known.has(e.uuid));
    } else if (prevSize > 0 && size > prevSize) {
      const tailText = fs.readFileSync(file).subarray(prevSize).toString('utf8');
      fresh = cliRecordsToEvents(readJsonl(file, tailText), opts).filter((e) => !known.has(e.uuid));
    } else {
      fresh = records.filter((e) => !known.has(e.uuid));
    }
    if (fresh.length) {
      this.emitLocal({ type: 'bridge', subtype: 'note', message: 'Continued in AGY CLI outside this app' });
      for (const e of fresh) this.emitLocal(e);
      this.updatedAt = Math.max(this.updatedAt, Math.round(mtimeMs));
      this.status = 'idle';
      broadcast({ ev: 'session', session: this.summary() });
    }
    this.persistMeta();
  }
}

function uniqueName(dir, name) {
  const ext = path.extname(name);
  const stem = name.slice(0, name.length - ext.length);
  let candidate = name;
  for (let i = 2; fs.existsSync(path.join(dir, candidate)); i++) candidate = `${stem}-${i}${ext}`;
  return candidate;
}

function formatBytes(n) {
  return n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(0)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`;
}

// ---------- root ----------

// Resolved before the server starts listening, so hello can report it.
// With root Claude can operate the phone itself (su -c: screencap, input, am, pm...), and the bridge
// can read the socket table for the ports a task listens on.
let rootAvailable = false;
async function detectRoot() {
  if (process.env.CCM_ROOT) return process.env.CCM_ROOT === '1';
  // Root on Android, not just root: Termux's su, or the chroot's su (chroot/su) whose commands run
  // on Android although this Node reports linux.
  return new Promise((resolve) => execFile(process.env.CCM_SU ?? 'su', ['-c', 'id -u; getprop ro.build.version.sdk'], { timeout: 10_000 },
    (err, out) => resolve(!err && /^0\n\d+\s*$/.test(out))));
}

// ---------- CLI transcripts (~/.gemini/antigravity-cli/brain/<id>/.system_generated/logs/transcript.jsonl & ~/.claude/projects) ----------

const CLI_HEAD_TAIL = 256 * 1024;

function readJsonl(file, text = fs.readFileSync(file, 'utf8')) {
  const out = [];
  for (const line of text.split('\n')) {
    if (!line) continue;
    try { out.push(JSON.parse(line)); } catch {}
  }
  return out;
}

function findCliTranscript(id) {
  if (!/^[\w-]+$/.test(id)) return null;
  const agyTranscript = path.join(agyDataDir, 'brain', id, '.system_generated', 'logs', 'transcript.jsonl');
  if (fs.existsSync(agyTranscript)) return agyTranscript;
  let dirs = [];
  try { dirs = fs.readdirSync(claudeProjectsDir); } catch { return null; }
  for (const d of dirs) {
    const f = path.join(claudeProjectsDir, d, `${id}.jsonl`);
    if (fs.existsSync(f)) return f;
  }
  return null;
}

function stripUserRequestTags(s) {
  if (typeof s !== 'string') return '';
  const m = s.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/);
  return (m ? m[1] : s).trim();
}

function parseAgyToolArgs(args) {
  if (!args || typeof args !== 'object') return {};
  const out = {};
  for (const [k, v] of Object.entries(args)) {
    if (typeof v === 'string') {
      try { out[k] = JSON.parse(v); } catch { out[k] = v; }
    } else {
      out[k] = v;
    }
  }
  return out;
}

// Turns a transcript record (from either agy's transcript.jsonl or legacy .claude/projects/*.jsonl)
// into the normalized message the app renders.
function cliRecordToEvent(r) {
  // agy transcript.jsonl step record
  if (typeof r.step_index === 'number' && typeof r.type === 'string') {
    const uuid = `step-${r.step_index}`;
    if (r.type === 'USER_INPUT') {
      const content = stripUserRequestTags(r.content ?? '');
      if (!content) return null;
      return { type: 'user', message: { role: 'user', content }, uuid, timestamp: r.created_at, parent_tool_use_id: null };
    }
    if (r.type === 'PLANNER_RESPONSE') {
      const blocks = [];
      if (typeof r.thinking === 'string' && r.thinking.trim()) {
        blocks.push({ type: 'thinking', thinking: r.thinking.trim() });
      }
      if (typeof r.content === 'string' && r.content.trim()) {
        blocks.push({ type: 'text', text: r.content });
      }
      if (Array.isArray(r.tool_calls)) {
        r.tool_calls.forEach((tc, idx) => {
          if (tc?.name) {
            blocks.push({
              type: 'tool_use',
              id: `step-${r.step_index}-tool-${idx}`,
              name: tc.name,
              input: parseAgyToolArgs(tc.args),
            });
          }
        });
      }
      if (!blocks.length) return null;
      return {
        type: 'assistant',
        message: { role: 'assistant', content: blocks },
        uuid,
        timestamp: r.created_at,
        parent_tool_use_id: null,
      };
    }
    const errMsg = r.error || r.content;
    if (r.type === 'ERROR_MESSAGE' && errMsg) {
      return { type: 'result', subtype: 'error', is_error: true, result: String(errMsg), uuid };
    }
    return null;
  }

  // Legacy Claude Code transcript record
  if (r.isSidechain || r.isMeta || r.isCompactSummary) return null;
  if (r.type === 'system' && r.subtype === 'compact_boundary') return { type: 'system', subtype: 'compact_boundary', uuid: r.uuid };
  if ((r.type !== 'user' && r.type !== 'assistant') || !r.message) return null;
  let content = r.message.content;
  if (typeof content === 'string') {
    const cmd = content.match(/<command-name>([^<]*)<\/command-name>/);
    const args = content.match(/<command-args>([^<]*)<\/command-args>/)?.[1];
    const bash = content.match(/^<bash-input>([\s\S]*)<\/bash-input>$/);
    if (cmd) content = [cmd[1], args].filter(Boolean).join(' ');
    else if (bash) content = `!${bash[1]}`;
    else if (/^<(local-command-\w+|bash-std\w+)>/.test(content)) return null;
  }
  return { type: r.type, message: { ...r.message, content }, uuid: r.uuid, parent_tool_use_id: null };
}

/**
 * Converts a sequence of transcript records (AGY `transcript.jsonl` or legacy `.claude/projects/*.jsonl`)
 * into normalized events, pairing AGY `GENERIC` step outputs with the preceding `PLANNER_RESPONSE`'s `tool_calls`.
 */
function cliRecordsToEvents(records, { sessionId = 'cli', cwd = '', model = null } = {}) {
  const events = [];
  const pendingTools = [];
  for (let i = 0; i < records.length; i++) {
    const r = records[i];
    if (typeof r.step_index === 'number' && typeof r.type === 'string') {
      const uuid = `step-${r.step_index}`;
      if (r.type === 'ERROR_MESSAGE') {
        let recoveredInTurn = false;
        for (let j = i + 1; j < records.length; j++) {
          const next = records[j];
          if (next?.type === 'USER_INPUT') break;
          if (next?.type === 'PLANNER_RESPONSE' || next?.type === 'GENERIC') {
            recoveredInTurn = true;
            break;
          }
        }
        if (recoveredInTurn) continue;
      }
      if (r.type === 'GENERIC') {
        const tool = pendingTools.shift();
        if (!tool) continue;
        const isErr = r.status === 'ERROR' || r.status === 'CANCELED';
        const outText = typeof r.content === 'string' ? r.content : '';
        const content = extractViewedImage(tool.name, tool.input, isErr, outText);
        events.push({
          type: 'user',
          uuid,
          timestamp: r.created_at,
          parent_tool_use_id: null,
          message: {
            role: 'user',
            content: [{
              type: 'tool_result',
              tool_use_id: tool.id,
              content,
              is_error: isErr,
            }],
          },
        });
        continue;
      }
      if (pendingTools.length && (r.type === 'USER_INPUT' || r.type === 'PLANNER_RESPONSE' || r.type === 'ERROR_MESSAGE')) {
        for (const unclosed of pendingTools.splice(0)) {
          events.push({
            type: 'user',
            uuid: `${unclosed.id}-unclosed`,
            timestamp: r.created_at,
            parent_tool_use_id: null,
            message: {
              role: 'user',
              content: [{
                type: 'tool_result',
                tool_use_id: unclosed.id,
                content: 'Interrupted',
                is_error: true,
              }],
            },
          });
        }
      }
      if (r.type === 'PLANNER_RESPONSE') {
        const blocks = [];
        if (typeof r.thinking === 'string' && r.thinking.trim()) {
          blocks.push({ type: 'thinking', thinking: r.thinking.trim() });
        }
        if (typeof r.content === 'string' && r.content.trim()) {
          blocks.push({ type: 'text', text: r.content });
        }
        if (Array.isArray(r.tool_calls)) {
          r.tool_calls.forEach((tc, idx) => {
            if (tc?.name) {
              const id = tc.id || `step-${r.step_index}-tool-${idx}`;
              const input = parseAgyToolArgs(tc.args);
              pendingTools.push({ id, name: tc.name, input });
              blocks.push({ type: 'tool_use', id, name: tc.name, input });
            }
          });
        }
        const hasTokens = typeof r.input_tokens === 'number' || typeof r.output_tokens === 'number' || typeof r.cache_read_tokens === 'number';
        const usage = hasTokens ? {
          input_tokens: r.input_tokens ?? 0,
          output_tokens: r.output_tokens ?? 0,
          cache_read_input_tokens: r.cache_read_tokens ?? 0,
          cache_creation_input_tokens: 0,
          thinking_tokens: r.thinking_tokens ?? 0,
        } : undefined;
        if (!blocks.length && !usage) continue;
        events.push({
          type: 'assistant',
          uuid,
          timestamp: r.created_at,
          cwd,
          parent_tool_use_id: null,
          message: {
            id: `${sessionId}-step-${r.step_index}`,
            model: model ?? 'agy',
            role: 'assistant',
            content: blocks,
            ...(usage ? { usage } : {}),
          },
        });
        continue;
      }
    }
    const ev = cliRecordToEvent(r);
    if (ev) events.push(ev);
  }
  return events;
}

function promptText(event) {
  const c = event?.message?.content;
  if (typeof c === 'string') return c;
  return Array.isArray(c) ? c.find((b) => b.type === 'text')?.text ?? '' : '';
}

let agyMetaCache = { mtime: 0, map: new Map() };
function getAgyConversationMeta() {
  const dbPath = path.join(agyDataDir, 'conversation_summaries.db');
  const histPath = path.join(agyDataDir, 'history.jsonl');
  let mtime = 0;
  try { mtime += fs.statSync(dbPath).mtimeMs; } catch {}
  try { mtime += fs.statSync(histPath).mtimeMs; } catch {}
  if (mtime && mtime === agyMetaCache.mtime) return agyMetaCache.map;

  const map = new Map();
  // Read history.jsonl first
  try {
    for (const r of readJsonl(histPath)) {
      if (!r.conversationId) continue;
      const cur = map.get(r.conversationId) ?? {};
      if (r.workspace && !cur.cwd) cur.cwd = r.workspace;
      if (r.display) {
        cur.firstPrompt ??= r.display;
        cur.lastPrompt = r.display;
      }
      if (r.timestamp) {
        cur.createdAt ??= r.timestamp;
        cur.updatedAt = Math.max(cur.updatedAt ?? 0, r.timestamp);
      }
      map.set(r.conversationId, cur);
    }
  } catch {}

  // Read conversation_summaries.db via python3 if present
  if (fs.existsSync(dbPath)) {
    try {
      const py = `
import sqlite3, json, sys
conn = sqlite3.connect(sys.argv[1])
cur = conn.cursor()
cur.execute("SELECT conversation_id, title, preview, workspace_uris, parent_conversation_id, last_modified_time FROM conversation_summaries")
print(json.dumps(cur.fetchall()))
`;
      const out = execFileSync('python3', ['-c', py, dbPath], { timeout: 5000, encoding: 'utf8' });
      for (const [id, title, preview, urisJson, parentId, lastMod] of JSON.parse(out)) {
        const cur = map.get(id) ?? {};
        if (parentId) cur.isSubagent = true;
        if (title) cur.title = title;
        if (preview) {
          cur.firstPrompt ??= preview;
          cur.lastPrompt ??= preview;
        }
        if (urisJson && !cur.cwd) {
          try {
            const uris = JSON.parse(urisJson);
            const firstUri = Array.isArray(uris) ? uris[0] : null;
            if (typeof firstUri === 'string' && firstUri.startsWith('file://')) {
              cur.cwd = decodeURIComponent(firstUri.slice('file://'.length));
            }
          } catch {}
        }
        const ts = Date.parse(lastMod);
        if (ts) cur.updatedAt = Math.max(cur.updatedAt ?? 0, ts);
        map.set(id, cur);
      }
    } catch {}
  }

  agyMetaCache = { mtime, map };
  return map;
}

// What the resume list needs, read from the head and tail of the file so large transcripts stay cheap.
function cliSessionInfo(file, sessionId = null) {
  const { size, mtimeMs, birthtimeMs } = fs.statSync(file);
  let text;
  if (size <= CLI_HEAD_TAIL * 2) text = fs.readFileSync(file, 'utf8');
  else {
    const fd = fs.openSync(file, 'r');
    const head = Buffer.alloc(CLI_HEAD_TAIL);
    const tail = Buffer.alloc(CLI_HEAD_TAIL);
    fs.readSync(fd, head, 0, CLI_HEAD_TAIL, 0);
    fs.readSync(fd, tail, 0, CLI_HEAD_TAIL, size - CLI_HEAD_TAIL);
    fs.closeSync(fd);
    text = `${head.toString('utf8')}\n${tail.toString('utf8')}`; // cut lines fail to parse and are skipped
  }
  const agyMeta = sessionId ? getAgyConversationMeta().get(sessionId) : null;
  if (agyMeta?.isSubagent) return null;

  const info = {
    cwd: agyMeta?.cwd ?? null,
    title: agyMeta?.title ?? null,
    aiTitle: null,
    firstPrompt: agyMeta?.firstPrompt ?? null,
    lastPrompt: agyMeta?.lastPrompt ?? null,
    model: null,
    mode: null,
    createdAt: agyMeta?.createdAt ?? null,
  };
  for (const r of readJsonl(file, text)) {
    if (typeof r.step_index === 'number') {
      if (r.type === 'USER_INPUT') {
        const prompt = stripUserRequestTags(r.content ?? '');
        if (prompt) {
          if (!info.firstPrompt) {
            info.firstPrompt = prompt;
            info.createdAt ??= Date.parse(r.created_at) || null;
          }
          info.lastPrompt = prompt;
        }
      }
      continue;
    }
    if (r.cwd && !r.isSidechain) info.cwd ??= r.cwd;
    if (r.type === 'custom-title' && r.customTitle) info.title = r.customTitle;
    else if (r.type === 'ai-title' && r.aiTitle) info.aiTitle = r.aiTitle;
    else if (r.type === 'summary' && r.summary) info.aiTitle ??= r.summary;
    else if (r.type === 'last-prompt' && r.lastPrompt) info.lastPrompt = r.lastPrompt;
    else if (r.type === 'permission-mode' && r.permissionMode) info.mode = r.permissionMode;
    else if (r.type === 'assistant' && !r.isSidechain && r.message?.model && r.message.model !== '<synthetic>') info.model = r.message.model;
    else if (r.type === 'user' && !info.firstPrompt) {
      const event = cliRecordToEvent(r);
      const prompt = promptText(event).trim();
      if (prompt) { info.firstPrompt = prompt; info.createdAt = Date.parse(r.timestamp) || null; }
    }
    if (r.type === 'user' && !r.isSidechain && r.permissionMode) info.mode = r.permissionMode;
  }
  if (!info.firstPrompt) return null; // nothing was ever asked: not worth resuming
  if (!info.cwd && sessionId && file.startsWith(agyDataDir)) info.cwd = opts.roots[0] ?? os.homedir();
  const firstLine = (s) => s.split('\n')[0].slice(0, 100);
  return {
    cwd: info.cwd,
    title: firstLine(info.title ?? info.aiTitle ?? info.firstPrompt),
    lastPrompt: (info.lastPrompt ?? info.firstPrompt).slice(0, 200),
    model: info.model,
    mode: MODES.includes(info.mode) ? info.mode : 'bypassPermissions',
    createdAt: info.createdAt ?? Math.round(birthtimeMs || mtimeMs),
    updatedAt: agyMeta?.updatedAt ?? Math.round(mtimeMs),
  };
}

/** CLI sessions on this machine that the bridge isn't already tracking, newest first. */
function listCliSessions(limit = 50) {
  const trackedCliIds = new Set(collectSwarmWorkerIds());
  for (const s of sessions.values()) {
    trackedCliIds.add(s.id);
    if (s.cliSessionId) trackedCliIds.add(s.cliSessionId);
  }
  const files = [];
  // 1. Scan agy brain transcripts
  const brainDir = path.join(agyDataDir, 'brain');
  try {
    for (const id of fs.readdirSync(brainDir)) {
      if (trackedCliIds.has(id)) continue;
      const file = path.join(brainDir, id, '.system_generated', 'logs', 'transcript.jsonl');
      try { files.push({ id, file, mtime: fs.statSync(file).mtimeMs }); } catch {}
    }
  } catch {}

  // 2. Scan legacy .claude/projects transcripts
  let dirs = [];
  try { dirs = fs.readdirSync(claudeProjectsDir); } catch {}
  for (const d of dirs) {
    let names = [];
    try { names = fs.readdirSync(path.join(claudeProjectsDir, d)); } catch { continue; }
    for (const n of names) {
      const id = n.slice(0, -'.jsonl'.length);
      if (!n.endsWith('.jsonl') || trackedCliIds.has(id)) continue;
      const file = path.join(claudeProjectsDir, d, n);
      try { files.push({ id, file, mtime: fs.statSync(file).mtimeMs }); } catch {}
    }
  }
  files.sort((a, b) => b.mtime - a.mtime);
  const out = [];
  for (const { id, file } of files) {
    if (out.length >= limit) break;
    let info;
    try { info = cliSessionInfo(file, id); } catch { continue; }
    if (info?.cwd && fs.existsSync(info.cwd)) out.push({ id, ...info });
  }
  return out;
}

/** Makes a CLI session started elsewhere into a bridge session; the next message runs `agy --conversation <id>`. */
function importCliSession(id) {
  const file = findCliTranscript(id);
  if (!file) throw new Error('No AGY CLI session with that id on this machine.');
  const info = cliSessionInfo(file, id);
  if (!info?.cwd) throw new Error('That session has no conversation to resume.');
  if (!fs.existsSync(info.cwd)) throw new Error(`Its folder no longer exists: ${info.cwd}`);
  const s = new Session({ id, cliSessionId: id, cwd: info.cwd, title: info.title, model: info.model, mode: info.mode, createdAt: info.createdAt });
  s.started = true;
  s.updatedAt = info.updatedAt;
  s.lastActivity = 'Resumed from AGY CLI';
  s.cliSize = fs.statSync(file).size;
  const rawEvents = cliRecordsToEvents(readJsonl(file), { sessionId: id, cwd: info.cwd, model: info.model }).map((e) => slimEvent(e, id));
  for (const e of rawEvents) {
    if (e.type === 'assistant' && e.message?.model !== '<synthetic>' && e.message?.usage) {
      s.addUsage(e.message.usage);
    }
  }
  const events = rawEvents.filter((e) => !(e.type === 'assistant' && Array.isArray(e.message?.content) && e.message.content.length === 0));
  events.push({ type: 'bridge', subtype: 'note', message: 'Resumed from AGY CLI. New messages continue this session.' });
  s.events = events.slice(-MAX_EVENTS);
  const baseSeq = events.length - s.events.length + 1;
  s.seqEvents = s.events.map((ev, idx) => ({ seq: baseSeq + idx, msg: ev }));
  s.lastSeq = events.length;
  s.steps = extractLatestStepsFromEvents(s.events);
  fs.writeFileSync(s.logFile, [...rawEvents, events.at(-1)].map((e) => JSON.stringify(e) + '\n').join(''));
  sessions.set(id, s);
  s.persistMeta();
  return s;
}

// ---------- usage ----------

const limitsFile = path.join(stateDir, 'limits.json');
let limits = null;
try { limits = JSON.parse(fs.readFileSync(limitsFile, 'utf8')); } catch {}

/** Maps a model name to its quota bucket so spillover on one bucket does not block another. */
function quotaBucketForModel(model) {
  const m = (model || '').toLowerCase();
  if (m.startsWith('claude-') || m.startsWith('gpt-')) return '3p';
  if (m.includes('argon')) return 'gemini-argon';
  if (m.includes('carbon')) return 'gemini-carbon';
  if (m.includes('neon')) return 'gemini-neon';
  if (m.includes('helium')) return 'gemini-helium';
  return 'gemini';
}

/** Returns the most relevant quota window for model (or default Gemini model). */
function windowForModel(model, windows) {
  if (!Array.isArray(windows) || !windows.length) return null;
  const m = (model || '').toLowerCase();
  let matching;
  if (m.startsWith('claude-') || m.startsWith('gpt-')) {
    matching = windows.filter((w) => w.id.startsWith('3p-') || w.id === 'five_hour' || w.id.startsWith('seven_day'));
  } else if (m.includes('carbon')) {
    matching = windows.filter((w) => w.id.includes('carbon'));
    if (!matching.length) matching = windows.filter((w) => w.id.startsWith('gemini-') && !w.id.includes('argon') && !w.id.includes('neon') && !w.id.includes('helium'));
  } else if (m.includes('argon')) {
    matching = windows.filter((w) => w.id.includes('argon'));
    if (!matching.length) matching = windows.filter((w) => w.id.startsWith('gemini-') && !w.id.includes('carbon') && !w.id.includes('neon') && !w.id.includes('helium'));
  } else if (m.includes('neon')) {
    matching = windows.filter((w) => w.id.includes('neon'));
    if (!matching.length) matching = windows.filter((w) => w.id.startsWith('gemini-') && !w.id.includes('argon') && !w.id.includes('carbon') && !w.id.includes('helium'));
    if (!matching.length) matching = windows.filter((w) => w.id.startsWith('gemini-'));
  } else if (m.includes('helium')) {
    matching = windows.filter((w) => w.id.includes('helium'));
    if (!matching.length) matching = windows.filter((w) => w.id.startsWith('gemini-') && !w.id.includes('argon') && !w.id.includes('carbon') && !w.id.includes('neon'));
    if (!matching.length) matching = windows.filter((w) => w.id.startsWith('gemini-'));
  } else if (m.startsWith('gemini-')) {
    matching = windows.filter((w) => w.id.startsWith('gemini-') && !w.id.includes('argon') && !w.id.includes('carbon') && !w.id.includes('neon') && !w.id.includes('helium'));
    if (!matching.length) matching = windows.filter((w) => w.id.startsWith('gemini-'));
  } else {
    matching = windows.filter((w) => w.id.startsWith('gemini-') && !w.id.includes('argon') && !w.id.includes('carbon') && !w.id.includes('neon') && !w.id.includes('helium'));
    if (!matching.length) matching = windows.filter((w) => w.id.startsWith('gemini-'));
    if (!matching.length) matching = windows.filter((w) => !w.id.startsWith('3p-'));
  }
  const pool = matching.length ? matching : windows;
  const active = pool.filter((w) => !w.disabled);
  const candidates = active.length ? active : pool;
  return candidates.reduce((max, w) => (!max || (w.utilization ?? 0) > (max.utilization ?? 0) ? w : max), null);
}

/** Returns true only if the model's active quota window is currently exhausted (utilization >= 1 and not yet past resetsAt). */
function isModelQuotaExhausted(model, limitsObj) {
  if (!limitsObj?.windows) return false;
  const win = windowForModel(model, limitsObj.windows);
  if (!win || win.disabled) return false;
  if (win.resetsAt > 0 && win.resetsAt <= Date.now()) return false;
  return (win.utilization ?? 0) >= 1;
}

function probeModelForBucket(bucket, sessionModel) {
  if (sessionModel && quotaBucketForModel(sessionModel) === bucket) return sessionModel;
  if (bucket === '3p') return 'claude-opus-5-5';
  if (bucket === 'gemini-argon') return 'gemini-4-argon';
  if (bucket === 'gemini-carbon') return 'gemini-4-carbon';
  if (bucket === 'gemini-neon') return 'gemini-4-neon';
  if (bucket === 'gemini-helium') return 'gemini-helium';
  return HYBRID_SPILLOVER_MODEL;
}

/** Returns the active quota bucket for model given the account's live quota windows. */
function effectiveBucketForModel(model, windows) {
  const logical = quotaBucketForModel(model);
  const win = windowForModel(model, windows);
  if (!win?.id) return logical;
  const id = String(win.id).toLowerCase();
  if (id.startsWith('3p-') || id === 'five_hour' || id.startsWith('seven_day')) return '3p';
  if (id.includes('carbon')) return 'gemini-carbon';
  if (id.includes('argon')) return 'gemini-argon';
  if (id.includes('neon')) return 'gemini-neon';
  if (id.includes('helium')) return 'gemini-helium';
  if (id.startsWith('gemini-')) return 'gemini';
  return logical;
}

/** Keeps Hybrid sessions synced when live quota windows report exhaustion or a reset. */
function syncHybridSessionsWithLimits() {
  if (getConfiguredProvider() !== 'hybrid' || !limits?.windows?.length) return;
  const now = Date.now();
  for (const s of sessions.values()) {
    let changed = false;
    for (const [bucket, until] of Object.entries(s.bucketExhaustedUntil)) {
      if (!(until > now)) {
        delete s.bucketExhaustedUntil[bucket];
        changed = true;
        continue;
      }
      if (!isModelQuotaExhausted(probeModelForBucket(bucket, s.model), limits)) {
        delete s.bucketExhaustedUntil[bucket];
        changed = true;
      }
    }
    for (const checkModel of [s.model ?? 'agy', HYBRID_SPILLOVER_MODEL]) {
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
      const desired = s.resolveSessionRouting();
      const curModel = s.effectiveModel ?? s.model ?? null;
      if ((s.activeBilling && s.activeBilling !== desired.billing) || curModel !== (desired.model ?? null)) {
        s.restartProcessForNextTurn();
      }
      s.persistMeta();
    }
  }
}

/** Estimates Gemini API cost in USD from token counts for API-billed turns. */
function estimateApiCostUsd(model, inputTokens, outputTokens, cacheReadTokens = 0) {
  const m = String(model ?? '').toLowerCase();
  let inPerM = 0.30;
  let cachePerM = 0.03;
  let outPerM = 2.50;
  if (m.includes('carbon')) {
    inPerM = 2.00;
    cachePerM = 0.20;
    outPerM = 12.00;
  } else if (m.includes('argon') || m.includes('pro')) {
    inPerM = 1.25;
    cachePerM = 0.125;
    outPerM = 10.00;
  }
  const uncachedIn = Math.max(0, (Number(inputTokens) || 0));
  const cachedIn = Math.max(0, (Number(cacheReadTokens) || 0));
  const out = Math.max(0, (Number(outputTokens) || 0));
  return (uncachedIn * inPerM + cachedIn * cachePerM + out * outPerM) / 1_000_000;
}

/** When a rejected rate_limit_event's limit resets (ms), or null if it doesn't say. */
function limitResetAt(info) {
  const full = Object.values(info.unifiedWindows ?? {}).filter((w) => w?.utilization >= 1 && w.resetsAt);
  const at = full.length ? Math.max(...full.map((w) => w.resetsAt)) : info.resetsAt;
  return at ? at * 1000 : null;
}

function onRateLimit(info) {
  if (!info) return;
  const windows = Object.entries(info.unifiedWindows ?? {})
    .filter(([, w]) => typeof w?.utilization === 'number')
    .map(([id, w]) => ({ id, utilization: w.utilization, resetsAt: (w.resetsAt ?? 0) * 1000 }));
  if (!windows.length && typeof info.utilization === 'number') {
    windows.push({ id: info.rateLimitType ?? 'five_hour', utilization: info.utilization, resetsAt: (info.resetsAt ?? 0) * 1000 });
  }
  if (!windows.length) return;
  limits = { status: info.status ?? 'allowed', windows, updatedAt: Date.now() };
  try { fs.writeFileSync(limitsFile, JSON.stringify(limits)); } catch {}
  syncHybridSessionsWithLimits();
  broadcast({ ev: 'limits', limits });
}

/** Parses `agy -p /usage --output-format json` or direct `retrieveUserQuotaSummary` output into bridge `limits`. */
function parseAgyLimitsOutput(parsed) {
  const groups = parsed?.command?.data?.groups ?? parsed?.groups;
  if (!Array.isArray(groups)) return false;
  const windows = [];
  let anyExhausted = false;
  for (const g of groups) {
    for (const b of g?.buckets ?? []) {
      const rem = typeof b?.remaining_fraction === 'number'
        ? b.remaining_fraction
        : (typeof b?.remainingFraction === 'number' ? b.remainingFraction : null);
      if (rem === null) continue;
      const utilization = Math.max(0, Math.min(1, 1 - rem));
      if (rem <= 0) anyExhausted = true;
      const resetStr = b.reset_time ?? b.resetTime;
      const resetsAt = resetStr ? (Date.parse(resetStr) || 0) : 0;
      const id = b.id || b.bucketId || b.label || b.displayName || 'quota';
      const disabled = Boolean(b.disabled);
      const description = typeof b.description === 'string' && b.description ? b.description : undefined;
      windows.push({
        id,
        utilization,
        resetsAt,
        ...(disabled ? { disabled: true } : {}),
        ...(description ? { description } : {}),
      });
    }
  }
  if (!windows.length) return false;
  limits = { status: anyExhausted ? 'rejected' : 'allowed', windows, updatedAt: Date.now() };
  try { fs.writeFileSync(limitsFile, JSON.stringify(limits)); } catch {}
  syncHybridSessionsWithLimits();
  broadcast({ ev: 'limits', limits });
  return true;
}

/**
 * Fetches quota directly from Cloud Code PA (`retrieveUserQuotaSummary`) in ~400ms using AGY's
 * saved OAuth token, avoiding a 12-second `agy.bin -p /usage` subprocess spawn when possible.
 */
async function fetchDirectAgyQuota(allowRenew = true) {
  if (process.env.CCM_LEGACY_PROTO === '1') return false;
  if (isGeminiApiActive()) return false;
  if (process.env.FAKE_AGY_USAGE === '1' && !process.env.CCM_QUOTA_URL) return false;
  const rec = readGoogleOAuthTokenRecord();
  let accessToken = rec?.accessToken ?? null;
  if (!accessToken || typeof accessToken !== 'string') return false;
  if (!process.env.CCM_QUOTA_URL && (accessToken === 'ya29.test' || accessToken.startsWith('ya29.fake'))) return false;
  if (allowRenew && rec?.expired && rec?.hasRefreshToken && isAutoRenewEnabled() &&
      (process.env.CCM_OAUTH_TOKEN_URL || rec.clientId || process.env.CCM_OAUTH_CLIENT_ID)) {
    const r = await renewGoogleOAuth({ force: true, reason: 'quota_expired' });
    if (r?.ok) {
      accessToken = readGoogleOAuthTokenRecord()?.accessToken ?? accessToken;
    }
  }
  let project = 'default-cli-project';
  try {
    const p = fs.readFileSync(path.join(agyDataDir, 'cache', 'default_project_id.txt'), 'utf8').trim();
    if (p) project = p;
  } catch {}
  const url = process.env.CCM_QUOTA_URL || 'https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary';
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
        'User-Agent': `antigravity/cli/1.2.7 (aidev_client; os_type=${process.platform}; arch=${process.arch}; cl=984112147; auth_method=consumer)`,
      },
      body: JSON.stringify({ project }),
      signal: AbortSignal.timeout(5_000),
    });
    if (res.status === 401 && allowRenew && rec?.hasRefreshToken && isAutoRenewEnabled()) {
      const r = await renewGoogleOAuth({ force: true, reason: 'quota_401' });
      if (r?.ok) {
        const refreshedToken = readGoogleOAuthTokenRecord()?.accessToken;
        if (refreshedToken && refreshedToken !== accessToken) {
          return await fetchDirectAgyQuota(false);
        }
        if (limits) return true;
      }
      return false;
    }
    if (!res.ok) return false;
    clearOAuthRenewalError(true);
    const json = await res.json();
    return parseAgyLimitsOutput(json);
  } catch {
    return false;
  }
}

let limitsRefreshPromise = null;
let lastLimitsRefresh = 0;

const modelsCacheFile = path.join(stateDir, 'models.json');
const MODELS_REFRESH_TTL_MS = 5 * 60_000;
let modelsCatalog = (() => {
  try {
    if (fs.existsSync(modelsCacheFile)) {
      const parsed = JSON.parse(fs.readFileSync(modelsCacheFile, 'utf8'));
      if (Array.isArray(parsed?.models) && parsed.models.length > 0) {
        return {
          models: parsed.models,
          efforts: Array.isArray(parsed.efforts) ? parsed.efforts : [],
          updatedAt: Number(parsed.updatedAt) || 0,
          provider: parsed.provider ?? null,
          source: parsed.source ?? 'cache',
        };
      }
    }
  } catch {}
  return { models: [], efforts: [], updatedAt: 0, provider: null, source: null };
})();
let modelsRefreshInFlight = null;

function saveModelsCatalogCache(cat) {
  try {
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    const tmp = `${modelsCacheFile}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify({
      models: cat.models,
      efforts: cat.efforts,
      updatedAt: cat.updatedAt,
      provider: cat.provider ?? null,
      source: cat.source ?? 'cli',
    }, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, modelsCacheFile);
  } catch {}
}

async function fetchGeminiApiModelsFallback(apiKey) {
  const baseUrl = (carbonGatewayUrl || 'https://generativelanguage.googleapis.com').replace(/\/$/, '');
  const url = `${baseUrl}/v1beta/models?pageSize=1000`;
  const headers = apiKey ? { 'x-goog-api-key': apiKey } : {};
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(10_000) });
  if (!res.ok) return null;
  const data = await res.json();
  const list = Array.isArray(data?.models) ? data.models : [];
  if (!list.length) return null;
  return parseAcpModelsList(list.map((m) => ({
    modelId: String(m?.name ?? '').replace(/^models\//, ''),
    name: m?.displayName || String(m?.name ?? '').replace(/^models\//, ''),
  })));
}

function refreshAgyModels(force = false) {
  if (!force && modelsRefreshInFlight) return modelsRefreshInFlight;
  const provider = getConfiguredProvider();
  if (!force && modelsCatalog.models.length > 0 && modelsCatalog.provider === provider && (Date.now() - modelsCatalog.updatedAt < MODELS_REFRESH_TTL_MS)) {
    return Promise.resolve(modelsCatalog);
  }
  const prior = modelsRefreshInFlight;
  const task = (async () => {
    if (prior) await prior.catch(() => {});
    const useApi = isGeminiApiActive();
    const geminiApiKey = useApi ? getGeminiApiKey() : null;
    const noProxy = [process.env.NO_PROXY, '127.0.0.1', 'localhost', '::1'].filter(Boolean).join(',');
    const env = {
      ...process.env,
      AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
      ...(process.env.CCM_AGY_DIR ? { ANTIGRAVITY_APP_DATA_DIR: agyDataDir } : {}),
      ...(useApi && carbonGatewayUrl ? { AGY_LLM_GATEWAY_URL: carbonGatewayUrl, GOOGLE_GEMINI_BASE_URL: carbonGatewayUrl, NO_PROXY: noProxy, no_proxy: noProxy } : {}),
    };
    delete env.AGY_ADC_AUTH;
    if (geminiApiKey) env.GEMINI_API_KEY = geminiApiKey;
    else {
      delete env.GEMINI_API_KEY;
      delete env.GOOGLE_API_KEY;
      delete env.AGY_LLM_GATEWAY_URL;
      delete env.GOOGLE_GEMINI_BASE_URL;
    }
    applyProxyEnv(env, { requireLoopbackBypass: Boolean(useApi && carbonGatewayUrl) });

    let discovered = null;
    let source = 'cli';
    await new Promise((resolve) => {
      const proc = execFile(claudeBin, ['models'], { timeout: 25_000, maxBuffer: 1024 * 1024, env }, (err, stdout, stderr) => {
        const combined = `${stdout || ''}\n${stderr || ''}`;
        const parsed = parseAgyModelsOutput(combined);
        if (parsed.models.length > 0) {
          discovered = parsed;
        }
        resolve();
      });
      try { proc.stdin?.end(); } catch {}
    });

    if ((!discovered || discovered.models.length === 0) && useApi && geminiApiKey) {
      try {
        const apiParsed = await fetchGeminiApiModelsFallback(geminiApiKey);
        if (apiParsed?.models?.length > 0) {
          discovered = apiParsed;
          source = 'gemini-api';
        }
      } catch {}
    }

    if (discovered && discovered.models.length > 0) {
      const prevSig = JSON.stringify({ models: modelsCatalog.models, efforts: modelsCatalog.efforts });
      const nextSig = JSON.stringify({ models: discovered.models, efforts: discovered.efforts });
      modelsCatalog = {
        models: discovered.models,
        efforts: discovered.efforts,
        updatedAt: Date.now(),
        provider,
        source,
      };
      saveModelsCatalogCache(modelsCatalog);
      if (prevSig !== nextSig) {
        broadcast({
          ev: 'models',
          models: modelsCatalog.models,
          efforts: modelsCatalog.efforts,
          updatedAt: modelsCatalog.updatedAt,
        });
      }
    }
    return modelsCatalog;
  })().finally(() => {
    if (modelsRefreshInFlight === task) modelsRefreshInFlight = null;
  });
  modelsRefreshInFlight = task;
  return task;
}

function refreshAgyLimits(force = false) {
  if (process.env.CCM_LEGACY_PROTO === '1') return Promise.resolve(limits);
  if (limitsRefreshPromise) return limitsRefreshPromise;
  if (!force && Date.now() - lastLimitsRefresh < 4_000) return Promise.resolve(limits);
  lastLimitsRefresh = Date.now();
  limitsRefreshPromise = (async () => {
    try {
      if (await fetchDirectAgyQuota()) return limits;
      const beforeOAuth = readGoogleOAuthTokenRecord();
      const geminiApiKey = isGeminiApiActive() ? getGeminiApiKey() : null;
      const env = {
        ...process.env,
        AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
        ...(process.env.CCM_AGY_DIR ? { ANTIGRAVITY_APP_DATA_DIR: agyDataDir } : {}),
      };
      delete env.AGY_ADC_AUTH;
      if (geminiApiKey) env.GEMINI_API_KEY = geminiApiKey;
      else {
        delete env.GEMINI_API_KEY;
        delete env.AGY_LLM_GATEWAY_URL;
        delete env.GOOGLE_GEMINI_BASE_URL;
      }
      applyProxyEnv(env);
      await new Promise((resolve) => {
        execFile(claudeBin, ['-p', '/usage', '--output-format', 'json'], {
          timeout: 15_000,
          env,
        }, (err, stdout) => {
          if (!err && stdout) {
            try { parseAgyLimitsOutput(JSON.parse(stdout)); } catch {}
          }
          resolve();
        });
      });
      const afterOAuth = readGoogleOAuthTokenRecord();
      if (afterOAuth?.accessToken && (
        afterOAuth.accessToken !== beforeOAuth?.accessToken ||
        (afterOAuth.expiryMs && afterOAuth.expiryMs > (beforeOAuth?.expiryMs ?? 0) + 60_000)
      )) {
        oauthRenewalState.lastRenewedAt = Date.now();
        oauthRenewalState.failCount = 0;
        oauthRenewalState.backoffUntil = 0;
        oauthRenewalState.needsRelogin = false;
        oauthRenewalState.lastError = null;
        scheduleOAuthRenewal();
        broadcastAuthStatus().catch(() => {});
      }
    } finally {
      limitsRefreshPromise = null;
    }
    return limits;
  })();
  return limitsRefreshPromise;
}

// Token use per assistant message, read from bridge session logs and CLI transcripts.
/** @type {Map<string, {mtimeMs: number, size: number, records: object[]}>} */
const usageCache = new Map();

function transcriptFiles(dir = claudeProjectsDir, depth = 0, out = []) {
  if (depth === 0) {
    // Include bridge session jsonl logs (which store normalized assistant usage records from agy)
    try {
      for (const e of fs.readdirSync(sessionsDir, { withFileTypes: true })) {
        if (e.isFile() && e.name.endsWith('.jsonl')) out.push(path.join(sessionsDir, e.name));
      }
    } catch {}
    // Also include untracked AGY CLI brain transcripts started outside this app
    const trackedCliIds = new Set();
    for (const s of sessions.values()) {
      trackedCliIds.add(s.id);
      if (s.cliSessionId) trackedCliIds.add(s.cliSessionId);
    }
    try {
      for (const id of fs.readdirSync(path.join(agyDataDir, 'brain'))) {
        if (trackedCliIds.has(id)) continue;
        const f = path.join(agyDataDir, 'brain', id, '.system_generated', 'logs', 'transcript.jsonl');
        if (fs.existsSync(f)) out.push(f);
      }
    } catch {}
  }
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    const f = path.join(dir, e.name);
    if (e.isDirectory()) { if (depth < 3) transcriptFiles(f, depth + 1, out); }
    else if (e.name.endsWith('.jsonl')) out.push(f);
  }
  return out;
}

function usageRecords(file, stat) {
  const hit = usageCache.get(file);
  if (hit && hit.mtimeMs === stat.mtimeMs && hit.size === stat.size) return hit.records;
  const records = [];
  let text = '';
  try { text = fs.readFileSync(file, 'utf8'); } catch {}
  const brainMatch = file.match(/[/\\]brain[/\\]([\w-]+)[/\\]\.system_generated[/\\]logs[/\\]transcript\.jsonl$/);
  const brainId = brainMatch ? brainMatch[1] : null;
  const brainCwd = brainId ? (getAgyConversationMeta().get(brainId)?.cwd ?? '') : '';
  for (const line of text.split('\n')) {
    if (!line.includes('"usage"') && !line.includes('"output_tokens"')) continue;
    let r;
    try { r = JSON.parse(line); } catch { continue; }
    if (brainId && typeof r.step_index === 'number' && r.type === 'PLANNER_RESPONSE') {
      const inp = r.input_tokens ?? 0;
      const outTok = r.output_tokens ?? 0;
      const thinkTok = r.thinking_tokens ?? 0;
      const cacheRead = r.cache_read_tokens ?? 0;
      if (!inp && !outTok && !thinkTok && !cacheRead) continue;
      records.push({
        id: `${brainId}-step-${r.step_index}`,
        t: Date.parse(r.created_at) || stat.mtimeMs || 0,
        model: 'agy',
        cwd: brainCwd,
        input: inp,
        output: outTok >= thinkTok ? outTok : outTok + thinkTok,
        thinking: thinkTok,
        cacheRead,
        cacheWrite: 0,
      });
      continue;
    }
    const u = r.message?.usage;
    if (r.type !== 'assistant' || !u || r.message.model === '<synthetic>') continue;
    const outTok = u.output_tokens ?? 0;
    const thinkTok = u.thinking_tokens ?? 0;
    const inp = u.input_tokens ?? 0;
    const effectiveOut = outTok >= thinkTok ? outTok : outTok + thinkTok;
    const cacheRead = u.cache_read_input_tokens ?? u.cache_read_tokens ?? 0;
    const billing = r.billing === 'api' ? 'api' : 'sub';
    const modelName = r.message.model ?? 'unknown';
    records.push({
      id: r.message.id ?? r.requestId ?? r.uuid,
      t: Date.parse(r.timestamp) || stat.mtimeMs || 0,
      model: modelName,
      cwd: r.cwd ?? '',
      billing,
      input: inp,
      output: effectiveOut,
      thinking: thinkTok,
      cacheRead,
      cacheWrite: u.cache_creation_input_tokens ?? 0,
      apiCostUsd: billing === 'api' ? estimateApiCostUsd(modelName, inp, effectiveOut, cacheRead) : 0,
    });
  }
  usageCache.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, records });
  return records;
}

/** Totals per day (in the caller's time zone), model and project over the last [days] days. */
function usageSummary(days, tzOffsetMin) {
  days = Math.min(Math.max(Math.trunc(days) || 7, 1), 90);
  const offset = (Number(tzOffsetMin) || 0) * 60_000;
  const dayOf = (t) => new Date(t + offset).toISOString().slice(0, 10);
  const today = Date.now();
  const byDay = new Map();
  for (let i = days - 1; i >= 0; i--) {
    const date = dayOf(today - i * 86_400_000);
    byDay.set(date, {
      date,
      input: 0, output: 0, thinking: 0, cacheRead: 0, cacheWrite: 0, requests: 0,
      apiInput: 0, apiOutput: 0, apiRequests: 0, apiCostUsd: 0,
    });
  }
  const since = Date.parse(byDay.keys().next().value + 'T00:00:00Z') - offset;
  const byModel = new Map();
  const byProject = new Map();
  const seen = new Set();
  const sessionFiles = new Set();
  for (const file of transcriptFiles()) {
    let stat;
    try { stat = fs.statSync(file); } catch { continue; }
    if (stat.mtimeMs < since) continue;
    for (const r of usageRecords(file, stat)) {
      if (r.t < since || seen.has(r.id)) continue;
      seen.add(r.id);
      const d = byDay.get(dayOf(r.t));
      if (!d) continue;
      sessionFiles.add(file);
      d.input += r.input; d.output += r.output; d.thinking += r.thinking ?? 0; d.cacheRead += r.cacheRead; d.cacheWrite += r.cacheWrite; d.requests++;
      if (r.billing === 'api') {
        d.apiInput += r.input + r.cacheRead + r.cacheWrite;
        d.apiOutput += r.output;
        d.apiRequests += 1;
        d.apiCostUsd += r.apiCostUsd ?? 0;
      }
      for (const [map, key] of [[byModel, r.model], [byProject, r.cwd]]) {
        const e = map.get(key) ?? { key, output: 0, input: 0, requests: 0 };
        e.output += r.output; e.input += r.input + r.cacheRead + r.cacheWrite; e.requests++;
        map.set(key, e);
      }
    }
  }
  const dayList = [...byDay.values()].map((d) => ({ ...d, apiCostUsd: Math.round(d.apiCostUsd * 10000) / 10000 }));
  const ranked = (map) => [...map.values()].sort((a, b) => b.output - a.output);
  return {
    days: dayList,
    models: ranked(byModel),
    projects: ranked(byProject),
    sessions: sessionFiles.size,
    dailyApiLimitUsd: getDailyApiLimitUsd(),
    todayApiCostUsd: dayList.at(-1)?.apiCostUsd ?? 0,
  };
}

/** Today's estimated paid Gemini API spend in local calendar day (USD). */
function todayApiCostUsd() {
  return usageSummary(1, -new Date().getTimezoneOffset()).todayApiCostUsd ?? 0;
}

function describeInput(input) {
  if (!input || typeof input !== 'object') return '';
  if (Array.isArray(input.steps) || Array.isArray(input.todos)) {
    const parsed = normalizeSteps(Array.isArray(input.steps) ? 'update_steps' : 'TodoWrite', input);
    const label = parsed ? formatStepsActivity(parsed) : '';
    if (label) return label.slice(0, 160);
  }
  if (typeof input.action === 'string') {
    const target = input.name ?? input.title ?? input.channel ?? '';
    return [input.action, target].filter(Boolean).join(' ').slice(0, 160);
  }
  const v = input.CommandLine ?? input.command
    ?? input.Path ?? input.TargetFile ?? input.AbsolutePath ?? input.file_path
    ?? input.DirectoryPath ?? input.SearchPath ?? input.SearchDirectory ?? input.path
    ?? input.Query ?? input.Pattern ?? input.pattern
    ?? input.Url ?? input.url
    ?? input.query
    ?? input.toolSummary ?? input.toolAction ?? input.description
    ?? input.Role ?? input.Prompt ?? input.Recipient ?? input.text ?? input.Action ?? input.action;
  return typeof v === 'string' ? v.slice(0, 160) : '';
}

async function syncFromV2DaemonDb() {
  const dbPath = path.join(stateDir, 'daemon.db');
  if (!fs.existsSync(dbPath)) return;
  let db = null;
  try {
    const { DatabaseSync } = await import('node:sqlite');
    db = new DatabaseSync(dbPath);
    const rows = db.prepare('SELECT * FROM sessions WHERE archived = 0').all();
    for (const row of rows) {
      const metaFile = path.join(sessionsDir, `${row.id}.json`);
      const logFile = path.join(sessionsDir, `${row.id}.jsonl`);
      let existingMeta = null;
      try { existingMeta = JSON.parse(fs.readFileSync(metaFile, 'utf8')); } catch {}
      let existingLines = 0;
      try {
        existingLines = fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean).length;
      } catch {}
      const evRows = db.prepare('SELECT payload_json FROM events WHERE session_id = ? ORDER BY seq ASC').all(row.id);
      if (!existingMeta || (row.updated_at ?? 0) >= (existingMeta.updatedAt ?? 0) || evRows.length > existingLines) {
        const merged = {
          ...(existingMeta ?? {}),
          id: row.id,
          cliSessionId: row.cli_session_id || existingMeta?.cliSessionId || null,
          cwd: row.cwd || existingMeta?.cwd,
          title: row.title || existingMeta?.title || 'Task',
          model: row.model ?? existingMeta?.model ?? null,
          effectiveModel: row.effective_model ?? row.model ?? existingMeta?.effectiveModel ?? null,
          billing: row.billing || existingMeta?.billing || 'sub',
          effort: row.effort ?? existingMeta?.effort ?? null,
          mode: row.mode || existingMeta?.mode || 'bypassPermissions',
          status: ['stopped', 'error', 'limited'].includes(row.status) ? row.status : 'idle',
          createdAt: row.created_at || existingMeta?.createdAt || Date.now(),
          updatedAt: Math.max(row.updated_at || 0, existingMeta?.updatedAt || 0),
          lastActivity: row.status === 'working' ? 'Waiting for you' : (row.last_activity || existingMeta?.lastActivity || 'Waiting for you'),
          costUsd: Number(row.cost_usd ?? existingMeta?.costUsd ?? 0),
          inputTokens: Number(row.input_tokens ?? existingMeta?.inputTokens ?? 0),
          outputTokens: Number(row.output_tokens ?? existingMeta?.outputTokens ?? 0),
          thinkingTokens: Number(row.thinking_tokens ?? existingMeta?.thinkingTokens ?? 0),
          cacheReadTokens: Number(row.cache_read_tokens ?? existingMeta?.cacheReadTokens ?? 0),
          requests: Number(row.requests ?? existingMeta?.requests ?? 0),
          started: Boolean(row.started || existingMeta?.started || row.cli_session_id),
          autoContinue: Boolean(row.auto_continue ?? existingMeta?.autoContinue),
          swarmMode: Boolean(row.swarm_mode ?? existingMeta?.swarmMode),
        };
        fs.writeFileSync(metaFile, JSON.stringify(merged));
        if (evRows.length > existingLines) {
          fs.writeFileSync(logFile, evRows.map((r) => `${r.payload_json}\n`).join(''));
        }
      }
    }
  } catch {} finally {
    try { db?.close(); } catch {}
  }
}

async function loadSessions() {
  await syncFromV2DaemonDb();
  for (const f of fs.readdirSync(sessionsDir)) {
    if (!f.endsWith('.json')) continue;
    try {
      const meta = JSON.parse(fs.readFileSync(path.join(sessionsDir, f), 'utf8'));
      const s = new Session({ ...meta, status: ['stopped', 'error', 'limited'].includes(meta.status) ? meta.status : 'idle' });
      s.updatedAt = meta.updatedAt ?? s.createdAt;
      s.lastActivity = meta.lastActivity ?? '';
      s.costUsd = meta.costUsd ?? 0;
      s.inputTokens = meta.inputTokens ?? 0;
      s.outputTokens = meta.outputTokens ?? 0;
      s.thinkingTokens = meta.thinkingTokens ?? 0;
      s.cacheReadTokens = meta.cacheReadTokens ?? 0;
      s.requests = meta.requests ?? 0;
      s.started = !!meta.started;
      s.cliSize = meta.cliSize;
      s.activeBilling = meta.billing ?? null;
      s.effectiveModel = meta.effectiveModel ?? s.model;
      s.bucketExhaustedUntil = meta.bucketExhaustedUntil && typeof meta.bucketExhaustedUntil === 'object'
        ? { ...meta.bucketExhaustedUntil }
        : {};
      if (meta.hybridSpilloverUntil > Date.now()) {
        const legacyBucket = meta.hybridSpilloverBucket || quotaBucketForModel(s.model ?? 'agy');
        if (!(!meta.hybridSpilloverBucket && limits?.windows?.length && !isModelQuotaExhausted(s.model ?? 'agy', limits))) {
          s.bucketExhaustedUntil[legacyBucket] = Math.max(s.bucketExhaustedUntil[legacyBucket] ?? 0, meta.hybridSpilloverUntil);
        }
      }
      try {
        const allLines = fs.readFileSync(s.logFile, 'utf8').split('\n').filter(Boolean);
        const parsedAll = allLines.map((l) => slimEvent(JSON.parse(l), s.id));
        const hasResultCost = parsedAll.some((e) => e.type === 'result' && e.total_cost_usd > 0);
        if (hasResultCost) {
          s.costUsd = 0;
          for (const e of parsedAll) if (e.type === 'result') s.addCost(e.total_cost_usd);
        }
        if (parsedAll.some((e) => e.type === 'assistant' && e.message?.usage)) {
          s.inputTokens = 0; s.outputTokens = 0; s.thinkingTokens = 0; s.cacheReadTokens = 0; s.requests = 0;
          if (!hasResultCost) s.costUsd = 0;
          for (const e of parsedAll) {
            if (e.type === 'assistant' && e.message?.model !== '<synthetic>' && e.message?.usage) {
              s.addUsage(e.message.usage, hasResultCost ? 'sub' : (e.billing ?? 'sub'), e.message?.model);
            }
          }
        }
        const slim = parsedAll.map((e) => JSON.stringify(e) + '\n').join('');
        if (slim.length < allLines.reduce((n, l) => n + l.length + 1, 0)) fs.writeFileSync(s.logFile, slim);
        const nonEmpty = parsedAll
          .filter((e) => !(e.type === 'assistant' && Array.isArray(e.message?.content) && e.message.content.length === 0));
        s.events = nonEmpty.slice(-MAX_EVENTS);
        const baseSeq = nonEmpty.length - s.events.length + 1;
        s.seqEvents = s.events.map((ev, idx) => ({ seq: baseSeq + idx, msg: ev }));
        s.lastSeq = nonEmpty.length;
        if (s.status === 'error' && s.events.length >= 2) {
          const lastEv = s.events.at(-1);
          const prevEv = s.events.at(-2);
          const prevHadText = prevEv?.type === 'assistant' && Array.isArray(prevEv.message?.content) &&
            prevEv.message.content.some((b) => b?.type === 'text' && String(b.text ?? '').trim());
          if (lastEv?.type === 'result' && lastEv.is_error && prevHadText &&
              /API error \(attempt \d+\):|stream.*interrupted|Individual quota reached/i.test(String(lastEv.result ?? ''))) {
            s.status = 'idle';
            s.lastActivity = 'Waiting for you';
          }
        }
      } catch {}
      const derivedSteps = extractLatestStepsFromEvents(s.events);
      s.steps = derivedSteps.length ? derivedSteps : (Array.isArray(meta.steps) ? meta.steps : []);
      sessions.set(s.id, s);
      // agy still running under a keeper from before the restart (or finished meanwhile):
      // restore what was in flight and carry on reading its output.
      if (fs.existsSync(path.join(s.keeperDir, 'keeper.json'))) {
        let restoredStatus = meta.status ?? 'idle';
        const lastEv = s.events.at(-1);
        if (restoredStatus === 'working' && lastEv?.type === 'user' && lastEv.local &&
            Date.now() - (meta.updatedAt ?? 0) >= 10_000 && keeperHasNoActiveTurn(s.keeperDir, s.cliSessionId ?? s.id)) {
          restoredStatus = 'idle';
          s.lastActivity = 'Waiting for you';
          const note = slimEvent({
            type: 'bridge',
            subtype: 'note',
            message: 'Previous message did not reach AGY because the prior session process failed to restart — send again to continue.',
          }, s.id);
          const noteSeq = ++s.lastSeq;
          s.events.push(note);
          s.seqEvents.push({ seq: noteSeq, msg: note });
          if (s.events.length > MAX_EVENTS) s.events.splice(0, s.events.length - MAX_EVENTS);
          if (s.seqEvents.length > MAX_EVENTS) s.seqEvents.splice(0, s.seqEvents.length - MAX_EVENTS);
          try { fs.appendFileSync(s.logFile, JSON.stringify(note) + '\n'); } catch {}
        }
        s.status = restoredStatus;
        s.pending = new Map((meta.pendingRequests ?? []).map((r) => [r.request_id, r]));
        s.acpPendingActions = new Map(Array.isArray(meta.acpPendingActions) ? meta.acpPendingActions : []);
        s.background = meta.backgroundTasks ?? [];
        const desired = restoredStatus === 'idle' && !s.hasActiveBucketCooldown() ? s.resolveSessionRouting() : null;
        if (desired && s.activeBilling && s.activeBilling !== desired.billing) {
          s.activeBilling = desired.billing;
          s.effectiveModel = desired.model;
          s.persistMeta();
        } else {
          if (restoredStatus !== meta.status) s.persistMeta();
          s.attach(true);
          s.scheduleIdleExit();
        }
      } else {
        let metaChanged = false;
        if (['working', 'needs_approval'].includes(meta.status) || meta.running) {
          s.lastActivity = 'Waiting for you';
          const lastEv = s.events.at(-1);
          if (meta.status === 'working' && lastEv?.type === 'user' && lastEv.local) {
            const note = slimEvent({
              type: 'bridge',
              subtype: 'note',
              message: 'Previous message did not reach AGY because the session process was not running — send again to continue.',
            }, s.id);
            const noteSeq = ++s.lastSeq;
            s.events.push(note);
            s.seqEvents.push({ seq: noteSeq, msg: note });
            if (s.events.length > MAX_EVENTS) s.events.splice(0, s.events.length - MAX_EVENTS);
            if (s.seqEvents.length > MAX_EVENTS) s.seqEvents.splice(0, s.seqEvents.length - MAX_EVENTS);
            try { fs.appendFileSync(s.logFile, JSON.stringify(note) + '\n'); } catch {}
          }
          metaChanged = true;
        }
        if (s.status === 'idle' && !s.hasActiveBucketCooldown()) {
          const desired = s.resolveSessionRouting();
          if (s.activeBilling && s.activeBilling !== desired.billing) {
            s.activeBilling = desired.billing;
            s.effectiveModel = desired.model;
            metaChanged = true;
          }
        }
        if (metaChanged) s.persistMeta();
      }
    } catch {}
  }
  // Keepers whose session is gone (archived while the bridge was down, or never saved).
  let dirs = [];
  try { dirs = fs.readdirSync(keepersDir); } catch {}
  for (const id of dirs) {
    if (sessions.get(id)?.link) continue;
    const dir = path.join(keepersDir, id);
    try { signalKeeperTree(JSON.parse(fs.readFileSync(path.join(dir, 'keeper.json'), 'utf8')), 'SIGTERM'); } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  }
  syncHybridSessionsWithLimits();
  for (const s of sessions.values()) {
    if (s.link || ['working', 'needs_approval'].includes(s.status)) continue;
    const desired = s.resolveSessionRouting();
    const billingChanged = Boolean(s.activeBilling && desired.billing !== s.activeBilling);
    const modelChanged = (s.effectiveModel ?? s.model ?? null) !== (desired.model ?? null);
    if (billingChanged || modelChanged) {
      if (s.activeBilling || desired.model !== s.model) s.activeBilling = desired.billing;
      s.effectiveModel = desired.model ?? s.model;
      s.subFallbackNotified = desired.reason === 'hybrid_sub_fallback';
      s.spilloverNotified = desired.billing === 'api';
      s.persistMeta();
    }
  }
}

// ---------- processes ----------

// The processes running as this user, for the app's Processes screen. Without root Android shows
// only our own uid's entries in /proc, which is exactly Termux's processes.
const CLK_TCK = 100; // USER_HZ, fixed on Linux and Android
const INTERPRETERS = new Set(['node', 'python', 'python3', 'bash', 'sh', 'zsh', 'perl', 'ruby']);
const SIGNALS = ['SIGTERM', 'SIGKILL', 'SIGSTOP', 'SIGCONT'];
const processLogsDir = path.join(stateDir, 'process-logs');
const cpuSamples = new Map(); // pid -> { ticks, at }

function isAgyRuntimeArgs(args) {
  if (!Array.isArray(args)) return false;
  if (args.includes('--input-format') && args.includes('stream-json')) return true;
  return args.some((a) => /(?:^|\/)(?:agy\.bin|termux-http-proxy|dns-proxy)$/.test(a));
}

/**
 * Returns true when a running keeper's output is fully read, already finished its previous turn
 * (empty or last JSON line is a result event), and AGY's transcript does not have an unanswered USER_INPUT.
 */
function keeperHasNoActiveTurn(keeperDir, convId) {
  try {
    if (fs.existsSync(path.join(keeperDir, 'exit.json'))) return false;
    const outFile = path.join(keeperDir, 'out');
    if (fs.existsSync(outFile)) {
      const stat = fs.statSync(outFile);
      const readOff = Number(readText(path.join(keeperDir, 'read'))) || 0;
      if (readOff < stat.size || Date.now() - stat.mtimeMs < 10_000) return false;
      if (stat.size > 0) {
        const readLen = Math.min(stat.size, 32768);
        const buf = Buffer.alloc(readLen);
        const fd = fs.openSync(outFile, 'r');
        fs.readSync(fd, buf, 0, readLen, stat.size - readLen);
        fs.closeSync(fd);
        const lastLine = buf.toString('utf8').split('\n').map((l) => l.trim()).filter(Boolean).at(-1);
        if (lastLine) {
          const parsed = JSON.parse(lastLine);
          const isAcpTurnDone = parsed.jsonrpc === '2.0' && parsed.result && typeof parsed.result === 'object' && 'stopReason' in parsed.result;
          if (parsed.event !== 'result' && parsed.type !== 'result' && !isAcpTurnDone) return false;
        }
      }
    }
    const transcript = findCliTranscript(convId);
    if (transcript && fs.existsSync(transcript)) {
      const tStat = fs.statSync(transcript);
      if (Date.now() - tStat.mtimeMs < 10_000) return false;
      if (tStat.size > 0) {
        const readLen = Math.min(tStat.size, 32768);
        const buf = Buffer.alloc(readLen);
        const fd = fs.openSync(transcript, 'r');
        fs.readSync(fd, buf, 0, readLen, tStat.size - readLen);
        fs.closeSync(fd);
        const lines = buf.toString('utf8').split('\n').filter((l) => l.includes('"type"'));
        for (let i = lines.length - 1; i >= 0; i--) {
          try {
            const r = JSON.parse(lines[i]);
            if (r.type === 'USER_INPUT') return false;
            if (r.type === 'PLANNER_RESPONSE') return r.status === 'DONE' || r.status === 'ERROR';
          } catch {}
        }
      }
    }
    if (readSwarmState(convId)?.summary?.active) return false;
    return true;
  } catch {
    return false;
  }
}

// /proc/uptime is off limits, so boot time comes from our own start time in clock ticks.
const bootWall = Date.now() - process.uptime() * 1000 - procStat(process.pid).start * 1000 / CLK_TCK;

/** A short name: the program, or interpreter plus script ("python3 render.py"), not the glibc/musl loader. */
function processName(args) {
  const base = (s) => (s ?? '').split('/').pop();
  let i = 0;
  if (/^ld-(linux|musl)/.test(base(args[0]))) i = args.findIndex((a, k) => k > 0 && !a.startsWith('-') && args[k - 1] !== '--library-path');
  const name = base(args[Math.max(i, 0)]).replace(/(-native|\.bin)$/, '');
  const script = args.slice(i + 1).find((a) => !a.startsWith('-'));
  return INTERPRETERS.has(name.replace(/[\d.]+$/, '')) && script && !script.includes(' ') ? `${name} ${base(script)}` : name;
}

function readEnviron(pid) {
  try { return fs.readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0').filter(Boolean); } catch { return []; }
}

/**
 * The executable a command line starts, or null. Programs that rename themselves (npm sets its
 * title to "npm run dev ...") no longer show a runnable command, so they can't be restarted.
 */
function resolveProgram(arg0, env) {
  const runnable = (f) => { try { fs.accessSync(f, fs.constants.X_OK); return fs.statSync(f).isFile(); } catch { return false; } };
  if (!arg0 || /\s/.test(arg0)) return null;
  if (arg0.includes('/')) return runnable(arg0) ? arg0 : null;
  for (const dir of (env.PATH ?? process.env.PATH ?? '').split(':')) {
    if (dir && runnable(path.join(dir, arg0))) return path.join(dir, arg0);
  }
  return null;
}

function envObject(pid) {
  return Object.fromEntries(readEnviron(pid).map((kv) => [kv.slice(0, kv.indexOf('=')), kv.slice(kv.indexOf('=') + 1)]));
}

function listProcesses() {
  const now = Date.now();
  const roles = new Map(); // pid -> { role, sid }
  const cliIdToSid = new Map();
  roles.set(process.pid, { role: 'bridge' });
  for (const s of sessions.values()) {
    if (s.cliSessionId) cliIdToSid.set(s.cliSessionId, s.id);
    const info = s.link?.info;
    if (info?.pid) roles.set(info.pid, { role: 'keeper', sid: s.id });
    if (info?.claudePid) roles.set(info.claudePid, { role: 'claude', sid: s.id });
  }
  const list = [];
  for (const entry of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(entry)) continue;
    const pid = Number(entry);
    try {
      const args = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').filter(Boolean);
      if (!args.length) continue; // kernel threads
      const st = procStat(pid);
      let cwd = null;
      try { cwd = fs.readlinkSync(`/proc/${pid}/cwd`); } catch {}
      const rss = Number(fs.readFileSync(`/proc/${pid}/status`, 'utf8').match(/VmRSS:\s+(\d+)/)?.[1] ?? 0);
      const prev = cpuSamples.get(pid);
      const cpu = prev && now > prev.at ? Math.max(0, ((st.ticks - prev.ticks) / CLK_TCK) / ((now - prev.at) / 1000) * 100) : null;
      cpuSamples.set(pid, { ticks: st.ticks, at: now });
      const env = envObject(pid);
      const sid = env.AGY_SESSION_ID ?? env.CLAUDE_CODE_SESSION_ID ?? (env.ANTIGRAVITY_CONVERSATION_ID ? cliIdToSid.get(env.ANTIGRAVITY_CONVERSATION_ID) : null) ?? null;
      list.push({
        pid, ppid: st.ppid, name: processName(args), args, cwd, state: st.state,
        startedAt: Math.round(bootWall + st.start * 1000 / CLK_TCK), cpuSeconds: st.ticks / CLK_TCK, cpu, rssKb: rss,
        envSid: sid, runnable: !!resolveProgram(args[0], env), ...(roles.get(pid) ?? {}),
      });
    } catch {} // gone meanwhile
  }
  // Everything agy started belongs to its task: by parentage, or by the session id put in each
  // command's environment (which detached nohup/setsid jobs keep).
  const byPid = new Map(list.map((p) => [p.pid, p]));
  for (const p of list) {
    if (p.role) continue;
    const parent = byPid.get(p.ppid);
    if (parent?.role === 'claude' && isAgyRuntimeArgs(p.args)) {
      p.role = 'claude';
      p.sid = parent.sid;
    }
  }
  for (const p of list) {
    if (p.role) continue;
    for (let q = byPid.get(p.ppid), n = 0; q && n < 50; q = byPid.get(q.ppid), n++) {
      if (q.role === 'claude') { p.role = 'job'; p.sid = q.sid; break; }
    }
    if (!p.role && p.envSid && sessions.has(p.envSid)) { p.role = 'job'; p.sid = p.envSid; p.detached = true; }
    p.role ??= 'other';
  }
  for (const p of list) {
    delete p.envSid;
    p.restartable = p.runnable && (p.role === 'job' || p.role === 'other');
    delete p.runnable;
  }
  for (const pid of cpuSamples.keys()) if (!byPid.has(pid)) cpuSamples.delete(pid);
  return list.sort((a, b) => a.startedAt - b.startedAt);
}

function ownProcess(pid) {
  const p = listProcesses().find((x) => x.pid === pid);
  if (!p) throw new Error('No such process (it may have ended).');
  return p;
}

function signalProcess(pid, signal) {
  if (!SIGNALS.includes(signal)) throw new Error(`Unknown signal: ${signal}`);
  const p = ownProcess(pid);
  if (p.role === 'bridge') throw new Error("That's the bridge itself.");
  process.kill(pid, signal);
}

/** Stops a process and runs its command again in the same folder and environment; returns the new pid. */
async function restartProcess(pid) {
  const p = ownProcess(pid);
  if (['bridge', 'keeper', 'claude'].includes(p.role)) throw new Error("Restart a task's AGY process by stopping the task and sending it a message.");
  const env = envObject(pid);
  // Checked before anything is stopped, so a restart that can't work leaves the process running.
  const program = resolveProgram(p.args[0], env);
  if (!program) throw new Error(`Can't restart ${p.name}: it renamed itself, so its original command isn't known. Stop it and start it again from its task.`);
  const gone = () => { try { return procStat(pid).state === 'Z'; } catch { return true; } };
  try { process.kill(pid, 'SIGCONT'); process.kill(pid, 'SIGTERM'); } catch {}
  for (let i = 0; i < 50 && !gone(); i++) await new Promise((r) => setTimeout(r, 100));
  if (!gone()) { try { process.kill(pid, 'SIGKILL'); } catch {} }
  fs.mkdirSync(processLogsDir, { recursive: true, mode: 0o700 });
  const log = path.join(processLogsDir, `${p.name.replace(/[^\w.-]+/g, '_')}-${Date.now()}.log`);
  const fd = fs.openSync(log, 'a', 0o600);
  const child = spawn(program, p.args.slice(1), { argv0: p.args[0], cwd: p.cwd ?? os.homedir(), env, detached: true, stdio: ['ignore', fd, fd] });
  fs.closeSync(fd);
  await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
  child.unref();
  return { pid: child.pid, log };
}

// ---------- terminal ----------

// A shell in the Debian chroot for the app's Terminal screen. It runs in a pseudo-terminal (ptyhost.py)
// and outlives the screen: closing the screen detaches, and reopening replays recent output.
const TERM_BUFFER = 256 * 1024;
/** @type {Map<string, Terminal>} */
const terminals = new Map();

/** A login shell in the Debian chroot: bash itself for the chroot's bridge, else through ccm-chroot. */
function chrootShell() {
  if (process.env.CCM_TERM_SHELL) return process.env.CCM_TERM_SHELL.split(' ');
  if (fs.existsSync('/etc/debian_version') && !process.execPath.includes('/com.termux/')) return ['bash', '-l'];
  if (!fs.existsSync('/data/ccm/ccm-chroot')) throw new Error("The Debian chroot isn't installed. Set it up with: sh chroot/ccm-chroot install");
  return [process.env.CCM_SU ?? 'su', '-c', `sh ${path.join(path.dirname(ptyPy), '..', 'chroot', 'ccm-chroot')} shell`];
}

// Sign-in pages opened with $BROWSER / xdg-open pass the link to the bridge instead, which sends it to the app to open.
const shBin = ['/bin/sh', '/system/bin/sh'].find((p) => fs.existsSync(p));
const openUrlSh = path.join(stateDir, 'open-url.sh');
fs.writeFileSync(openUrlSh, `#!${shBin}
printf '%s\\n' "$1" > "$CCM_OPEN_URL.tmp" && mv "$CCM_OPEN_URL.tmp" "$CCM_OPEN_URL"
`, { mode: 0o755 });

/** True only when the OAuth URL redirects back to a loopback server on the bridge machine (no manual code paste). */
function isLocalRedirectUrl(url) {
  try {
    const parsed = new URL(url);
    const redirectUri = parsed.searchParams.get('redirect_uri') || '';
    return /^https?:\/\/(localhost|127\.0\.0\.1)(:|\/|$)/i.test(redirectUri);
  } catch {
    return false;
  }
}

class Terminal {
  /** kind 'shell' is the Debian terminal; 'login' runs `agy` interactive login where this bridge runs AGY. */
  constructor(cols, rows, kind = 'shell') {
    this.id = randomUUID();
    this.kind = kind;
    this.chunks = [];
    this.size = 0;
    this.clients = new Set();
    this.links = []; // sign-in pages for the app to open, as {url, local}
    this.loginHomeDir = null;
    this.loginAgyDir = null;
    this.loginTokenSeenAt = 0;
    this.loginCompleted = false;
    this.oauthMethodSelected = false;
    this.loginPlainTail = '';
    this.loginRawTail = '';
    const geminiApiKey = kind !== 'login' && isGeminiApiActive() ? getGeminiApiKey() : null;
    const noProxy = [process.env.NO_PROXY, '127.0.0.1', 'localhost'].filter(Boolean).join(',');
    const env = {
      ...process.env,
      TERM: 'xterm-256color',
      COLORTERM: 'truecolor',
      AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
      ...(process.env.CCM_AGY_DIR ? { ANTIGRAVITY_APP_DATA_DIR: agyDataDir } : {}),
    };
    if (geminiApiKey) {
      env.GEMINI_API_KEY = geminiApiKey;
      if (carbonGatewayUrl) {
        env.AGY_LLM_GATEWAY_URL = carbonGatewayUrl;
        env.GOOGLE_GEMINI_BASE_URL = carbonGatewayUrl;
        env.NO_PROXY = noProxy;
        env.no_proxy = noProxy;
      }
    } else {
      delete env.GEMINI_API_KEY;
    }
    let command = chrootShell;
    if (kind === 'login') {
      const legacyLogin = process.env.CCM_LEGACY_PROTO === '1';
      command = () => legacyLogin ? [claudeBin, 'auth', 'login'] : [claudeBin];
      this.urlFile = path.join(stateDir, `login-${this.id}.url`);
      for (const k of [
        'GEMINI_API_KEY', 'AGY_ADC_AUTH', 'GOOGLE_APPLICATION_CREDENTIALS',
        'AGY_LLM_GATEWAY_URL', 'GOOGLE_GEMINI_BASE_URL',
        'ANTIGRAVITY_LS_ADDRESS', 'ANTIGRAVITY_CSRF_TOKEN', 'ANTIGRAVITY_AGENT',
        'AGY_SESSION_ID', 'ANTIGRAVITY_CONVERSATION_ID', 'ANTIGRAVITY_SOURCE_METADATA',
      ]) {
        delete env[k];
      }
      if (!legacyLogin) {
        // Run AGY login in an isolated staging HOME so an existing antigravity-oauth-token neither
        // skips OAuth into an idle chat TUI nor gets wiped if the user cancels before finishing.
        this.loginHomeDir = path.join(stateDir, `login-home-${this.id}`);
        this.loginAgyDir = path.join(this.loginHomeDir, '.gemini', 'antigravity-cli');
        const loginBinDir = path.join(this.loginHomeDir, 'bin');
        fs.mkdirSync(this.loginAgyDir, { recursive: true, mode: 0o700 });
        fs.mkdirSync(loginBinDir, { recursive: true, mode: 0o700 });
        for (const opener of ['xdg-open', 'termux-open-url']) {
          fs.writeFileSync(path.join(loginBinDir, opener), `#!${shBin}\nexec "${openUrlSh}" "$@"\n`, { mode: 0o755 });
        }
        const proxyTokenFile = process.env.TERMUX_PROXY_TOKEN_FILE || path.join(os.homedir(), '.config', 'termux-http-proxy', 'token');
        const envPass = [process.env.AGY_ENV_PASS, 'BROWSER', 'CCM_OPEN_URL', 'DISPLAY', 'TERMUX_PROXY_TOKEN_FILE'].filter(Boolean).join(' ');
        Object.assign(env, {
          HOME: this.loginHomeDir,
          ANTIGRAVITY_APP_DATA_DIR: this.loginAgyDir,
          CCM_AGY_DIR: this.loginAgyDir,
          TERMUX_PROXY_TOKEN_FILE: proxyTokenFile,
          DISPLAY: process.env.DISPLAY || ':0',
          BROWSER: openUrlSh,
          CCM_OPEN_URL: this.urlFile,
          PATH: `${loginBinDir}:${env.PATH ?? ''}`,
          AGY_ENV_PASS: envPass,
        });
      } else {
        const envPass = [process.env.AGY_ENV_PASS, 'BROWSER', 'CCM_OPEN_URL'].filter(Boolean).join(' ');
        Object.assign(env, { BROWSER: openUrlSh, CCM_OPEN_URL: this.urlFile, AGY_ENV_PASS: envPass });
      }
      this.urlCheck = setInterval(() => this.checkLink(), 100);
    }
    applyProxyEnv(env, { requireLoopbackBypass: Boolean(geminiApiKey && carbonGatewayUrl) });
    this.proc = spawn('python3', [ptyPy, String(cols), String(rows), ...command()], {
      cwd: os.homedir(), env, stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
    });
    for (const s of [this.proc.stdin, this.proc.stdio[3]]) s.on('error', () => {});
    this.proc.stdout.on('data', (d) => this.output(d));
    this.proc.stderr.on('data', (d) => this.output(d));
    this.proc.on('error', (e) => this.output(Buffer.from(`\r\nCan't start the terminal: ${e.message}\r\n`)));
    this.proc.on('close', (code) => {
      clearInterval(this.urlCheck);
      clearTimeout(this.selectTimer);
      this.promoteLoginToken(true);
      if (this.urlFile) fs.rm(this.urlFile, { force: true }, () => {});
      if (this.loginHomeDir) fs.rm(this.loginHomeDir, { recursive: true, force: true }, () => {});
      terminals.delete(this.id);
      const exitCode = this.loginCompleted ? 0 : code;
      for (const c of this.clients) c.send({ ev: 'term_exit', id: this.id, code: exitCode });
    });
    terminals.set(this.id, this);
  }

  /** Promotes a newly written staging OAuth token into agyDataDir and finishes the login terminal. */
  promoteLoginToken(closing = false) {
    if (!this.loginAgyDir || this.loginCompleted) return false;
    const stagedPath = path.join(this.loginAgyDir, 'antigravity-oauth-token');
    if (!fs.existsSync(stagedPath)) return false;
    let raw, parsed;
    try {
      raw = fs.readFileSync(stagedPath, 'utf8');
      parsed = JSON.parse(raw);
    } catch {
      return false;
    }
    const valid = Boolean(
      parsed?.token?.access_token || parsed?.token?.refresh_token ||
      parsed?.access_token || parsed?.refresh_token
    );
    if (!valid) return false;
    if (!closing) {
      if (!this.loginTokenSeenAt) {
        this.loginTokenSeenAt = Date.now();
        return false; // wait one poll cycle so follow-up metadata writes settle
      }
      if (Date.now() - this.loginTokenSeenAt < 300) return false;
    }
    try {
      fs.mkdirSync(agyDataDir, { recursive: true, mode: 0o700 });
      const destPath = path.join(agyDataDir, 'antigravity-oauth-token');
      const tmpPath = `${destPath}.tmp-${process.pid}`;
      fs.writeFileSync(tmpPath, raw.endsWith('\n') ? raw : raw + '\n', { mode: 0o600 });
      fs.renameSync(tmpPath, destPath);
    } catch {
      return false;
    }
    this.loginCompleted = true;
    clearOAuthRenewalError(false, Date.now());
    for (const sess of sessions.values()) {
      sess.hydrogenSubUnsupported = false;
      sess.authRetryCount = 0;
      sess.restartProcessForNextTurn();
      if (sess.status === 'idle' && !sess.spilloverNotified && !sess.hasActiveBucketCooldown()) {
        const desired = sess.resolveSessionRouting();
        sess.activeBilling = desired.billing;
        sess.effectiveModel = desired.model;
        sess.persistMeta();
        broadcast({ ev: 'session', session: sess.summary() });
      }
    }
    broadcastAuthStatus().catch(() => {});
    refreshAgyLimits(true).catch(() => {});
    refreshAgyModels(true).catch(() => {});
    if (!closing) this.close();
    return true;
  }

  /** The page $BROWSER / xdg-open was asked to open, plus login token completion check. */
  checkLink() {
    this.promoteLoginToken(false);
    let url;
    try { url = fs.readFileSync(this.urlFile, 'utf8').trim(); } catch { return; }
    fs.rmSync(this.urlFile, { force: true });
    if (/^https:\/\//.test(url)) this.link(url, isLocalRedirectUrl(url));
  }

  /** local: the sign-in only finishes in a browser on this machine; otherwise it shows a code to paste. */
  link(url, local) {
    if (url.includes('accounts.google.com/') && url.includes('oauth') && !url.includes('state=')) return;
    if (this.links.some((l) => l.url === url)) return;
    this.links.push({ url, local });
    for (const c of this.clients) c.send({ ev: 'term_link', id: this.id, url, local });
  }

  output(data) {
    if (this.kind === 'login') {
      const str = data.toString();
      this.loginRawTail = (this.loginRawTail + str).slice(-8192);
      for (const m of this.loginRawTail.matchAll(/\x1b\]8;[^;\x07\x1b]*;(https:\/\/[^\x07\x1b]+)(?:\x07|\x1b\\)/g)) {
        this.link(m[1], isLocalRedirectUrl(m[1]));
      }
      for (const m of str.matchAll(/(https:\/\/accounts\.google\.com\/[^\s\x00-\x1f"']+)/g)) {
        if (m[1].includes('client_id=') && m[1].includes('state=')) {
          this.link(m[1], isLocalRedirectUrl(m[1]));
        }
      }
      if (!this.oauthMethodSelected) {
        const plain = str.replace(/\x1b\][^\x07]*\x07|\x1b\[[0-9;?]*[a-zA-Z>]/g, '');
        this.loginPlainTail = (this.loginPlainTail + plain).slice(-1024);
        if (this.loginPlainTail.includes('Select login method')) {
          this.oauthMethodSelected = true;
          this.selectTimer = setTimeout(() => {
            try { this.proc.stdin.write('\r'); } catch {}
          }, 80);
        }
      }
    }
    this.chunks.push(data);
    this.size += data.length;
    while (this.size > TERM_BUFFER && this.chunks.length > 1) this.size -= this.chunks.shift().length;
    const msg = { ev: 'term_output', id: this.id, data: data.toString('base64') };
    for (const c of this.clients) c.send(msg);
  }

  replay() { return Buffer.concat(this.chunks).toString('base64'); }
  write(base64) { this.proc.stdin.write(Buffer.from(String(base64 ?? ''), 'base64')); }
  resize(cols, rows) {
    if (cols > 0 && rows > 0) this.proc.stdio[3].write(`${Math.min(cols, 1000)} ${Math.min(rows, 1000)}\n`);
  }
  close() { this.proc.kill('SIGTERM'); } // ptyhost signals the terminal process group
}

function terminalFor(id) {
  const term = terminals.get(String(id ?? ''));
  if (!term) throw new Error('That terminal has ended.');
  return term;
}

/**
 * Keeps the Gemini API key isolated in `stateDir/gemini-api-key` and clears `gemini-api-key`,
 * `geminiApiKey`, and `modelProvider` from `agyDataDir`. Otherwise `~/.local/bin/agy` auto-exports
 * `GEMINI_API_KEY` on Google Subscription turns, and `"modelProvider": "gemini"` causes `agy.bin`
 * to skip `AGY_LLM_GATEWAY_URL` (breaking Gemini 4 Hydrogen / Carbon resolution).
 */
function isolateAgyApiKeyFiles() {
  if (process.env.CCM_LEGACY_PROTO === '1') return;
  const stateKeyFile = path.join(stateDir, 'gemini-api-key');
  const agyKeyFile = path.join(agyDataDir, 'gemini-api-key');
  const settingsFile = path.join(agyDataDir, 'settings.json');
  const providerFile = path.join(stateDir, 'auth-provider');

  let migratedKey = null;
  if (!fs.existsSync(stateKeyFile)) {
    if (fs.existsSync(agyKeyFile)) {
      try {
        const k = fs.readFileSync(agyKeyFile, 'utf8').trim();
        if (k) migratedKey = k;
      } catch {}
    }
    if (!migratedKey && fs.existsSync(settingsFile)) {
      try {
        const s = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
        if (typeof s?.geminiApiKey === 'string' && s.geminiApiKey.trim()) {
          migratedKey = s.geminiApiKey.trim();
        }
      } catch {}
    }
    if (migratedKey) {
      try {
        fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
        fs.writeFileSync(stateKeyFile, migratedKey + '\n', { mode: 0o600 });
      } catch {}
    }
  }

  if (fs.existsSync(agyKeyFile)) {
    try { fs.rmSync(agyKeyFile, { force: true }); } catch {}
  }

  if (fs.existsSync(settingsFile)) {
    try {
      const s = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
      if (s && typeof s === 'object') {
        if (!fs.existsSync(providerFile) && s.modelProvider === 'gemini') {
          try {
            fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
            fs.writeFileSync(providerFile, 'gemini\n', { mode: 0o600 });
          } catch {}
        }
        if ('geminiApiKey' in s || 'modelProvider' in s) {
          delete s.geminiApiKey;
          delete s.modelProvider;
          fs.writeFileSync(settingsFile, JSON.stringify(s, null, 2) + '\n', { mode: 0o600 });
        }
      }
    } catch {}
  }
}

/** Reads the stored or configured Gemini API key if present. */
function getGeminiApiKey() {
  if (process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY.trim()) {
    return process.env.GEMINI_API_KEY.trim();
  }
  const candidates = [
    path.join(stateDir, 'gemini-api-key'),
    path.join(agyDataDir, 'gemini-api-key'),
  ];
  for (const f of candidates) {
    if (fs.existsSync(f)) {
      try {
        const k = fs.readFileSync(f, 'utf8').trim();
        if (k) return k;
      } catch {}
    }
  }
  const settingsFile = path.join(agyDataDir, 'settings.json');
  if (fs.existsSync(settingsFile)) {
    try {
      const s = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
      if (s.geminiApiKey && typeof s.geminiApiKey === 'string') return s.geminiApiKey.trim();
    } catch {}
  }
  return null;
}

function maskGeminiKey(key) {
  if (!key) return null;
  return key.length > 8 ? `${key.slice(0, 4)}...${key.slice(-4)}` : 'Key configured';
}

const oauthRenewalState = {
  timer: null,
  promise: null,
  lastRenewedAt: 0,
  lastAttemptAt: 0,
  failCount: 0,
  backoffUntil: 0,
  needsRelogin: false,
  lastError: null,
  failedAt: 0,
  failedAccessToken: null,
  failedExpiryMs: 0,
};

/** Whether background & on-error Google OAuth login auto-renewal is enabled (default true). */
function isAutoRenewEnabled() {
  if (process.env.CCM_AUTO_RENEW === '0') return false;
  const f = path.join(stateDir, 'auto-renew');
  if (fs.existsSync(f)) {
    try {
      const v = fs.readFileSync(f, 'utf8').trim().toLowerCase();
      if (v === '0' || v === 'false' || v === 'off') return false;
      if (v === '1' || v === 'true' || v === 'on') return true;
    } catch {}
  }
  return true;
}

/** Persists whether Google OAuth auto-renewal is enabled and updates the renewal timer. */
function setAutoRenewEnabled(on) {
  const f = path.join(stateDir, 'auto-renew');
  try {
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(f, (on ? '1' : '0') + '\n', { mode: 0o600 });
  } catch {}
  if (on) {
    scheduleOAuthRenewal();
  } else if (oauthRenewalState.timer) {
    clearTimeout(oauthRenewalState.timer);
    oauthRenewalState.timer = null;
  }
}

function isAuthFailureText(text) {
  return /\bUNAUTHENTICATED\b|\bHTTP\s*401\b|\bcode\s*401\b|invalid authentication credentials|authentication required|authentication failed(?:\s+or\s+timed\s+out)?|You are not logged into Antigravity|\binvalid_grant\b|token has been expired or revoked|oauth2:\s*(?:token expired|cannot fetch token)|Eligibility check failed:.*(?:oauth2|userinfo|401|unauthenticated|unexpected EOF|EOF)/i.test(String(text ?? ''));
}

function isPermanentOAuthFailureText(text) {
  return /\binvalid_grant\b|token has been expired or revoked|invalid_client|unauthorized_client|No Google OAuth refresh token|missing refresh token/i.test(String(text ?? ''));
}

/** Clears stale OAuth renewal errors / needsRelogin flags once valid auth is confirmed. */
function clearOAuthRenewalError(shouldBroadcast = false, renewedAt = 0) {
  const hadIssue = Boolean(oauthRenewalState.needsRelogin || oauthRenewalState.lastError || oauthRenewalState.failCount > 0);
  if (renewedAt > 0 && renewedAt > oauthRenewalState.lastRenewedAt) {
    oauthRenewalState.lastRenewedAt = Math.round(renewedAt);
  }
  oauthRenewalState.failCount = 0;
  oauthRenewalState.backoffUntil = 0;
  oauthRenewalState.needsRelogin = false;
  oauthRenewalState.lastError = null;
  oauthRenewalState.failedAt = 0;
  oauthRenewalState.failedAccessToken = null;
  oauthRenewalState.failedExpiryMs = 0;
  scheduleOAuthRenewal();
  if (hadIssue && shouldBroadcast) {
    broadcastAuthStatus().catch(() => {});
  }
}

/** Clears needsRelogin/lastError automatically if antigravity-oauth-token on disk was refreshed externally. */
function syncOAuthStateWithDisk(rec) {
  if (!rec?.loggedIn) return;
  if (!oauthRenewalState.needsRelogin && !oauthRenewalState.lastError) return;
  const now = Date.now();
  const diskTokenChanged = Boolean(rec.accessToken && oauthRenewalState.failedAccessToken && rec.accessToken !== oauthRenewalState.failedAccessToken);
  const diskExpiryExtended = Boolean(rec.expiryMs && rec.expiryMs > now && (!oauthRenewalState.failedExpiryMs || rec.expiryMs > oauthRenewalState.failedExpiryMs));
  const diskUpdatedAfterFail = Boolean(rec.mtimeMs && oauthRenewalState.failedAt && rec.mtimeMs > oauthRenewalState.failedAt + 500 && (!rec.expiryMs || rec.expiryMs > now));
  if (diskTokenChanged || diskExpiryExtended || diskUpdatedAfterFail) {
    clearOAuthRenewalError(false, rec.mtimeMs || now);
  }
}

/** Reads raw OAuth token record from agyDataDir; internal only (contains secret tokens). */
function readGoogleOAuthTokenRecord() {
  const tokenPath = path.join(agyDataDir, 'antigravity-oauth-token');
  if (!fs.existsSync(tokenPath) || process.env.CCM_LEGACY_PROTO === '1') return null;
  try {
    const stat = fs.statSync(tokenPath);
    const raw = fs.readFileSync(tokenPath, 'utf8');
    const data = JSON.parse(raw);
    const isNested = Boolean(data?.token && typeof data.token === 'object');
    const tok = isNested ? data.token : data;
    const accessToken = typeof tok?.access_token === 'string' && tok.access_token ? tok.access_token : null;
    const refreshToken = typeof tok?.refresh_token === 'string' && tok.refresh_token ? tok.refresh_token : null;
    const loggedIn = Boolean(accessToken || refreshToken);
    const rawExpiry = tok?.expiry ?? tok?.expiry_date ?? data?.expiry ?? data?.expiry_date ?? null;
    let expiryMs = null;
    if (typeof rawExpiry === 'number' && Number.isFinite(rawExpiry) && rawExpiry > 0) {
      expiryMs = rawExpiry > 1e12 ? rawExpiry : rawExpiry * 1000;
    } else if (typeof rawExpiry === 'string' && rawExpiry.trim()) {
      const parsed = Date.parse(rawExpiry.trim());
      if (Number.isFinite(parsed) && parsed > 0) expiryMs = parsed;
    }
    const clientId = (typeof tok?.client_id === 'string' && tok.client_id.trim())
      || (typeof data?.client_id === 'string' && data.client_id.trim())
      || null;
    const clientSecret = (typeof tok?.client_secret === 'string' && tok.client_secret.trim())
      || (typeof data?.client_secret === 'string' && data.client_secret.trim())
      || null;
    let email = typeof data?.id_token_email === 'string' && data.id_token_email.trim()
      ? data.id_token_email.trim()
      : (typeof data?.email === 'string' && data.email.trim() ? data.email.trim() : null);
    let orgName = null;
    const rawIdToken = typeof data?.id_token === 'string' ? data.id_token : (typeof tok?.id_token === 'string' ? tok.id_token : null);
    if (rawIdToken) {
      const parts = rawIdToken.split('.');
      if (parts.length >= 2) {
        const claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
        email = email ?? claims.email ?? null;
        orgName = claims.hd ?? claims.name ?? null;
      }
    }
    const now = Date.now();
    return {
      raw,
      mtimeMs: stat.mtimeMs,
      data,
      tok,
      isNested,
      accessToken,
      refreshToken,
      hasRefreshToken: Boolean(refreshToken),
      loggedIn,
      expiryMs,
      expiresAt: expiryMs ?? 0,
      expired: Boolean(expiryMs && expiryMs <= now),
      expiringSoon: Boolean(expiryMs && expiryMs - now <= OAUTH_RENEW_LEAD_MS),
      clientId,
      clientSecret,
      authMethod: data?.auth_method || 'google-oauth',
      email,
      orgName,
    };
  } catch {
    return null;
  }
}

/** Public-safe metadata for the stored Google OAuth login (never exposes access or refresh tokens). */
function readGoogleOAuthInfo() {
  const rec = readGoogleOAuthTokenRecord();
  if (!rec) return null;
  syncOAuthStateWithDisk(rec);
  return {
    loggedIn: rec.loggedIn,
    hasRefreshToken: rec.hasRefreshToken,
    authMethod: rec.authMethod,
    email: rec.email,
    orgName: rec.orgName,
    expiryMs: rec.expiryMs,
    expiresAt: rec.expiresAt,
    expired: rec.expired,
    expiringSoon: rec.expiringSoon,
  };
}

/** True when a valid Google OAuth token file is present for AGY subscription turns. */
function hasGoogleOAuthToken() {
  return Boolean(readGoogleOAuthInfo()?.loggedIn);
}

function writeOAuthTokenAtomic(tokenPath, obj) {
  const tmpPath = `${tokenPath}.tmp-${process.pid}`;
  fs.writeFileSync(tmpPath, JSON.stringify(obj, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmpPath, tokenPath);
}

async function broadcastAuthStatus() {
  if (!clients.size) return;
  const auth = await authStatus();
  broadcast({ ev: 'auth', auth });
}

function onOAuthRenewSucceeded() {
  clearOAuthRenewalError(false, Date.now());
  for (const sess of sessions.values()) {
    sess.hydrogenSubUnsupported = false;
    if (sess.link && sess.activeBilling !== 'api') {
      sess.restartProcessForNextTurn();
    }
  }
}

/**
 * Renews the stored Google OAuth token using either an explicit OAuth token endpoint (when
 * client_id / CCM_OAUTH_TOKEN_URL is configured) or AGY CLI's silent keyring refresh.
 */
function renewGoogleOAuth({ force = false, reason = 'scheduled' } = {}) {
  if (process.env.CCM_LEGACY_PROTO === '1') {
    return Promise.resolve({ ok: false, error: 'Legacy protocol mode' });
  }
  if (oauthRenewalState.promise) return oauthRenewalState.promise;

  const p = (async () => {
    const rec = readGoogleOAuthTokenRecord();
    if (!rec || !rec.hasRefreshToken) {
      if (force) {
        oauthRenewalState.needsRelogin = true;
        oauthRenewalState.lastError = 'No Google OAuth refresh token found.';
        await broadcastAuthStatus();
      }
      return { ok: false, needsRelogin: oauthRenewalState.needsRelogin, error: oauthRenewalState.lastError || 'Not signed in with Google' };
    }
    const now = Date.now();
    if (!force) {
      if (!isAutoRenewEnabled() || isGeminiApiActive() || oauthRenewalState.needsRelogin || now < oauthRenewalState.backoffUntil) {
        return { ok: false, skipped: true };
      }
      if (!rec.expiryMs || rec.expiryMs - now > OAUTH_RENEW_LEAD_MS) {
        return { ok: true, skipped: true };
      }
    }

    oauthRenewalState.lastAttemptAt = now;
    const tokenPath = path.join(agyDataDir, 'antigravity-oauth-token');
    const directUrl = process.env.CCM_OAUTH_TOKEN_URL || '';
    const clientId = rec.clientId || process.env.CCM_OAUTH_CLIENT_ID || '';
    const clientSecret = rec.clientSecret || process.env.CCM_OAUTH_CLIENT_SECRET || '';

    // Fast path: direct OAuth refresh_token exchange when client_id or test endpoint is provided.
    if (directUrl || clientId) {
      try {
        const body = new URLSearchParams({
          grant_type: 'refresh_token',
          refresh_token: rec.refreshToken,
          ...(clientId ? { client_id: clientId } : {}),
          ...(clientSecret ? { client_secret: clientSecret } : {}),
        });
        const res = await fetch(directUrl || 'https://oauth2.googleapis.com/token', {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: body.toString(),
          signal: AbortSignal.timeout(10_000),
        });
        const json = await res.json().catch(() => ({}));
        if (res.ok && typeof json.access_token === 'string' && json.access_token) {
          const cloned = JSON.parse(rec.raw);
          const targetTok = cloned?.token && typeof cloned.token === 'object' ? cloned.token : cloned;
          const expiresIn = Math.max(60, Number(json.expires_in) || 3599);
          targetTok.access_token = json.access_token;
          targetTok.token_type = json.token_type || targetTok.token_type || 'Bearer';
          targetTok.expires_in = expiresIn;
          targetTok.expiry = new Date(Date.now() + expiresIn * 1000).toISOString();
          if (typeof json.refresh_token === 'string' && json.refresh_token) targetTok.refresh_token = json.refresh_token;
          if (typeof json.id_token === 'string' && json.id_token) cloned.id_token = json.id_token;
          writeOAuthTokenAtomic(tokenPath, cloned);
          onOAuthRenewSucceeded();
          const auth = await authStatus();
          broadcast({ ev: 'auth', auth });
          return { ok: true, auth, reason };
        }
        const errCode = String(json.error || '');
        const errDesc = String(json.error_description || json.error || `HTTP ${res.status}`);
        const permanent = errCode === 'invalid_grant' || res.status === 400 || res.status === 401;
        oauthRenewalState.failCount += 1;
        oauthRenewalState.backoffUntil = Date.now() + Math.min(5 * 60_000, 15_000 * (2 ** (oauthRenewalState.failCount - 1)));
        oauthRenewalState.needsRelogin = permanent;
        oauthRenewalState.lastError = errDesc.slice(0, 200);
        oauthRenewalState.failedAt = Date.now();
        oauthRenewalState.failedAccessToken = rec.accessToken;
        oauthRenewalState.failedExpiryMs = rec.expiryMs ?? 0;
        await broadcastAuthStatus();
        return { ok: false, needsRelogin: permanent, error: oauthRenewalState.lastError };
      } catch (e) {
        oauthRenewalState.failCount += 1;
        oauthRenewalState.backoffUntil = Date.now() + Math.min(5 * 60_000, 15_000 * (2 ** (oauthRenewalState.failCount - 1)));
        oauthRenewalState.lastError = String(e?.message || e || 'OAuth refresh failed').slice(0, 200);
        oauthRenewalState.failedAt = Date.now();
        oauthRenewalState.failedAccessToken = rec.accessToken;
        oauthRenewalState.failedExpiryMs = rec.expiryMs ?? 0;
        await broadcastAuthStatus();
        return { ok: false, needsRelogin: false, error: oauthRenewalState.lastError };
      }
    }

    // Standard path: use AGY CLI's own OAuth client by triggering silent keyring refresh.
    const oldAccessToken = rec.accessToken;
    const oldExpiryMs = rec.expiryMs;
    const rawBackup = rec.raw;
    const shouldBackdate = Boolean(force || (oldExpiryMs && oldExpiryMs - Date.now() > 15_000));
    if (shouldBackdate) {
      try {
        const backdatedObj = JSON.parse(rawBackup);
        const targetTok = backdatedObj?.token && typeof backdatedObj.token === 'object' ? backdatedObj.token : backdatedObj;
        targetTok.expiry = '1970-01-01T00:00:00Z';
        writeOAuthTokenAtomic(tokenPath, backdatedObj);
      } catch {}
    }

    const env = {
      ...process.env,
      AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
      ...(process.env.CCM_AGY_DIR ? { ANTIGRAVITY_APP_DATA_DIR: agyDataDir } : {}),
    };
    delete env.AGY_ADC_AUTH;
    delete env.GEMINI_API_KEY;
    delete env.AGY_LLM_GATEWAY_URL;
    delete env.GOOGLE_GEMINI_BASE_URL;
    applyProxyEnv(env);

    const renewLogFile = path.join(stateDir, `oauth-renew-${process.pid}-${Date.now()}.log`);
    const cliRes = await new Promise((resolve) => {
      execFile(claudeBin, ['-p', '/usage', '--output-format', 'json', '--log-file', renewLogFile], { timeout: 25_000, env }, (err, stdout, stderr) => {
        resolve({ err, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
      });
    });
    let cliLogText = '';
    try { cliLogText = fs.readFileSync(renewLogFile, 'utf8'); } catch {}
    try { fs.rmSync(renewLogFile, { force: true }); } catch {}

    if (!cliRes.err && cliRes.stdout) {
      try { parseAgyLimitsOutput(JSON.parse(cliRes.stdout)); } catch {}
    }

    const after = readGoogleOAuthTokenRecord();
    const refreshed = Boolean(
      after?.accessToken && (
        after.accessToken !== oldAccessToken ||
        (after.expiryMs && after.expiryMs > Math.max(Date.now() + 60_000, (oldExpiryMs ?? 0) + 60_000))
      ),
    );
    if (refreshed) {
      onOAuthRenewSucceeded();
      const auth = await authStatus();
      broadcast({ ev: 'auth', auth });
      return { ok: true, auth, reason };
    }

    // Restore original token file if AGY did not write a fresh expiry (never leave 1970-01-01 on disk).
    if (shouldBackdate && (!after?.expiryMs || after.expiryMs <= 60_000)) {
      try {
        const tmpPath = `${tokenPath}.tmp-${process.pid}`;
        fs.writeFileSync(tmpPath, rawBackup.endsWith('\n') ? rawBackup : rawBackup + '\n', { mode: 0o600 });
        fs.renameSync(tmpPath, tokenPath);
      } catch {}
    }

    const combined = `${cliRes.err?.message ?? ''}\n${cliRes.stderr}\n${cliRes.stdout}\n${cliLogText}`;
    const networkErr = /token (?:refresh|validation) failed due to network error|proxyconnect|connection refused|unexpected eof|\beof\b|econnreset|econnrefused|enotfound|etimedout|tls handshake timeout|client conn could not be established|deadline exceeded|header timeout|network is unreachable|no such host|dial tcp/i.test(combined);
    const permanent = isPermanentOAuthFailureText(combined) && !networkErr;
    oauthRenewalState.failCount += 1;
    oauthRenewalState.backoffUntil = Date.now() + Math.min(5 * 60_000, 15_000 * (2 ** (oauthRenewalState.failCount - 1)));
    oauthRenewalState.needsRelogin = Boolean(permanent);
    const logErrLine = cliLogText.split('\n').find((l) => /token refresh failed|token validation failed|invalid_grant/i.test(l));
    const stdErrDetailLine = cliRes.stderr.split('\n').find((l) => /invalid_grant|token.*(?:expired|revoked)|unauthorized_client|invalid_client/i.test(l));
    const firstErrLine = (logErrLine?.replace(/^.*?\]\s*/, '').trim() || stdErrDetailLine?.trim() || cliRes.stderr.trim() || cliRes.err?.message || 'OAuth token renewal failed').split('\n')[0];
    oauthRenewalState.lastError = firstErrLine.slice(0, 200);
    oauthRenewalState.failedAt = Date.now();
    oauthRenewalState.failedAccessToken = oldAccessToken;
    oauthRenewalState.failedExpiryMs = oldExpiryMs ?? 0;
    await broadcastAuthStatus();
    return { ok: false, needsRelogin: oauthRenewalState.needsRelogin, error: oauthRenewalState.lastError };
  })().finally(() => {
    oauthRenewalState.promise = null;
    scheduleOAuthRenewal();
  });

  oauthRenewalState.promise = p;
  return p;
}

/** Schedules the next proactive Google OAuth renewal before token expiry. */
function scheduleOAuthRenewal() {
  if (oauthRenewalState.timer) {
    clearTimeout(oauthRenewalState.timer);
    oauthRenewalState.timer = null;
  }
  if (process.env.CCM_LEGACY_PROTO === '1' || !isAutoRenewEnabled() || isGeminiApiActive() || oauthRenewalState.needsRelogin) {
    return;
  }
  const info = readGoogleOAuthInfo();
  if (!info?.hasRefreshToken || !info?.expiryMs) return;
  const now = Date.now();
  const targetAt = Math.max(now + 500, info.expiryMs - OAUTH_RENEW_LEAD_MS, oauthRenewalState.backoffUntil || 0);
  const delayMs = Math.min(Math.max(500, targetAt - now), 0x7fffffff);
  oauthRenewalState.timer = setTimeout(() => {
    checkAndRenewOAuth(false).catch(() => {});
  }, delayMs);
  oauthRenewalState.timer.unref?.();
}

/** Checks token expiry against wall clock (after sleep/tick or interval) and renews if needed. */
async function checkAndRenewOAuth(force = false) {
  if (process.env.CCM_LEGACY_PROTO === '1') return { ok: false, skipped: true };
  if (!force) {
    if (!isAutoRenewEnabled() || isGeminiApiActive() || oauthRenewalState.needsRelogin) return { ok: false, skipped: true };
    const info = readGoogleOAuthInfo();
    if (!info?.hasRefreshToken || !info?.expiryMs || !info.expiringSoon) {
      scheduleOAuthRenewal();
      return { ok: true, skipped: true };
    }
    if (Date.now() < oauthRenewalState.backoffUntil) {
      scheduleOAuthRenewal();
      return { ok: false, skipped: true };
    }
  }
  return renewGoogleOAuth({ force, reason: force ? 'manual' : 'scheduled' });
}

/** Returns the configured AGY billing provider: 'google' | 'hybrid' | 'gemini'. */
function getConfiguredProvider() {
  if (process.env.CCM_LEGACY_PROTO === '1') return 'google';
  const providerFile = path.join(stateDir, 'auth-provider');
  if (fs.existsSync(providerFile)) {
    try {
      const p = fs.readFileSync(providerFile, 'utf8').trim();
      if (p === 'google' || p === 'hybrid' || p === 'gemini') return p;
    } catch {}
  }
  const settingsFile = path.join(agyDataDir, 'settings.json');
  if (fs.existsSync(settingsFile)) {
    try {
      const s = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
      if (s.modelProvider === 'gemini') return 'gemini';
      if (s.modelProvider && s.modelProvider !== 'gemini') return 'google';
    } catch {}
  }
  return !hasGoogleOAuthToken() && Boolean(getGeminiApiKey()) ? 'gemini' : 'google';
}

/** Checks whether AGY is configured to use the Gemini API exclusively. */
function isGeminiApiActive() {
  return getConfiguredProvider() === 'gemini' && Boolean(getGeminiApiKey());
}

/** Daily Gemini API budget cap in USD for Hybrid spillover (0 = unlimited). */
function getDailyApiLimitUsd() {
  const f = path.join(stateDir, 'daily-api-limit');
  if (!fs.existsSync(f)) return 0;
  try {
    const n = Number(fs.readFileSync(f, 'utf8').trim());
    return Number.isFinite(n) && n > 0 ? Math.round(n * 100) / 100 : 0;
  } catch {
    return 0;
  }
}

function setDailyApiLimitUsd(usd) {
  const f = path.join(stateDir, 'daily-api-limit');
  try {
    const n = Number(usd);
    if (!Number.isFinite(n) || n <= 0) {
      fs.rmSync(f, { force: true });
    } else {
      fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(f, (Math.round(n * 100) / 100).toFixed(2) + '\n', { mode: 0o600 });
    }
  } catch {}
}

/** True when Application Default Credentials are available for agy to sign in with. */
function adcConfigured() {
  if (process.env.AGY_ADC_AUTH === '1') return true;
  if (process.env.GOOGLE_APPLICATION_CREDENTIALS) return true;
  const gcloudDir = process.env.CLOUDSDK_CONFIG || path.join(os.homedir(), '.config', 'gcloud');
  try { return fs.existsSync(path.join(gcloudDir, 'application_default_credentials.json')); } catch { return false; }
}

/** Saves the Gemini API key in stateDir (isolated from agyDataDir so Subscription turns stay pure). */
function saveGeminiApiKey(apiKey) {
  const key = String(apiKey ?? '').trim();
  if (!key) return;
  try {
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(stateDir, 'gemini-api-key'), key + '\n', { mode: 0o600 });
  } catch {}
  isolateAgyApiKeyFiles();
}

/** Sets model provider ('google' | 'hybrid' | 'gemini'). */
function setAgyModelProvider(provider) {
  const normalized = provider === 'gemini' ? 'gemini' : (provider === 'hybrid' ? 'hybrid' : 'google');
  try {
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(stateDir, 'auth-provider'), normalized + '\n', { mode: 0o600 });
  } catch {}
  isolateAgyApiKeyFiles();
}

const DEFAULT_NO_PROXY = '127.0.0.1,localhost,::1';

function mergeNoProxy(...values) {
  const seen = new Set();
  const out = [];
  for (const val of values) {
    for (const part of String(val ?? '').split(',')) {
      const trimmed = part.trim();
      if (!trimmed || seen.has(trimmed)) continue;
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return out.join(',');
}

function normalizeProxyUrl(raw) {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) return '';
  const candidate = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed) ? trimmed : `http://${trimmed}`;
  let u;
  try {
    u = new URL(candidate);
  } catch {
    throw new Error('Invalid proxy URL (example: http://127.0.0.1:10808).');
  }
  if (!['http:', 'https:', 'socks5:', 'socks5h:'].includes(u.protocol) || !u.hostname) {
    throw new Error('Proxy URL must use http://, https://, socks5://, or socks5h://.');
  }
  if (u.pathname === '/' && !u.search && !u.hash) return u.toString().replace(/\/$/, '');
  return u.toString();
}

function getProxyConfig() {
  const file = path.join(stateDir, 'proxy.json');
  let mode = 'auto';
  let url = '';
  let noProxy = '';
  if (fs.existsSync(file)) {
    try {
      const data = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (data?.mode === 'auto' || data?.mode === 'http' || data?.mode === 'direct') mode = data.mode;
      if (typeof data?.url === 'string') url = data.url.trim();
      if (typeof data?.noProxy === 'string') noProxy = data.noProxy.trim();
    } catch {}
  }
  const envUrl = (process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy || '').trim();
  const effectiveUrl = mode === 'http' ? url : (mode === 'direct' ? '' : envUrl);
  return { mode, url, noProxy, effectiveUrl };
}

function saveProxyConfig({ mode, url, noProxy }) {
  const nextMode = mode === 'http' || mode === 'direct' ? mode : 'auto';
  const prev = getProxyConfig();
  const rawUrl = typeof url === 'string' ? url.trim() : '';
  let nextUrl = prev.url;
  if (rawUrl) {
    nextUrl = normalizeProxyUrl(rawUrl);
  } else if (nextMode === 'http') {
    throw new Error('Enter a proxy URL (for example http://127.0.0.1:10808).');
  }
  const nextNoProxy = typeof noProxy === 'string' && (nextMode === 'http' || noProxy.trim())
    ? noProxy.trim()
    : prev.noProxy;
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(stateDir, 'proxy.json'), JSON.stringify({
    mode: nextMode,
    url: nextUrl,
    noProxy: nextNoProxy,
  }, null, 2) + '\n', { mode: 0o600 });
  return getProxyConfig();
}

function applyProxyEnv(env, { requireLoopbackBypass = false } = {}) {
  const cfg = getProxyConfig();
  if (cfg.mode === 'http' && cfg.url) {
    const mergedNoProxy = mergeNoProxy(cfg.noProxy, process.env.NO_PROXY, process.env.no_proxy, DEFAULT_NO_PROXY);
    env.HTTP_PROXY = cfg.url;
    env.HTTPS_PROXY = cfg.url;
    env.http_proxy = cfg.url;
    env.https_proxy = cfg.url;
    env.NO_PROXY = mergedNoProxy;
    env.no_proxy = mergedNoProxy;
    env.AGY_PROXY_MODE = 'http';
    env.AGY_PROXY_URL = cfg.url;
    env.AGY_NO_PROXY = '1';
    if (/^socks5h?:\/\//i.test(cfg.url)) {
      env.ALL_PROXY = cfg.url;
      env.all_proxy = cfg.url;
    } else {
      delete env.ALL_PROXY;
      delete env.all_proxy;
    }
  } else if (cfg.mode === 'direct') {
    delete env.HTTP_PROXY;
    delete env.HTTPS_PROXY;
    delete env.http_proxy;
    delete env.https_proxy;
    delete env.ALL_PROXY;
    delete env.all_proxy;
    delete env.AGY_PROXY_URL;
    delete env.AGY_NO_PROXY;
    env.AGY_PROXY_MODE = 'direct';
    if (requireLoopbackBypass) {
      const merged = mergeNoProxy(env.NO_PROXY, env.no_proxy, DEFAULT_NO_PROXY);
      env.NO_PROXY = merged;
      env.no_proxy = merged;
    }
  } else if (requireLoopbackBypass) {
    const merged = mergeNoProxy(env.NO_PROXY, env.no_proxy, DEFAULT_NO_PROXY);
    env.NO_PROXY = merged;
    env.no_proxy = merged;
  }
  return env;
}

function decodeProxyPart(raw) {
  try { return decodeURIComponent(raw); } catch { return raw; }
}

function sendHeadOverStream(stream, target, onStatus, onError) {
  let buf = '';
  let done = false;
  const reqPath = `${target.pathname || '/'}${target.search || ''}`;
  const writeReq = () => {
    if (done) return;
    stream.write(`HEAD ${reqPath} HTTP/1.1\r\nHost: ${target.host}\r\nConnection: close\r\n\r\n`);
  };
  const fail = (err) => {
    if (done) return;
    done = true;
    onError(err);
  };
  stream.on('data', (chunk) => {
    if (done) return;
    buf += chunk.toString('latin1');
    const nl = buf.indexOf('\n');
    if (nl >= 0) {
      const firstLine = buf.slice(0, nl).trim();
      const m = firstLine.match(/^HTTP\/\d(?:\.\d)?\s+(\d{3})/i);
      done = true;
      if (m) onStatus(Number(m[1]));
      else onError(new Error(`Unexpected HTTP response: ${firstLine.slice(0, 80)}`));
    } else if (buf.length > 4096) {
      fail(new Error('HTTP response header too large'));
    }
  });
  stream.on('end', () => {
    if (done) return;
    const m = buf.trim().match(/^HTTP\/\d(?:\.\d)?\s+(\d{3})/i);
    done = true;
    if (m) onStatus(Number(m[1]));
    else onError(new Error('Empty HTTP response from target'));
  });
  stream.on('error', fail);
  if (stream instanceof tls.TLSSocket) stream.once('secureConnect', writeReq);
  else writeReq();
}

async function testProxyConnection({ mode, url } = {}) {
  const saved = getProxyConfig();
  const effMode = ['auto', 'http', 'direct'].includes(mode) ? mode : saved.mode;
  const rawUrl = effMode === 'direct'
    ? ''
    : (typeof url === 'string' && url.trim()
      ? url.trim()
      : (effMode === 'http' ? saved.url : saved.effectiveUrl));
  if (effMode === 'http' && !rawUrl) {
    return { ok: false, latencyMs: 0, proxyUrl: '', error: 'Enter a proxy URL first.' };
  }
  let proxyUrl = '';
  if (rawUrl) {
    try {
      proxyUrl = normalizeProxyUrl(rawUrl);
    } catch (err) {
      return { ok: false, latencyMs: 0, proxyUrl: rawUrl, error: err?.message || 'Invalid proxy URL.' };
    }
  }

  const testUrl = process.env.CCM_PROXY_TEST_URL || 'https://daily-cloudcode-pa.googleapis.com/';
  const timeoutMs = 6_000;
  const t0 = Date.now();

  if (!proxyUrl || effMode === 'direct') {
    try {
      const res = await fetch(testUrl, { method: 'HEAD', signal: AbortSignal.timeout(timeoutMs) });
      try { await res.body?.cancel(); } catch {}
      return { ok: true, latencyMs: Date.now() - t0, statusCode: res.status, proxyUrl: '' };
    } catch (err) {
      return { ok: false, latencyMs: Date.now() - t0, proxyUrl: '', error: err?.message || 'Connection failed' };
    }
  }

  const proxy = new URL(proxyUrl);
  const target = new URL(testUrl);

  return new Promise((resolve) => {
    let settled = false;
    let req = null;
    let sock = null;
    let tlsSock = null;
    const timer = setTimeout(() => {
      finish({ ok: false, latencyMs: Date.now() - t0, proxyUrl, error: `Timed out after ${timeoutMs}ms` });
    }, timeoutMs);
    timer.unref?.();

    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { req?.destroy(); } catch {}
      try { tlsSock?.destroy(); } catch {}
      try { sock?.destroy(); } catch {}
      resolve(result);
    };

    if (proxy.protocol === 'http:' || proxy.protocol === 'https:') {
      const transport = proxy.protocol === 'https:' ? https : http;
      const proxyPort = Number(proxy.port || (proxy.protocol === 'https:' ? 443 : 80));
      const auth = (proxy.username || proxy.password)
        ? 'Basic ' + Buffer.from(`${decodeProxyPart(proxy.username)}:${decodeProxyPart(proxy.password)}`).toString('base64')
        : null;

      if (target.protocol === 'http:') {
        req = transport.request({
          host: proxy.hostname,
          port: proxyPort,
          method: 'HEAD',
          path: testUrl,
          headers: {
            Host: target.host,
            ...(auth ? { 'Proxy-Authorization': auth } : {}),
          },
        }, (res) => {
          res.resume();
          finish({ ok: true, latencyMs: Date.now() - t0, statusCode: res.statusCode, proxyUrl });
        });
        req.on('error', (err) => finish({ ok: false, latencyMs: Date.now() - t0, proxyUrl, error: err?.message || 'Proxy connection failed' }));
        req.end();
        return;
      }

      const targetPort = Number(target.port || 443);
      const authority = `${target.hostname}:${targetPort}`;
      req = transport.request({
        host: proxy.hostname,
        port: proxyPort,
        method: 'CONNECT',
        path: authority,
        headers: {
          Host: authority,
          ...(auth ? { 'Proxy-Authorization': auth } : {}),
        },
      });
      req.on('connect', (res, socket) => {
        sock = socket;
        socket.on('error', (err) => finish({ ok: false, latencyMs: Date.now() - t0, proxyUrl, error: err?.message || 'Proxy socket error' }));
        if (res.statusCode !== 200) {
          res.resume?.();
          return finish({
            ok: false,
            latencyMs: Date.now() - t0,
            statusCode: res.statusCode,
            proxyUrl,
            error: `Proxy CONNECT returned HTTP ${res.statusCode}`,
          });
        }
        tlsSock = tls.connect({
          socket,
          servername: target.hostname,
          rejectUnauthorized: process.env.CCM_PROXY_TEST_INSECURE !== '1',
        });
        sendHeadOverStream(
          tlsSock,
          target,
          (statusCode) => finish({ ok: true, latencyMs: Date.now() - t0, statusCode, proxyUrl }),
          (err) => finish({ ok: false, latencyMs: Date.now() - t0, proxyUrl, error: err?.message || 'TLS connection failed' }),
        );
      });
      req.on('response', (res) => {
        res.resume();
        finish({
          ok: false,
          latencyMs: Date.now() - t0,
          statusCode: res.statusCode,
          proxyUrl,
          error: `Proxy rejected CONNECT (HTTP ${res.statusCode})`,
        });
      });
      req.on('error', (err) => finish({ ok: false, latencyMs: Date.now() - t0, proxyUrl, error: err?.message || 'Proxy connection failed' }));
      req.end();
      return;
    }

    // SOCKS5 / SOCKS5h
    const proxyPort = Number(proxy.port || 1080);
    const hasAuth = Boolean(proxy.username || proxy.password);
    const targetPort = Number(target.port || (target.protocol === 'https:' ? 443 : 80));
    const socket = net.createConnection({ host: proxy.hostname, port: proxyPort });
    sock = socket;
    let stage = 'greeting';
    let buf = Buffer.alloc(0);

    const sendConnectReq = () => {
      stage = 'connect';
      const hostBuf = Buffer.from(target.hostname, 'utf8');
      if (hostBuf.length > 255) {
        return finish({ ok: false, latencyMs: Date.now() - t0, proxyUrl, error: 'Target host too long for SOCKS5' });
      }
      const portBuf = Buffer.alloc(2);
      portBuf.writeUInt16BE(targetPort, 0);
      socket.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00, 0x03, hostBuf.length]), hostBuf, portBuf]));
    };

    const onData = (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length > 0 && !settled) {
        if (stage === 'greeting') {
          if (buf.length < 2) return;
          const ver = buf[0];
          const method = buf[1];
          buf = buf.subarray(2);
          if (ver !== 0x05) return finish({ ok: false, latencyMs: Date.now() - t0, proxyUrl, error: 'Invalid SOCKS5 greeting' });
          if (method === 0xff) return finish({ ok: false, latencyMs: Date.now() - t0, proxyUrl, error: 'SOCKS5 auth method rejected' });
          if (method === 0x02) {
            if (!hasAuth) return finish({ ok: false, latencyMs: Date.now() - t0, proxyUrl, error: 'SOCKS5 proxy requires credentials' });
            const uBuf = Buffer.from(decodeProxyPart(proxy.username), 'utf8');
            const pBuf = Buffer.from(decodeProxyPart(proxy.password), 'utf8');
            stage = 'auth';
            socket.write(Buffer.concat([Buffer.from([0x01, uBuf.length]), uBuf, Buffer.from([pBuf.length]), pBuf]));
            continue;
          }
          if (method !== 0x00) return finish({ ok: false, latencyMs: Date.now() - t0, proxyUrl, error: `Unsupported SOCKS5 auth method ${method}` });
          sendConnectReq();
          continue;
        }
        if (stage === 'auth') {
          if (buf.length < 2) return;
          const ok = buf[1] === 0x00;
          buf = buf.subarray(2);
          if (!ok) return finish({ ok: false, latencyMs: Date.now() - t0, proxyUrl, error: 'SOCKS5 authentication failed' });
          sendConnectReq();
          continue;
        }
        if (stage === 'connect') {
          if (buf.length < 4) return;
          if (buf[0] !== 0x05) return finish({ ok: false, latencyMs: Date.now() - t0, proxyUrl, error: 'Invalid SOCKS5 reply' });
          if (buf[1] !== 0x00) return finish({ ok: false, latencyMs: Date.now() - t0, proxyUrl, error: `SOCKS5 connect failed (code ${buf[1]})` });
          const atyp = buf[3];
          let need = 0;
          if (atyp === 1) need = 4 + 4 + 2;
          else if (atyp === 4) need = 4 + 16 + 2;
          else if (atyp === 3) {
            if (buf.length < 5) return;
            need = 4 + 1 + buf[4] + 2;
          } else {
            return finish({ ok: false, latencyMs: Date.now() - t0, proxyUrl, error: `Unsupported SOCKS5 address type ${atyp}` });
          }
          if (buf.length < need) return;
          buf = buf.subarray(need);
          socket.off('data', onData);
          if (target.protocol === 'https:') {
            tlsSock = tls.connect({
              socket,
              servername: target.hostname,
              rejectUnauthorized: process.env.CCM_PROXY_TEST_INSECURE !== '1',
            });
            sendHeadOverStream(
              tlsSock,
              target,
              (statusCode) => finish({ ok: true, latencyMs: Date.now() - t0, statusCode, proxyUrl }),
              (err) => finish({ ok: false, latencyMs: Date.now() - t0, proxyUrl, error: err?.message || 'TLS connection failed' }),
            );
          } else {
            sendHeadOverStream(
              socket,
              target,
              (statusCode) => finish({ ok: true, latencyMs: Date.now() - t0, statusCode, proxyUrl }),
              (err) => finish({ ok: false, latencyMs: Date.now() - t0, proxyUrl, error: err?.message || 'HTTP check failed' }),
            );
          }
          return;
        }
      }
    };

    socket.on('connect', () => {
      socket.write(hasAuth ? Buffer.from([0x05, 0x02, 0x00, 0x02]) : Buffer.from([0x05, 0x01, 0x00]));
    });
    socket.on('data', onData);
    socket.on('error', (err) => finish({ ok: false, latencyMs: Date.now() - t0, proxyUrl, error: err?.message || 'SOCKS5 connection failed' }));
    socket.on('close', () => {
      if (!settled) finish({ ok: false, latencyMs: Date.now() - t0, proxyUrl, error: 'SOCKS5 proxy closed connection' });
    });
  });
}

/** Who AGY is signed in as here: reads ~/.gemini/antigravity-cli/antigravity-oauth-token, Gemini API key, or falls back to `auth status --json`. */
function authStatus() {
  if (process.env.CCM_LEGACY_PROTO === '1') {
    return new Promise((resolve) => execFile(claudeBin, ['auth', 'status', '--json'], { timeout: 15_000 }, (err, stdout) => {
      try {
        const res = JSON.parse(stdout);
        resolve({ ...res, provider: 'google', hasGeminiKey: false, maskedGeminiKey: null, dailyApiLimitUsd: 0, todayApiUsd: 0 });
      } catch {
        resolve({ loggedIn: false, authMethod: null, email: null, subscriptionType: null, orgName: null, provider: 'google', hasGeminiKey: false, maskedGeminiKey: null, dailyApiLimitUsd: 0, todayApiUsd: 0 });
      }
    }));
  }
  const geminiKey = getGeminiApiKey();
  const maskedGeminiKey = maskGeminiKey(geminiKey);
  const provider = getConfiguredProvider();
  const dailyApiLimitUsd = getDailyApiLimitUsd();
  const todayApiUsd = todayApiCostUsd();
  const oauth = readGoogleOAuthInfo();
  const renewalMeta = {
    autoRenew: isAutoRenewEnabled(),
    tokenExpiresAt: oauth?.expiresAt ?? 0,
    lastRenewedAt: oauthRenewalState.lastRenewedAt || 0,
    needsRelogin: oauthRenewalState.needsRelogin,
    ...(oauthRenewalState.lastError ? { renewalError: oauthRenewalState.lastError } : {}),
  };

  if (provider === 'gemini' && geminiKey) {
    return Promise.resolve({
      loggedIn: true,
      authMethod: 'gemini-api-key',
      email: null,
      subscriptionType: 'Gemini API',
      orgName: maskedGeminiKey,
      provider: 'gemini',
      hasGeminiKey: true,
      maskedGeminiKey,
      dailyApiLimitUsd,
      todayApiUsd,
      ...renewalMeta,
    });
  }

  if (provider === 'hybrid') {
    return Promise.resolve({
      loggedIn: Boolean(oauth?.loggedIn || geminiKey),
      authMethod: oauth?.loggedIn ? 'hybrid' : (geminiKey ? 'gemini-api-key' : null),
      email: oauth?.email ?? null,
      subscriptionType: 'Hybrid (Sub + API)',
      orgName: oauth?.orgName ?? maskedGeminiKey,
      provider: 'hybrid',
      hasGeminiKey: Boolean(geminiKey),
      maskedGeminiKey,
      dailyApiLimitUsd,
      todayApiUsd,
      ...renewalMeta,
    });
  }

  if (oauth) {
    return Promise.resolve({
      loggedIn: oauth.loggedIn,
      authMethod: oauth.authMethod,
      email: oauth.email,
      subscriptionType: 'Antigravity',
      orgName: oauth.orgName,
      provider: 'google',
      hasGeminiKey: Boolean(geminiKey),
      maskedGeminiKey,
      dailyApiLimitUsd,
      todayApiUsd,
      ...renewalMeta,
    });
  }
  if (geminiKey) {
    return Promise.resolve({
      loggedIn: false,
      authMethod: null,
      email: null,
      subscriptionType: null,
      orgName: null,
      provider: 'google',
      hasGeminiKey: true,
      maskedGeminiKey,
      dailyApiLimitUsd,
      todayApiUsd,
      ...renewalMeta,
    });
  }
  return new Promise((resolve) => execFile(claudeBin, ['auth', 'status', '--json'], { timeout: 15_000 }, (err, stdout) => {
    try {
      const res = JSON.parse(stdout);
      resolve({ ...res, provider: 'google', hasGeminiKey: false, maskedGeminiKey: null, dailyApiLimitUsd, todayApiUsd });
    } catch {
      resolve({ loggedIn: false, authMethod: null, email: null, subscriptionType: null, orgName: null, provider: 'google', hasGeminiKey: false, maskedGeminiKey: null, dailyApiLimitUsd, todayApiUsd });
    }
  }));
}

// ---------- listening ports ----------

// TCP ports that processes a task started are listening on (a dev server, say), for the task list.
const PORTS_CHECK_MS = Number(process.env.CCM_PORTS_CHECK_MS ?? 5000);

/** Listening sockets by inode, from /proc/net/tcp and tcp6 (through su where an app can't read them). */
async function listeningSockets() {
  let text = '';
  try { text = fs.readFileSync('/proc/net/tcp', 'utf8') + fs.readFileSync('/proc/net/tcp6', 'utf8'); } catch {
    if (!rootAvailable) return new Map();
    text = await new Promise((resolve) => execFile(process.env.CCM_SU ?? 'su', ['-c', 'cat /proc/net/tcp /proc/net/tcp6'],
      { timeout: 5000, maxBuffer: 4 << 20 }, (err, out) => resolve(err ? '' : out)));
  }
  const byInode = new Map();
  for (const line of text.split('\n')) {
    const f = line.trim().split(/\s+/);
    if (f[3] !== '0A' || !f[1]?.includes(':')) continue; // 0A: LISTEN
    byInode.set(f[9], parseInt(f[1].split(':')[1], 16));
  }
  return byInode;
}

/** Ports each task's processes listen on, by session id (the bridge's and AGY's own are left out). */
async function taskPorts() {
  const sockets = await listeningSockets();
  const ports = new Map();
  if (!sockets.size) return ports;
  for (const p of listProcesses()) {
    if (p.role !== 'job' || !p.sid) continue;
    let fds = [];
    try { fds = fs.readdirSync(`/proc/${p.pid}/fd`); } catch { continue; }
    for (const fd of fds) {
      let link;
      try { link = fs.readlinkSync(`/proc/${p.pid}/fd/${fd}`); } catch { continue; }
      const port = sockets.get(link.match(/^socket:\[(\d+)\]$/)?.[1]);
      if (port) (ports.get(p.sid) ?? ports.set(p.sid, new Set()).get(p.sid)).add(port);
    }
  }
  return ports;
}

let checkingPorts = false;
async function updatePorts() {
  if (checkingPorts || !clients.size) return; // only while someone is looking
  checkingPorts = true;
  try {
    const ports = await taskPorts();
    for (const s of sessions.values()) {
      const now = [...(ports.get(s.id) ?? [])].sort((a, b) => a - b);
      if (now.join() === (s.ports ?? []).join()) continue;
      s.ports = now;
      broadcast({ ev: 'session', session: s.summary() });
    }
  } finally {
    checkingPorts = false;
  }
}

// ---------- repos & git ----------

function currentBranch(repo) {
  try {
    const head = fs.readFileSync(path.join(repo, '.git', 'HEAD'), 'utf8').trim();
    return head.startsWith('ref: refs/heads/') ? head.slice(16) : head.slice(0, 7);
  } catch { return null; }
}

function listRepos() {
  const found = [];
  const seen = new Set();
  const visit = (dir, depth) => {
    if (seen.has(dir)) return;
    seen.add(dir);
    if (fs.existsSync(path.join(dir, '.git'))) { found.push({ path: dir, name: path.basename(dir), branch: currentBranch(dir) }); return; }
    if (depth === 0) return;
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) if (e.isDirectory() && !e.name.startsWith('.') && e.name !== 'node_modules') visit(path.join(dir, e.name), depth - 1);
  };
  for (const r of opts.roots) visit(r, 2);
  return found.sort((a, b) => a.name.localeCompare(b.name));
}

function shQuote(s) {
  return `'${String(s).replace(/'/g, "'\\''")}'`;
}

function execSu(script, timeout = 15_000) {
  return new Promise((resolve, reject) => {
    execFile(process.env.CCM_SU ?? 'su', ['-c', script], { timeout, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) reject(new Error(stderr?.trim() || err.message));
      else resolve(stdout);
    });
  });
}

function safeRealpath(p) {
  try { return fs.realpathSync(p); } catch { return path.resolve(p); }
}

function isChrootHomePath(targetPath) {
  const resolved = safeRealpath(targetPath);
  const chrootResolved = safeRealpath(CHROOT_HOME);
  return resolved === chrootResolved || resolved.startsWith(chrootResolved + path.sep) ||
    targetPath === CHROOT_HOME || targetPath.startsWith(CHROOT_HOME + path.sep);
}

// Aligns SELinux labels (without touching the Termux home or Debian rootfs) so Termux's uid can
// natively read/write chroot home folders even when files inside /data/ccm/home were created with
// a system/root context.
async function ensureChrootHomeAccess(targetPath = CHROOT_HOME) {
  if (!rootAvailable || (typeof process.getuid === 'function' && process.getuid() === 0)) return false;
  const target = path.resolve(targetPath);
  const home = os.homedir();
  const baseDir = path.dirname(CHROOT_HOME);
  const script = [
    `home=${shQuote(home)}`,
    `base=${shQuote(baseDir)}`,
    `chome=${shQuote(CHROOT_HOME)}`,
    `target=${shQuote(target)}`,
    `label=$(ls -dZ "$home" 2>/dev/null | awk '{print $1}')`,
    `tuid=$(stat -c %u "$home" 2>/dev/null || id -u)`,
    `[ -n "$label" ] && [ -e "$base" ] && chcon "$label" "$base" 2>/dev/null || true`,
    `[ -n "$label" ] && [ -e "$chome" ] && chcon -h "$label" "$chome" 2>/dev/null || true`,
    `if [ -e "$target" ]; then`,
    `  [ -n "$label" ] && chcon -hR "$label" "$target" 2>/dev/null || true`,
    `  chown -R "$tuid:$tuid" "$target" 2>/dev/null || true`,
    `fi`,
  ].join('\n');
  try {
    await execSu(script, 20_000);
    return true;
  } catch {
    return false;
  }
}

async function repairChrootRootsAtStartup() {
  if (!rootAvailable) return;
  let hasChrootHome = false;
  try { hasChrootHome = fs.existsSync(CHROOT_HOME); } catch {}
  if (!hasChrootHome) {
    try { hasChrootHome = (await execSu(`[ -d ${shQuote(CHROOT_HOME)} ] && echo 1 || echo 0`, 5_000)).trim() === '1'; } catch {}
  }
  if (!hasChrootHome) return;
  let needBaseRepair = false;
  try { fs.readdirSync(CHROOT_HOME); } catch { needBaseRepair = true; }
  if (needBaseRepair) {
    await ensureChrootHomeAccess(CHROOT_HOME);
  } else {
    try {
      for (const e of fs.readdirSync(CHROOT_HOME, { withFileTypes: true })) {
        if (!e.isDirectory() || e.name.startsWith('.')) continue;
        const full = path.join(CHROOT_HOME, e.name);
        try { fs.accessSync(full, fs.constants.R_OK | fs.constants.X_OK); fs.readdirSync(full); } catch {
          await ensureChrootHomeAccess(full);
        }
      }
    } catch {}
  }
  if (!opts.explicitRoots) {
    const canRead = (() => { try { fs.accessSync(CHROOT_HOME, fs.constants.R_OK | fs.constants.X_OK); return fs.statSync(CHROOT_HOME).isDirectory(); } catch { return false; } })();
    if (canRead && safeRealpath(CHROOT_HOME) !== safeRealpath(os.homedir()) && !opts.roots.includes(CHROOT_HOME)) {
      opts.roots.push(CHROOT_HOME);
    }
  }
}

async function listDirectoryWithRoot(dir, showHidden) {
  const trimmed = dir === '/' ? '' : dir.replace(/\/+$/, '');
  const globs = showHidden ? `"$base"/* "$base"/.[!.]* "$base"/..?*` : `"$base"/*`;
  const script = [
    `d=${shQuote(dir)}`,
    `base=${shQuote(trimmed)}`,
    `[ -d "$d" ] || { echo "NOT_DIR" >&2; exit 2; }`,
    `for f in ${globs}; do`,
    `  [ -e "$f" ] || [ -L "$f" ] || continue`,
    `  b=\${f##*/}`,
    `  [ "$b" = "." ] || [ "$b" = ".." ] && continue`,
    `  if [ -d "$f" ]; then`,
    `    g=0`,
    `    [ -e "$f/.git" ] && g=1`,
    `    printf 'D:%s:%s\\0' "$g" "$b"`,
    `  else`,
    `    printf 'F:0:%s\\0' "$b"`,
    `  fi`,
    `done`,
  ].join('\n');
  const raw = await execSu(script, 15_000);
  const dirs = [];
  const files = [];
  for (const rec of raw.split('\0')) {
    if (rec.length < 5) continue;
    const isDir = rec[0] === 'D';
    const isGit = rec[2] === '1';
    const name = rec.slice(4);
    const full = path.join(dir, name);
    if (isDir) dirs.push({ name, path: full, isDir: true, isGit });
    else files.push({ name, path: full, isDir: false, isGit: false });
  }
  return { dirs, files };
}

// Creates a folder for new work under one of the --roots (or inside an explicit parent folder
// from the in-app file browser). Does not initialize a git repository unless options.git is true.
async function makeFolder(root, name, options = {}) {
  const initGit = options === true || Boolean(options?.git);
  const parent = options && typeof options === 'object' ? options.parent : null;
  let dir;
  let useRoot = false;
  if (parent != null && String(parent).trim() !== '') {
    const base = path.resolve(String(parent).trim().replace(/^~(?=\/|$)/, os.homedir()));
    if (isChrootHomePath(base)) await ensureChrootHomeAccess(base);
    let baseIsDir = false;
    try { baseIsDir = fs.existsSync(base) && fs.statSync(base).isDirectory(); } catch {}
    if (!baseIsDir && rootAvailable) {
      try { baseIsDir = (await execSu(`[ -d ${shQuote(base)} ] && echo 1 || echo 0`, 5_000)).trim() === '1'; useRoot = baseIsDir; } catch {}
    }
    if (!baseIsDir) throw new Error(`Not a folder: ${base}`);
    const trimmed = String(name ?? '').trim();
    if (!trimmed || trimmed.includes('/') || trimmed.includes('\\')) throw new Error('Enter a single folder name');
    if (trimmed === '.' || trimmed === '..' || trimmed.startsWith('.') || trimmed === 'node_modules') {
      throw new Error('Folder names can\'t start with a dot');
    }
    dir = path.join(base, trimmed);
    if (!useRoot) {
      try { fs.accessSync(base, fs.constants.W_OK | fs.constants.X_OK); } catch { if (rootAvailable) useRoot = true; }
    }
  } else {
    const base = root == null ? opts.roots[0] : path.resolve(String(root));
    if (!opts.roots.includes(base)) throw new Error(`Not one of the bridge's --roots: ${base}`);
    if (isChrootHomePath(base)) await ensureChrootHomeAccess(base);
    const parts = String(name ?? '').trim().split('/').filter(Boolean);
    if (!parts.length) throw new Error('Enter a folder name');
    if (parts.length > 2) throw new Error('Use at most one subfolder (a/b); deeper folders are not scanned');
    if (parts.some((p) => p === '.' || p === '..' || p.startsWith('.') || p === 'node_modules')) {
      throw new Error('Folder names can\'t start with a dot');
    }
    dir = path.join(base, ...parts);
  }
  if (!useRoot) {
    if (fs.existsSync(dir)) throw new Error(`Already exists: ${dir}`);
    fs.mkdirSync(path.dirname(dir), { recursive: true });
    fs.mkdirSync(dir);
  } else {
    await execSu([
      `dir=${shQuote(dir)}`,
      `[ -e "$dir" ] && { echo "Already exists: $dir" >&2; exit 2; }`,
      `mkdir -p "$dir"`,
    ].join('\n'), 10_000);
    if (isChrootHomePath(dir)) await ensureChrootHomeAccess(dir);
  }
  if (initGit) {
    if (!useRoot) {
      await new Promise((resolve, reject) => execFile('git', ['init', '-q'], { cwd: dir }, (err, _out, stderr) =>
        err ? reject(new Error(`Created ${dir}, but git init failed: ${stderr.trim() || err.message}`)) : resolve()));
    } else {
      await execSu(`git -C ${shQuote(dir)} init -q`, 10_000);
    }
  }
  return dir;
}

// Lists subdirectories (and a capped preview of files) at targetPath for the in-app file browser.
async function listDirectory(targetPath, showHidden = false) {
  const raw = targetPath == null ? '' : String(targetPath).trim();
  const base = raw ? raw.replace(/^~(?=\/|$)/, os.homedir()) : (opts.roots[0] || os.homedir());
  const dir = path.resolve(base);
  if (isChrootHomePath(dir)) {
    let readable = false;
    try { fs.accessSync(dir, fs.constants.R_OK | fs.constants.X_OK); readable = true; } catch {}
    if (!readable) await ensureChrootHomeAccess(dir);
  }
  let dirs = [];
  let files = [];
  let usedDirect = false;
  try {
    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) throw new Error(`Not a folder: ${dir}`);
    const dirents = fs.readdirSync(dir, { withFileTypes: true });
    for (const e of dirents) {
      if (!showHidden && e.name.startsWith('.')) continue;
      const full = path.join(dir, e.name);
      let isDir = e.isDirectory();
      if (!isDir && e.isSymbolicLink()) {
        try { isDir = fs.statSync(full).isDirectory(); } catch { isDir = false; }
      }
      if (isDir) {
        let isGit = false;
        try { isGit = fs.existsSync(path.join(full, '.git')); } catch {}
        dirs.push({ name: e.name, path: full, isDir: true, isGit });
      } else {
        files.push({ name: e.name, path: full, isDir: false, isGit: false });
      }
    }
    usedDirect = true;
  } catch (e) {
    if (rootAvailable && (e.code === 'EACCES' || String(e.message || '').startsWith('Not a folder:'))) {
      try {
        const listed = await listDirectoryWithRoot(dir, showHidden);
        dirs = listed.dirs;
        files = listed.files;
      } catch (rootErr) {
        if (String(rootErr.message || '').includes('NOT_DIR')) throw new Error(`Not a folder: ${dir}`);
        throw e;
      }
    } else {
      throw e;
    }
  }
  if (!usedDirect && isChrootHomePath(dir)) await ensureChrootHomeAccess(dir);
  dirs.sort((a, b) => a.name.localeCompare(b.name));
  files.sort((a, b) => a.name.localeCompare(b.name));
  const parent = path.dirname(dir);
  let hasChrootRootfs = false;
  try { hasChrootRootfs = fs.existsSync(CHROOT_ROOTFS) && fs.statSync(CHROOT_ROOTFS).isDirectory(); } catch {}
  return {
    path: dir,
    parent: parent === dir ? null : parent,
    home: os.homedir(),
    roots: opts.roots,
    chrootRootfs: hasChrootRootfs && (rootAvailable || (() => { try { fs.readdirSync(CHROOT_ROOTFS); return true; } catch { return false; } })())
      ? CHROOT_ROOTFS
      : undefined,
    entries: [...dirs, ...files.slice(0, 200)],
  };
}

function git(cwd, args) {
  return new Promise((resolve) => {
    execFile('git', args, { cwd, maxBuffer: MAX_DIFF_BYTES * 2 }, (err, stdout) => resolve(err && !stdout ? '' : stdout));
  });
}

async function workingDiff(cwd) {
  let diff = await git(cwd, ['diff', 'HEAD', '--no-color', '--no-ext-diff']);
  const untracked = (await git(cwd, ['ls-files', '--others', '--exclude-standard'])).split('\n').filter(Boolean);
  for (const f of untracked.slice(0, 50)) {
    if (diff.length > MAX_DIFF_BYTES) break;
    diff += await git(cwd, ['diff', '--no-index', '--no-color', '--', '/dev/null', f]);
  }
  const truncated = diff.length > MAX_DIFF_BYTES;
  return { diff: truncated ? diff.slice(0, MAX_DIFF_BYTES) : diff, truncated, branch: currentBranch(cwd) };
}

// ---------- clients ----------

class Client {
  constructor(socket, transportName = 'tcp') {
    this.socket = socket;
    this.transportName = transportName;
    this.authed = false;
    this.subs = new Set();
    this.voices = new Map(); // dictations in progress, by the app's id (see voice.mjs)
    this.buf = '';
    socket.setEncoding('utf8');
    socket.setKeepAlive(true, 30_000);
    socket.on('data', (c) => this.onData(c));
    socket.on('close', () => {
      clients.delete(this);
      for (const term of terminals.values()) term.clients.delete(this);
      for (const v of this.voices.values()) v.cancel();
      this.voices.clear();
    });
    socket.on('error', () => {});
    // Unauthenticated connections get 10 s to say hello.
    this.helloTimer = setTimeout(() => { if (!this.authed) socket.destroy(); }, 10_000);
  }

  send(obj) { if (!this.socket.destroyed) this.socket.write(JSON.stringify(obj) + '\n'); }

  onData(chunk) {
    this.buf += chunk;
    if (!this.authed && this.buf.length > 4096) { this.socket.destroy(); return; }
    let nl;
    while ((nl = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, nl);
      this.buf = this.buf.slice(nl + 1);
      if (!line.trim()) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { this.send({ ev: 'error', message: 'Bad JSON' }); continue; }
      this.handle(msg).catch((e) => this.send({ ev: 'error', ref: msg.ref, message: String(e?.message ?? e) }));
    }
  }

  async handle(msg) {
    if (!this.authed) {
      if (msg.op === 'hello' && tokenMatches(msg.token)) {
        this.authed = true;
        clearTimeout(this.helloTimer);
        clients.add(this);
        this.send({
          ev: 'hello',
          version: VERSION,
          engine: 'v2',
          transport: this.transportName,
          capabilities: ['ws', 'http_images', 'delta_sync', 'client_msg_id', 'hot_model_switch', 'dynamic_models', 'force_interrupt'],
          host: os.hostname(),
          platform: process.platform,
          roots: opts.roots,
          root: rootAvailable,
        });
        this.send({ ev: 'sessions', sessions: [...sessions.values()].map((s) => s.summary()) });
        if (limits) this.send({ ev: 'limits', limits });
        if (modelsCatalog.models.length > 0) {
          this.send({
            ev: 'models',
            models: modelsCatalog.models,
            efforts: modelsCatalog.efforts,
            updatedAt: modelsCatalog.updatedAt,
          });
        }
        refreshAgyLimits(false);
        refreshAgyModels(false).catch(() => {});
        for (const s of sessions.values()) for (const req of s.pending.values()) this.send({ ev: 'approval', sid: s.id, title: s.title, request: req });
      } else {
        this.send({ ev: 'error', message: 'Unauthorized' });
        this.socket.end();
      }
      return;
    }
    const ref = msg.ref;
    const s = msg.sid ? sessions.get(msg.sid) : undefined;
    if (msg.sid && !s) { this.send({ ev: 'error', ref, message: 'Unknown session' }); return; }
    switch (msg.op) {
      case 'ping': this.send({ ev: 'pong', ref }); break;
      case 'repos': this.send({ ev: 'repos', ref, repos: listRepos() }); break;
      case 'models': {
        if (msg.refresh === true || modelsCatalog.models.length === 0) {
          await refreshAgyModels(true);
        } else {
          refreshAgyModels(false).catch(() => {});
        }
        this.send({
          ev: 'models',
          ref,
          models: modelsCatalog.models,
          efforts: modelsCatalog.efforts,
          updatedAt: modelsCatalog.updatedAt,
        });
        break;
      }
      case 'skills': {
        const targetCwd = msg.cwd
          ? path.resolve(String(msg.cwd).replace(/^~/, os.homedir()))
          : (s ? s.cwd : null);
        this.send({ ev: 'skills', ref, cwd: targetCwd, skills: listSkills(targetCwd) });
        break;
      }
      case 'ls': this.send({ ev: 'ls', ref, ...(await listDirectory(msg.path, !!msg.showHidden)) }); break;
      case 'mkdir': {
        const created = await makeFolder(msg.root, msg.name, { git: msg.git === true, parent: msg.parent });
        this.send({ ev: 'repos', ref, repos: listRepos(), created });
        break;
      }
      case 'sessions': this.send({ ev: 'sessions', ref, sessions: [...sessions.values()].map((x) => x.summary()) }); break;
      case 'search_sessions': {
        const query = String(msg.query ?? '').trim();
        const results = query
          ? await searchSessions(
              [...sessions.values()].filter((x) => !x.archived).map((x) => ({
                summary: x.summary(),
                loadChunks: () => sessionSearchCache.loadChunks(x.logFile),
              })),
              query,
              {
                limit: msg.limit,
                scope: typeof msg.scope === 'string' ? msg.scope : 'all',
                cwd: typeof msg.cwd === 'string' ? msg.cwd : '',
              },
            )
          : [];
        this.send({ ev: 'search_results', ref, query, results });
        break;
      }
      case 'start': {
        const cwd = path.resolve(String(msg.cwd ?? '').replace(/^~/, os.homedir()));
        if (isChrootHomePath(cwd)) await ensureChrootHomeAccess(cwd);
        if (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) throw new Error(`Not a folder: ${cwd}`);
        const prompt = String(msg.prompt ?? '').trim();
        const attachments = Array.isArray(msg.attachments) ? msg.attachments : [];
        if (!prompt && !attachments.length) throw new Error('Empty prompt');
        const mode = MODES.includes(msg.mode) ? msg.mode : (process.env.CCM_LEGACY_PROTO === '1' ? 'default' : 'bypassPermissions');
        const title = prompt.split('\n')[0].slice(0, 100) || `Attached ${attachments.map((a) => a.name).join(', ')}`.slice(0, 100);
        const useSwarm = !!msg.swarm;
        const skill = typeof msg.skill === 'string' && msg.skill.trim() ? msg.skill.trim() : null;
        const session = new Session({ id: randomUUID(), cwd, title, model: msg.model || null, effort: msg.effort, mode, autoContinue: !!msg.autoContinue, swarmMode: useSwarm, skill });
        sessions.set(session.id, session);
        try { session.sendUser(prompt, attachments, { swarm: useSwarm, skill }); } catch (e) {
          sessions.delete(session.id);
          session.archived = true;
          session.stop();
          fs.rm(session.attachmentsDir, { recursive: true, force: true }, () => {});
          throw e;
        }
        this.subs.add(session.id);
        session.persistMeta();
        this.send({ ev: 'started', ref, session: session.summary() });
        if (session.seqEvents.length > 0) {
          const first = session.seqEvents[0];
          this.send({ ev: 'cli', sid: session.id, seq: first.seq, msg: first.msg });
        }
        break;
      }
      case 'term_open': {
        // Attaches to the running terminal (or the one asked for), or starts one.
        const cols = Number(msg.cols) || 80;
        const rows = Number(msg.rows) || 24;
        const kind = msg.kind === 'login' ? 'login' : 'shell';
        const ofKind = [...terminals.values()].filter((t) => t.kind === kind);
        if (msg.fresh && kind === 'login') ofKind.forEach((t) => t.close());
        const term = terminals.get(String(msg.id ?? '')) ?? (msg.fresh ? null : ofKind.at(-1)) ?? new Terminal(cols, rows, kind);
        term.clients.add(this);
        if (msg.cols && msg.rows) term.resize(cols, rows);
        this.send({ ev: 'term_opened', ref, id: term.id, kind: term.kind, data: term.replay(), links: term.links });
        break;
      }
      case 'term_input': terminalFor(msg.id).write(msg.data); break;
      case 'term_resize': terminalFor(msg.id).resize(Number(msg.cols), Number(msg.rows)); break;
      case 'term_detach': terminals.get(String(msg.id ?? ''))?.clients.delete(this); break;
      case 'term_close': terminalFor(msg.id).close(); break;
      case 'auth': this.send({ ev: 'auth', ref, auth: await authStatus() }); break;
      case 'renew_auth': {
        const res = await renewGoogleOAuth({ force: true, reason: 'manual' });
        const auth = res.auth ?? await authStatus();
        this.send({ ev: 'auth', ref, ok: Boolean(res.ok), ...(res.error ? { error: res.error } : {}), auth });
        break;
      }
      case 'set_auth': {
        if (typeof msg.autoRenew === 'boolean') {
          setAutoRenewEnabled(msg.autoRenew);
        }
        const provider = msg.provider !== undefined && msg.provider !== null
          ? (msg.provider === 'gemini' ? 'gemini' : (msg.provider === 'hybrid' ? 'hybrid' : 'google'))
          : getConfiguredProvider();
        const apiKey = typeof msg.apiKey === 'string' ? msg.apiKey.trim() : null;
        if (apiKey) saveGeminiApiKey(apiKey);
        if (msg.dailyApiLimitUsd !== undefined && msg.dailyApiLimitUsd !== null) {
          setDailyApiLimitUsd(Number(msg.dailyApiLimitUsd));
        }
        if (msg.provider !== undefined && (provider === 'gemini' || provider === 'hybrid') && !getGeminiApiKey()) {
          throw new Error('Enter a Gemini API key first.');
        }
        if (msg.provider !== undefined || apiKey) {
          setAgyModelProvider(provider);
          for (const sess of sessions.values()) {
            sess.hydrogenSubUnsupported = false;
            if (provider !== 'hybrid') {
              sess.clearBucketCooldowns();
            }
            sess.restartProcessForNextTurn();
            if (sess.status === 'idle' && !sess.spilloverNotified && !sess.hasActiveBucketCooldown()) {
              const desired = sess.resolveSessionRouting();
              sess.activeBilling = desired.billing;
              sess.effectiveModel = desired.model;
              sess.persistMeta();
              broadcast({ ev: 'session', session: sess.summary() });
            }
          }
        }
        this.send({ ev: 'auth', ref, auth: await authStatus() });
        if (msg.provider !== undefined || apiKey) refreshAgyModels(true).catch(() => {});
        break;
      }
      case 'proxy':
        this.send({ ev: 'proxy', ref, proxy: getProxyConfig() });
        break;
      case 'set_proxy': {
        const proxy = saveProxyConfig({
          mode: msg.mode,
          url: msg.url,
          noProxy: msg.noProxy,
        });
        for (const sess of sessions.values()) {
          sess.restartProcessForNextTurn();
        }
        this.send({ ev: 'proxy', ref, proxy });
        refreshAgyModels(true).catch(() => {});
        break;
      }
      case 'test_proxy': {
        const result = await testProxyConnection({ mode: msg.mode, url: msg.url });
        this.send({ ev: 'proxy_test', ref, result });
        break;
      }
      case 'voice_start': {
        const id = String(msg.id ?? '');
        if (!id || this.voices.has(id)) throw new Error('Bad voice id');
        const keyterms = (Array.isArray(msg.keyterms) ? msg.keyterms : []).slice(0, 50).map(String);
        if (s) keyterms.unshift(path.basename(s.cwd));
        const v = new VoiceStream({
          claudeBin, language: String(msg.language ?? 'en'), keyterms,
          emit: (e) => {
            this.send({ ev: 'voice', id, ...e });
            if (e.type === 'closed') this.voices.delete(id);
          },
        });
        this.voices.set(id, v);
        this.send({ ev: 'voice_started', ref, id });
        break;
      }
      case 'voice_audio': this.voices.get(String(msg.id ?? ''))?.audio(Buffer.from(String(msg.data ?? ''), 'base64')); break;
      case 'voice_stop': this.voices.get(String(msg.id ?? ''))?.stop(); break;
      case 'voice_cancel': {
        const id = String(msg.id ?? '');
        this.voices.get(id)?.cancel();
        this.voices.delete(id);
        break;
      }
      case 'processes': this.send({ ev: 'processes', ref, processes: listProcesses() }); break;
      case 'signal': signalProcess(Number(msg.pid), String(msg.signal)); this.send({ ev: 'processes', ref, processes: listProcesses() }); break;
      case 'restart_process': {
        const started = await restartProcess(Number(msg.pid));
        this.send({ ev: 'processes', ref, processes: listProcesses(), started });
        break;
      }
      case 'usage': {
        await refreshAgyLimits(true);
        this.send({ ev: 'usage', ref, limits, ...usageSummary(msg.days, msg.tzOffsetMin) });
        break;
      }
      case 'claude_sessions': this.send({ ev: 'claude_sessions', ref, sessions: listCliSessions() }); break;
      case 'resume': {
        const id = String(msg.id ?? '');
        const session = sessions.get(id) ?? importCliSession(id);
        session.syncFromCli();
        this.subs.add(session.id);
        broadcast({ ev: 'session', session: session.summary() });
        this.send({ ev: 'started', ref, session: session.summary() });
        break;
      }
      case 'subscribe': {
        s.syncFromCli();
        s.backfillImages();
        this.subs.add(s.id);
        const afterSeq = Number(msg.afterSeq);
        if (Number.isInteger(afterSeq) && afterSeq > 0) {
          if (afterSeq === s.lastSeq) {
            this.send({
              ev: 'events_delta',
              ...(ref !== undefined ? { ref } : {}),
              sid: s.id,
              session: s.summary(),
              fromSeq: afterSeq,
              toSeq: s.lastSeq,
              lastSeq: s.lastSeq,
              events: [],
              pending: [...s.pending.values()],
            });
            break;
          }
          const minSeq = s.seqEvents.length ? s.seqEvents[0].seq : s.lastSeq + 1;
          if (afterSeq < s.lastSeq && afterSeq >= minSeq - 1) {
            const delta = s.seqEvents.filter((e) => e.seq > afterSeq).map((e) => ({ ...e.msg, seq: e.seq }));
            let deltaBytes = 0;
            let fits = true;
            for (const ev of delta) {
              deltaBytes += JSON.stringify(ev).length + 2;
              if (deltaBytes > MAX_HISTORY_BYTES) { fits = false; break; }
            }
            if (fits) {
              this.send({
                ev: 'events_delta',
                ...(ref !== undefined ? { ref } : {}),
                sid: s.id,
                session: s.summary(),
                fromSeq: afterSeq,
                toSeq: s.lastSeq,
                lastSeq: s.lastSeq,
                events: delta,
                pending: [...s.pending.values()],
              });
              break;
            }
          }
        }
        this.send({
          ev: 'history',
          ...(ref !== undefined ? { ref } : {}),
          sid: s.id,
          seq: s.lastSeq,
          lastSeq: s.lastSeq,
          session: s.summary(),
          events: historyEvents(s.events),
          pending: [...s.pending.values()],
        });
        break;
      }
      case 'unsubscribe': this.subs.delete(s.id); break;
      case 'image': {
        const image = String(msg.image ?? '');
        if (!IMAGE_REF.test(image)) throw new Error('Bad image ref');
        let data;
        try { data = fs.readFileSync(path.join(imagesDir, s.id, image)).toString('base64'); } catch { throw new Error('That image is no longer on the bridge.'); }
        this.send({ ev: 'image', ref, sid: s.id, image, mime: IMAGE_MIME[image.split('.').pop()], data });
        break;
      }
      case 'send': {
        const clientMsgId = typeof msg.clientMsgId === 'string' && msg.clientMsgId.trim() ? msg.clientMsgId.trim() : null;
        if (clientMsgId && s.seenClientMsgs.has(clientMsgId)) {
          if (ref || clientMsgId) this.send({ ev: 'sent', ref, sid: s.id, clientMsgId, deduplicated: true });
          break;
        }
        if (clientMsgId) s.seenClientMsgs.add(clientMsgId);
        const skill = typeof msg.skill === 'string' && msg.skill.trim() ? msg.skill.trim() : undefined;
        s.sendUser(String(msg.text ?? ''), msg.attachments, { swarm: !!msg.swarm, ...(skill ? { skill } : {}) });
        if (ref || clientMsgId) this.send({ ev: 'sent', ref, sid: s.id, clientMsgId, deduplicated: false });
        break;
      }
      case 'skill': {
        const skillName = typeof msg.skill === 'string' && msg.skill.trim() ? msg.skill.trim() : null;
        s.setSkill(skillName);
        break;
      }
      case 'swarm_mode': s.setSwarmMode(!!msg.on); break;
      case 'swarm_board': {
        const state = s.readSwarmFull();
        this.send({ ev: 'swarm_board', ref, sid: s.id, swarm: state?.summary ?? null, messages: state?.messages ?? [] });
        break;
      }
      case 'cwd': await s.moveTo(msg.cwd); this.send({ ev: 'session', ref, session: s.summary() }); break;
      case 'auto_continue': s.setAutoContinue(!!msg.on); break;
      // From the app's alarm at a task's resumeAt, which wakes the phone: check now.
      case 'tick': resumeDue(true); this.send({ ev: 'tock', ref }); break;
      case 'permission':
        if (!s.answer(msg.requestId, msg.decision === 'allow' ? 'allow' : 'deny', !!msg.always, msg.message, msg.answers)) {
          this.send({ ev: 'error', ref, message: 'That request was already answered.' });
        }
        broadcast({ ev: 'approval_done', sid: s.id, requestId: msg.requestId });
        break;
      case 'mode':
        if (!MODES.includes(msg.mode)) throw new Error(`Unknown mode: ${msg.mode}`);
        s.setMode(msg.mode);
        break;
      case 'model':
        s.setModel(msg.model ? String(msg.model) : null);
        break;
      case 'effort': {
        if (msg.effort != null) {
          if (modelsCatalog.efforts.length === 0 && modelsRefreshInFlight) {
            await modelsRefreshInFlight.catch(() => {});
          }
          const norm = normalizeEffortId(String(msg.effort));
          if (!norm || !isSupportedEffortInCatalog(modelsCatalog, norm)) {
            throw new Error(`Unknown effort: ${msg.effort}`);
          }
          s.setEffort(norm);
        } else {
          s.setEffort(null);
        }
        break;
      }
      case 'interrupt': s.interrupt({ force: msg.force === true }); break;
      case 'stop': s.stop(); break;
      case 'archive':
        s.archived = true;
        s.stop();
        sessions.delete(s.id);
        for (const ext of ['.json', '.jsonl']) fs.rm(path.join(sessionsDir, s.id + ext), { force: true }, () => {});
        fs.rm(s.attachmentsDir, { recursive: true, force: true }, () => {});
        fs.rm(path.join(imagesDir, s.id), { recursive: true, force: true }, () => {});
        broadcast({ ev: 'removed', sid: s.id });
        break;
      case 'diff': this.send({ ev: 'diff', ref, sid: s.id, ...(await workingDiff(s.cwd)) }); break;
      default: this.send({ ev: 'error', ref, message: `Unknown op: ${msg.op}` });
    }
  }
}

let carbonGatewayUrl = null;

let termuxWakeLockHeld = null;
const termuxWakeLockBin = '/data/data/com.termux/files/usr/bin/termux-wake-lock';
const termuxWakeUnlockBin = '/data/data/com.termux/files/usr/bin/termux-wake-unlock';

/**
 * Holds Termux's wake-lock while any session is actively working, running background tasks, or
 * waiting to retry a background-task wakeup so Android Doze does not suspend Termux's network UID.
 */
function syncTermuxWakeLock() {
  if (process.env.FAKE_AGY_STREAM === '1' || process.env.CCM_DISABLE_WAKELOCK === '1') return;
  const shouldHold = [...sessions.values()].some(
    (s) => s.status === 'working' || s.background.length > 0 || s.wakeupRetryTimer !== null,
  );
  if (shouldHold === termuxWakeLockHeld) return;
  const bin = shouldHold ? termuxWakeLockBin : termuxWakeUnlockBin;
  if (!fs.existsSync(bin)) return;
  termuxWakeLockHeld = shouldHold;
  execFile(bin, [], { timeout: 5_000 }, () => {});
}

function broadcast(obj) { for (const c of clients) c.send(obj); }
function sendToSubscribers(sid, obj) { for (const c of clients) if (c.subs.has(sid)) c.send(obj); }

// ---------- main ----------

isolateAgyApiKeyFiles();
await loadSessions();
syncTermuxWakeLock();
function resumeDue(fromTick = false) {
  for (const s of sessions.values()) {
    s.resumeIfDue();
    if (fromTick && s.wakeupRetryTimer && Date.now() - s.wakeupRetryScheduledAt >= 1_500) {
      s.runPendingWakeupRetry();
    }
  }
  if (fromTick) checkAndRenewOAuth(false).catch(() => {});
}
resumeDue();
setInterval(resumeDue, RESUME_CHECK_MS);
setInterval(updatePorts, PORTS_CHECK_MS);
scheduleOAuthRenewal();
checkAndRenewOAuth(false).catch(() => {});
setInterval(() => checkAndRenewOAuth(false).catch(() => {}), OAUTH_RENEW_CHECK_MS).unref();
setInterval(() => {
  if (!clients.size) return;
  for (const s of sessions.values()) {
    if (s.cliSessionId || s.link) s.syncSwarmState();
  }
}, 3_000).unref();
setInterval(() => {
  if (clients.size > 0 && [...sessions.values()].some((s) => s.status === 'working')) {
    refreshAgyLimits(false);
  }
}, 15_000).unref();
rootAvailable = await detectRoot();
await repairChrootRootsAtStartup();
const gatewayPortFile = path.join(stateDir, 'gateway-port');
let savedGatewayPort = 0;
try {
  const n = Number(fs.readFileSync(gatewayPortFile, 'utf8').trim());
  if (Number.isInteger(n) && n > 0 && n < 65536) savedGatewayPort = n;
} catch {}
const carbonGateway = await startCarbonGateway({
  getApiKey: getGeminiApiKey,
  port: savedGatewayPort,
  log: (msg) => console.error(msg),
}).catch((e) => {
  console.error(`carbon gateway failed: ${e.message}`);
  return null;
});
if (carbonGateway) {
  carbonGatewayUrl = carbonGateway.url;
  try { fs.writeFileSync(gatewayPortFile, String(carbonGateway.port) + '\n', { mode: 0o600 }); } catch {}
}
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

class WsSocketAdapter extends EventEmitter {
  constructor(rawSocket, head) {
    super();
    this.rawSocket = rawSocket;
    this.destroyed = false;
    this.buf = Buffer.alloc(0);
    this.fragOpcode = 0;
    this.fragChunks = [];
    this.fragBytes = 0;

    rawSocket.setKeepAlive(true, 30_000);
    rawSocket.on('data', (chunk) => this.onRawData(chunk));
    rawSocket.on('close', () => {
      this.destroyed = true;
      this.emit('close');
    });
    rawSocket.on('error', (err) => this.emit('error', err));
    if (head && head.length) {
      queueMicrotask(() => this.onRawData(head));
    }
  }

  setEncoding() {}
  setKeepAlive(enable, delay) { this.rawSocket.setKeepAlive(enable, delay); }

  write(data) {
    if (this.destroyed || this.rawSocket.destroyed) return false;
    const str = typeof data === 'string' ? data.replace(/\n$/, '') : data.toString('utf8').replace(/\n$/, '');
    try {
      return this.rawSocket.write(buildWsFrame(0x1, Buffer.from(str, 'utf8')));
    } catch {
      return false;
    }
  }

  end() {
    if (this.destroyed) return;
    this.destroyed = true;
    try { this.rawSocket.write(buildWsFrame(0x8, Buffer.alloc(0))); } catch {}
    try { this.rawSocket.end(); } catch {}
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    try { this.rawSocket.destroy(); } catch {}
  }

  onRawData(chunk) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    while (this.buf.length >= 2) {
      const b0 = this.buf[0];
      const b1 = this.buf[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (this.buf.length < 4) return;
        payloadLen = this.buf.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (this.buf.length < 10) return;
        const bigLen = this.buf.readBigUInt64BE(2);
        if (bigLen > BigInt(MAX_WS_PAYLOAD)) { this.destroy(); return; }
        payloadLen = Number(bigLen);
        offset = 10;
      }

      if (payloadLen > MAX_WS_PAYLOAD) { this.destroy(); return; }
      const maskLen = masked ? 4 : 0;
      if (this.buf.length < offset + maskLen + payloadLen) return;

      const maskKey = masked ? this.buf.subarray(offset, offset + 4) : null;
      offset += maskLen;
      const payload = Buffer.from(this.buf.subarray(offset, offset + payloadLen));
      this.buf = this.buf.subarray(offset + payloadLen);

      if (masked && maskKey) {
        for (let i = 0; i < payload.length; i++) payload[i] ^= maskKey[i & 3];
      }

      if (opcode === 0x8) {
        this.end();
        return;
      }
      if (opcode === 0x9) {
        if (!this.destroyed) {
          try { this.rawSocket.write(buildWsFrame(0xA, payload)); } catch {}
        }
        continue;
      }
      if (opcode === 0xA) continue;

      if (opcode === 0x0) {
        if (!this.fragOpcode) { this.destroy(); return; }
        this.fragChunks.push(payload);
        this.fragBytes += payload.length;
        if (this.fragBytes > MAX_WS_PAYLOAD) { this.destroy(); return; }
        if (fin) {
          const full = Buffer.concat(this.fragChunks, this.fragBytes);
          this.fragOpcode = 0;
          this.fragChunks = [];
          this.fragBytes = 0;
          this.emit('data', full.toString('utf8') + '\n');
        }
      } else if (opcode === 0x1 || opcode === 0x2) {
        if (fin) {
          this.emit('data', payload.toString('utf8') + '\n');
        } else {
          this.fragOpcode = opcode;
          this.fragChunks = [payload];
          this.fragBytes = payload.length;
        }
      }
    }
  }
}

const jsonReply = (res, code, obj) => {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });
  res.end(body);
};

const httpServer = http.createServer(async (req, res) => {
  try {
    const urlObj = new URL(req.url || '/', 'http://127.0.0.1');
    if (req.method === 'GET' && urlObj.pathname === '/health') {
      const list = [...sessions.values()];
      const busy = list.some((s) => ['working', 'needs_approval'].includes(s.status) || s.background.length > 0);
      return jsonReply(res, 200, {
        ok: true,
        engine: 'v2',
        version: VERSION,
        busy,
        activeSessions: list.filter((s) => s.status === 'working' || s.status === 'needs_approval').length,
        totalSessions: list.length,
        pid: process.pid,
      });
    }

    const providedToken = extractHttpToken(req, urlObj);
    if (!tokenMatches(providedToken)) {
      return jsonReply(res, 401, { error: 'Unauthorized' });
    }

    if (req.method === 'GET' && urlObj.pathname === '/api/v2/sessions') {
      return jsonReply(res, 200, { sessions: [...sessions.values()].map((s) => s.summary()) });
    }
    if (req.method === 'GET' && urlObj.pathname === '/api/v2/models') {
      const refresh = urlObj.searchParams.get('refresh') === '1';
      if (refresh || modelsCatalog.models.length === 0) await refreshAgyModels(refresh);
      return jsonReply(res, 200, {
        models: modelsCatalog.models,
        efforts: modelsCatalog.efforts,
        updatedAt: modelsCatalog.updatedAt,
      });
    }

    const imgMatch = req.method === 'GET' && urlObj.pathname.match(/^(?:\/api\/v2)?\/images\/([^/]+)\/([^/]+)$/);
    if (imgMatch) {
      const sid = decodeURIComponent(imgMatch[1]);
      const ref = decodeURIComponent(imgMatch[2]);
      if (!/^[\w-]+$/.test(sid) || !IMAGE_REF.test(ref)) {
        return jsonReply(res, 400, { error: 'Bad image ref' });
      }
      const file = path.join(imagesDir, sid, ref);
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
  new Client(new WsSocketAdapter(socket, head), 'ws');
});

const server = net.createServer((socket) => {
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
      new Client(socket, 'tcp');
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
server.on('error', (err) => {
  console.error(`ccm-bridge failed to listen on ${opts.host}:${opts.port}: ${err.message}`);
  try { if (Number(fs.readFileSync(pidFile, 'utf8')) === process.pid) fs.rmSync(pidFile); } catch {}
  carbonGateway?.close();
  process.exit(1);
});
server.listen(opts.port, opts.host, () => {
  const { address, port } = server.address();
  const loopback = address === '127.0.0.1' || address === '::1';
  console.log(`ccm-bridge listening on ${address}:${port} (${sessions.size} saved sessions${rootAvailable ? ', root available' : ''})`);
  if (!loopback) console.log('Warning: listening beyond this device. Traffic is not encrypted; use a private network such as Tailscale or an SSH tunnel.');
  const pairUrl = `agymobile://pair?host=${encodeURIComponent(loopback ? '127.0.0.1' : address)}&port=${port}&token=${encodeURIComponent(token)}`;
  if (opts.showToken) console.log(`Token: ${token}\nPair link: ${pairUrl}`);
  else console.log('Run with --pair to connect the app, or --show-token to print the token.');
  setTimeout(() => refreshAgyModels(false).catch(() => {}), 100).unref?.();
  if (opts.pair) {
    execFile('am', ['start', '-a', 'android.intent.action.VIEW', '-d', pairUrl], (err) => {
      if (err) console.log(`Could not open the app (${err.message}). Pair link:\n${pairUrl}`);
    });
  }
});

function shutdown() {
  try { if (Number(fs.readFileSync(pidFile, 'utf8')) === process.pid) fs.rmSync(pidFile); } catch {}
  const anyWorking = [...sessions.values()].some((s) => s.status === 'working' || s.background.length > 0);
  if (!anyWorking && termuxWakeLockHeld && fs.existsSync(termuxWakeUnlockBin)) {
    try { execFileSync(termuxWakeUnlockBin, [], { timeout: 2_000 }); } catch {}
  }
  // AGY processes keep running under their keepers; the next bridge reattaches to them.
  for (const s of sessions.values()) if (s.link) { s.link.close(); s.persistMeta(); }
  carbonGateway?.close();
  server.close();
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
}
