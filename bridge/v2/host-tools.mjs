import { spawn, execFile, execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  CHROOT_HOME,
  CHROOT_ROOTFS,
  MAX_DIFF_BYTES,
  MAX_INLINE_IMAGE_BYTES,
  MODES,
} from './config.mjs';
import { getGeminiApiKey, isGeminiApiActive, estimateApiCostUsd } from './auth-quota.mjs';
import { applyProxyEnv } from './proxy.mjs';
import { collectSwarmWorkerIds } from './swarm.mjs';

export const IMAGE_EXT = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' };
export const IMAGE_REF = /^[0-9a-f]{32}\.(png|jpg|gif|webp)$/;
export const IMAGE_MIME = Object.fromEntries(Object.entries(IMAGE_EXT).map(([m, e]) => [e, m]));

export function saveImage(imagesDir, sid, mediaType, data) {
  const ext = IMAGE_EXT[mediaType];
  if (!ext || !sid || !data) return null;
  const ref = `${createHash('sha256').update(data).digest('hex').slice(0, 32)}.${ext}`;
  const file = path.join(imagesDir, sid, ref);
  if (!fs.existsSync(file)) {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, Buffer.from(data, 'base64'), { mode: 0o600 });
  }
  return ref;
}

export function extractViewedImage(toolName, input, isErr, outText) {
  if (isErr || (toolName !== 'read_file' && toolName !== 'view_file')) return outText;
  const viewedPath = [input?.Path, input?.AbsolutePath, input?.TargetFile, input?.path].find((p) => typeof p === 'string' && p);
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

export function slimEvent(imagesDir, msg, sid) {
  const content = msg?.message?.content;
  if (!msg?.tool_use_result && !Array.isArray(content)) return msg;
  const slimBlock = (b) => {
    if (typeof b?.source?.data === 'string') {
      const ref = b.type === 'image' ? saveImage(imagesDir, sid, b.source.media_type, b.source.data) : null;
      return {
        type: b.type,
        source: { type: b.source.type, media_type: b.source.media_type },
        omittedBytes: Math.floor(b.source.data.length * 3 / 4),
        ...(ref ? { ref } : {}),
      };
    }
    if (b?.type === 'tool_result' && Array.isArray(b.content)) return { ...b, content: b.content.map(slimBlock) };
    return b;
  };
  const { tool_use_result, ...rest } = msg;
  return Array.isArray(content) ? { ...rest, message: { ...msg.message, content: content.map(slimBlock) } } : rest;
}

export function uniqueName(dir, name) {
  const ext = path.extname(name);
  const stem = name.slice(0, name.length - ext.length);
  let candidate = name;
  for (let i = 2; fs.existsSync(path.join(dir, candidate)); i++) candidate = `${stem}-${i}${ext}`;
  return candidate;
}

export function formatBytes(n) {
  return n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(0)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`;
}

export async function detectRoot() {
  if (process.env.CCM_ROOT) return process.env.CCM_ROOT === '1';
  return new Promise((resolve) =>
    execFile(process.env.CCM_SU ?? 'su', ['-c', 'id -u; getprop ro.build.version.sdk'], { timeout: 10_000 },
      (err, out) => resolve(!err && /^0\n\d+\s*$/.test(out))));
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

export function isChrootHomePath(targetPath) {
  const resolved = safeRealpath(targetPath);
  const chrootResolved = safeRealpath(CHROOT_HOME);
  return resolved === chrootResolved || resolved.startsWith(chrootResolved + path.sep) ||
    targetPath === CHROOT_HOME || targetPath.startsWith(CHROOT_HOME + path.sep);
}

export async function ensureChrootHomeAccess(targetPath, rootAvailable) {
  if (!rootAvailable || (typeof process.getuid === 'function' && process.getuid() === 0)) return false;
  const target = path.resolve(targetPath ?? CHROOT_HOME);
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

export async function repairChrootRootsAtStartup(opts, rootAvailable) {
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
    await ensureChrootHomeAccess(CHROOT_HOME, rootAvailable);
  } else {
    try {
      for (const e of fs.readdirSync(CHROOT_HOME, { withFileTypes: true })) {
        if (!e.isDirectory() || e.name.startsWith('.')) continue;
        const full = path.join(CHROOT_HOME, e.name);
        try { fs.accessSync(full, fs.constants.R_OK | fs.constants.X_OK); fs.readdirSync(full); } catch {
          await ensureChrootHomeAccess(full, rootAvailable);
        }
      }
    } catch {}
  }
  if (!opts.explicitRoots) {
    const canRead = (() => {
      try { fs.accessSync(CHROOT_HOME, fs.constants.R_OK | fs.constants.X_OK); return fs.statSync(CHROOT_HOME).isDirectory(); } catch { return false; }
    })();
    if (canRead && safeRealpath(CHROOT_HOME) !== safeRealpath(os.homedir()) && !opts.roots.includes(CHROOT_HOME)) {
      opts.roots.push(CHROOT_HOME);
    }
  }
}

function currentBranch(repo) {
  try {
    const head = fs.readFileSync(path.join(repo, '.git', 'HEAD'), 'utf8').trim();
    return head.startsWith('ref: refs/heads/') ? head.slice(16) : head.slice(0, 7);
  } catch {
    return null;
  }
}

export function listRepos(roots) {
  const found = [];
  const seen = new Set();
  const visit = (dir, depth) => {
    if (seen.has(dir)) return;
    seen.add(dir);
    if (fs.existsSync(path.join(dir, '.git'))) {
      found.push({ path: dir, name: path.basename(dir), branch: currentBranch(dir) });
      return;
    }
    if (depth === 0) return;
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (e.isDirectory() && !e.name.startsWith('.') && e.name !== 'node_modules') {
        visit(path.join(dir, e.name), depth - 1);
      }
    }
  };
  for (const r of roots) visit(r, 2);
  return found.sort((a, b) => a.name.localeCompare(b.name));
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

export async function makeFolder(roots, root, name, options = {}, rootAvailable = false) {
  const initGit = options === true || Boolean(options?.git);
  const parent = options && typeof options === 'object' ? options.parent : null;
  let dir;
  let useRoot = false;
  if (parent != null && String(parent).trim() !== '') {
    const base = path.resolve(String(parent).trim().replace(/^~(?=\/|$)/, os.homedir()));
    if (isChrootHomePath(base)) await ensureChrootHomeAccess(base, rootAvailable);
    let baseIsDir = false;
    try { baseIsDir = fs.existsSync(base) && fs.statSync(base).isDirectory(); } catch {}
    if (!baseIsDir && rootAvailable) {
      try { baseIsDir = (await execSu(`[ -d ${shQuote(base)} ] && echo 1 || echo 0`, 5_000)).trim() === '1'; useRoot = baseIsDir; } catch {}
    }
    if (!baseIsDir) throw new Error(`Not a folder: ${base}`);
    const trimmed = String(name ?? '').trim();
    if (!trimmed || trimmed.includes('/') || trimmed.includes('\\')) throw new Error('Enter a single folder name');
    if (trimmed === '.' || trimmed === '..' || trimmed.startsWith('.') || trimmed === 'node_modules') {
      throw new Error("Folder names can't start with a dot");
    }
    dir = path.join(base, trimmed);
    if (!useRoot) {
      try { fs.accessSync(base, fs.constants.W_OK | fs.constants.X_OK); } catch { if (rootAvailable) useRoot = true; }
    }
  } else {
    const base = root == null ? roots[0] : path.resolve(String(root));
    if (!roots.includes(base)) throw new Error(`Not one of the bridge's --roots: ${base}`);
    if (isChrootHomePath(base)) await ensureChrootHomeAccess(base, rootAvailable);
    const parts = String(name ?? '').trim().split('/').filter(Boolean);
    if (!parts.length) throw new Error('Enter a folder name');
    if (parts.length > 2) throw new Error('Use at most one subfolder (a/b); deeper folders are not scanned');
    if (parts.some((p) => p === '.' || p === '..' || p.startsWith('.') || p === 'node_modules')) {
      throw new Error("Folder names can't start with a dot");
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
    if (isChrootHomePath(dir)) await ensureChrootHomeAccess(dir, rootAvailable);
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

export async function listDirectory(roots, targetPath, showHidden = false, rootAvailable = false) {
  const raw = targetPath == null ? '' : String(targetPath).trim();
  const base = raw ? raw.replace(/^~(?=\/|$)/, os.homedir()) : (roots[0] || os.homedir());
  const dir = path.resolve(base);
  if (isChrootHomePath(dir)) {
    let readable = false;
    try { fs.accessSync(dir, fs.constants.R_OK | fs.constants.X_OK); readable = true; } catch {}
    if (!readable) await ensureChrootHomeAccess(dir, rootAvailable);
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
  if (!usedDirect && isChrootHomePath(dir)) await ensureChrootHomeAccess(dir, rootAvailable);
  dirs.sort((a, b) => a.name.localeCompare(b.name));
  files.sort((a, b) => a.name.localeCompare(b.name));
  const parent = path.dirname(dir);
  let hasChrootRootfs = false;
  try { hasChrootRootfs = fs.existsSync(CHROOT_ROOTFS) && fs.statSync(CHROOT_ROOTFS).isDirectory(); } catch {}
  return {
    path: dir,
    parent: parent === dir ? null : parent,
    home: os.homedir(),
    roots,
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

export async function workingDiff(cwd) {
  let diff = await git(cwd, ['diff', 'HEAD', '--no-color', '--no-ext-diff']);
  const untracked = (await git(cwd, ['ls-files', '--others', '--exclude-standard'])).split('\n').filter(Boolean);
  for (const f of untracked.slice(0, 50)) {
    if (diff.length > MAX_DIFF_BYTES) break;
    diff += await git(cwd, ['diff', '--no-index', '--no-color', '--', '/dev/null', f]);
  }
  const truncated = diff.length > MAX_DIFF_BYTES;
  return { diff: truncated ? diff.slice(0, MAX_DIFF_BYTES) : diff, truncated, branch: currentBranch(cwd) };
}

// ---------- processes ----------

const CLK_TCK = 100;
const INTERPRETERS = new Set(['node', 'python', 'python3', 'bash', 'sh', 'zsh', 'perl', 'ruby']);
const SIGNALS = ['SIGTERM', 'SIGKILL', 'SIGSTOP', 'SIGCONT'];
const cpuSamples = new Map();

function procStat(pid) {
  const s = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
  const close = s.lastIndexOf(')');
  const f = s.slice(close + 2).split(' ');
  return { state: f[0], ppid: Number(f[1]), pgid: Number(f[2]), ticks: Number(f[11]) + Number(f[12]), start: Number(f[19]) };
}

const bootWall = (() => {
  try { return Date.now() - process.uptime() * 1000 - procStat(process.pid).start * 1000 / CLK_TCK; } catch { return Date.now(); }
})();

function isAgyRuntimeArgs(args) {
  if (!Array.isArray(args)) return false;
  if (args.includes('--input-format') && args.includes('stream-json')) return true;
  if (args.includes('acp')) return true;
  return args.some((a) => /(?:^|\/)(?:agy\.bin|termux-http-proxy|dns-proxy)$/.test(a));
}

function processName(args) {
  const base = (s) => (s ?? '').split('/').pop();
  let i = 0;
  if (/^ld-(linux|musl)/.test(base(args[0]))) i = args.findIndex((a, k) => k > 0 && !a.startsWith('-') && args[k - 1] !== '--library-path');
  const name = base(args[Math.max(i, 0)]).replace(/(-native|\.bin)$/, '');
  const script = args.slice(i + 1).find((a) => !a.startsWith('-'));
  return INTERPRETERS.has(name.replace(/[\d.]+$/, '')) && script && !script.includes(' ') ? `${name} ${base(script)}` : name;
}

function envObject(pid) {
  try {
    const raw = fs.readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0').filter(Boolean);
    return Object.fromEntries(raw.map((kv) => [kv.slice(0, kv.indexOf('=')), kv.slice(kv.indexOf('=') + 1)]));
  } catch {
    return {};
  }
}

function resolveProgram(arg0, env) {
  const runnable = (f) => { try { fs.accessSync(f, fs.constants.X_OK); return fs.statSync(f).isFile(); } catch { return false; } };
  if (!arg0 || /\s/.test(arg0)) return null;
  if (arg0.includes('/')) return runnable(arg0) ? arg0 : null;
  for (const dir of (env.PATH ?? process.env.PATH ?? '').split(':')) {
    if (dir && runnable(path.join(dir, arg0))) return path.join(dir, arg0);
  }
  return null;
}

export function listProcesses({ sessions = [], workerPids = [] } = {}) {
  const now = Date.now();
  const roles = new Map();
  const cliIdToSid = new Map();
  roles.set(process.pid, { role: 'bridge' });
  for (const wp of workerPids) {
    if (wp) roles.set(wp, { role: 'claude', sid: null });
  }
  for (const s of sessions) {
    if (s.cliSessionId) cliIdToSid.set(s.cliSessionId, s.id);
    if (s.workerPid && !roles.has(s.workerPid)) roles.set(s.workerPid, { role: 'claude', sid: s.id });
  }
  const list = [];
  for (const entry of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(entry)) continue;
    const pid = Number(entry);
    try {
      const args = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').filter(Boolean);
      if (!args.length) continue;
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
    } catch {}
  }
  const byPid = new Map(list.map((p) => [p.pid, p]));
  for (const p of list) {
    if (p.role) continue;
    const parent = byPid.get(p.ppid);
    if (parent?.role === 'claude' && isAgyRuntimeArgs(p.args)) {
      p.role = 'claude';
      p.sid = parent.sid;
    }
  }
  const sessionIds = new Set(sessions.map((s) => s.id));
  for (const p of list) {
    if (p.role) continue;
    for (let q = byPid.get(p.ppid), n = 0; q && n < 50; q = byPid.get(q.ppid), n++) {
      if (q.role === 'claude') { p.role = 'job'; p.sid = q.sid; break; }
    }
    if (!p.role && p.envSid && sessionIds.has(p.envSid)) { p.role = 'job'; p.sid = p.envSid; p.detached = true; }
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

export function signalProcess(pid, signal, procCtx) {
  if (!SIGNALS.includes(signal)) throw new Error(`Unknown signal: ${signal}`);
  const p = listProcesses(procCtx).find((x) => x.pid === pid);
  if (!p) throw new Error('No such process (it may have ended).');
  if (p.role === 'bridge') throw new Error("That's the bridge itself.");
  process.kill(pid, signal);
}

export async function restartProcess(pid, processLogsDir, procCtx) {
  const p = listProcesses(procCtx).find((x) => x.pid === pid);
  if (!p) throw new Error('No such process (it may have ended).');
  if (['bridge', 'keeper', 'claude'].includes(p.role)) {
    throw new Error("Restart a task's AGY process by stopping the task and sending it a message.");
  }
  const env = envObject(pid);
  const program = resolveProgram(p.args[0], env);
  if (!program) {
    throw new Error(`Can't restart ${p.name}: it renamed itself, so its original command isn't known. Stop it and start it again from its task.`);
  }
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

async function listeningSockets(rootAvailable) {
  let text = '';
  try { text = fs.readFileSync('/proc/net/tcp', 'utf8') + fs.readFileSync('/proc/net/tcp6', 'utf8'); } catch {
    if (!rootAvailable) return new Map();
    text = await new Promise((resolve) => execFile(process.env.CCM_SU ?? 'su', ['-c', 'cat /proc/net/tcp /proc/net/tcp6'],
      { timeout: 5000, maxBuffer: 4 << 20 }, (err, out) => resolve(err ? '' : out)));
  }
  const byInode = new Map();
  for (const line of text.split('\n')) {
    const f = line.trim().split(/\s+/);
    if (f[3] !== '0A' || !f[1]?.includes(':')) continue;
    byInode.set(f[9], parseInt(f[1].split(':')[1], 16));
  }
  return byInode;
}

export async function taskPorts(rootAvailable, procCtx) {
  const sockets = await listeningSockets(rootAvailable);
  const ports = new Map();
  if (!sockets.size) return ports;
  for (const p of listProcesses(procCtx)) {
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

// ---------- CLI transcripts & usage ----------

const CLI_HEAD_TAIL = 256 * 1024;
let agyMetaCache = { dir: '', mtime: 0, map: new Map() };

export function readJsonl(file, text = fs.readFileSync(file, 'utf8')) {
  const out = [];
  for (const line of text.split('\n')) {
    if (!line) continue;
    try { out.push(JSON.parse(line)); } catch {}
  }
  return out;
}

export function findCliTranscript(agyDataDir, claudeProjectsDir, id) {
  if (!id || !/^[\w-]+$/.test(id)) return null;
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

function cliRecordToEvent(r) {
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
            blocks.push({ type: 'tool_use', id: `step-${r.step_index}-tool-${idx}`, name: tc.name, input: parseAgyToolArgs(tc.args) });
          }
        });
      }
      if (!blocks.length) return null;
      return { type: 'assistant', message: { role: 'assistant', content: blocks }, uuid, timestamp: r.created_at, parent_tool_use_id: null };
    }
    const errMsg = r.error || r.content;
    if (r.type === 'ERROR_MESSAGE' && errMsg) {
      return { type: 'result', subtype: 'error', is_error: true, result: String(errMsg), uuid };
    }
    return null;
  }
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

export function cliRecordsToEvents(records, { sessionId = 'cli', cwd = '', model = null } = {}) {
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
          message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: tool.id, content, is_error: isErr }] },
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
            message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: unclosed.id, content: 'Interrupted', is_error: true }] },
          });
        }
      }
      if (r.type === 'PLANNER_RESPONSE') {
        const blocks = [];
        if (typeof r.thinking === 'string' && r.thinking.trim()) blocks.push({ type: 'thinking', thinking: r.thinking.trim() });
        if (typeof r.content === 'string' && r.content.trim()) blocks.push({ type: 'text', text: r.content });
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

export function getAgyConversationMeta(agyDataDir) {
  const dbPath = path.join(agyDataDir, 'conversation_summaries.db');
  const histPath = path.join(agyDataDir, 'history.jsonl');
  let mtime = 0;
  try { mtime += fs.statSync(dbPath).mtimeMs; } catch {}
  try { mtime += fs.statSync(histPath).mtimeMs; } catch {}
  if (agyMetaCache.dir === agyDataDir && mtime && mtime === agyMetaCache.mtime) return agyMetaCache.map;

  const map = new Map();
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

  agyMetaCache = { dir: agyDataDir, mtime, map };
  return map;
}

export function cliSessionInfo({ agyDataDir, roots }, file, sessionId = null) {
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
    text = `${head.toString('utf8')}\n${tail.toString('utf8')}`;
  }
  const agyMeta = sessionId ? getAgyConversationMeta(agyDataDir).get(sessionId) : null;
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
  if (!info.firstPrompt) return null;
  if (!info.cwd && sessionId && file.startsWith(agyDataDir)) info.cwd = roots[0] ?? os.homedir();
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

export function listCliSessions({ agyDataDir, claudeProjectsDir, roots, trackedIds, limit = 50 }) {
  const skip = new Set(collectSwarmWorkerIds(agyDataDir));
  for (const id of trackedIds) skip.add(id);
  const files = [];
  const brainDir = path.join(agyDataDir, 'brain');
  try {
    for (const id of fs.readdirSync(brainDir)) {
      if (skip.has(id)) continue;
      const file = path.join(brainDir, id, '.system_generated', 'logs', 'transcript.jsonl');
      try { files.push({ id, file, mtime: fs.statSync(file).mtimeMs }); } catch {}
    }
  } catch {}

  let dirs = [];
  try { dirs = fs.readdirSync(claudeProjectsDir); } catch {}
  for (const d of dirs) {
    let names = [];
    try { names = fs.readdirSync(path.join(claudeProjectsDir, d)); } catch { continue; }
    for (const n of names) {
      const id = n.slice(0, -'.jsonl'.length);
      if (!n.endsWith('.jsonl') || skip.has(id)) continue;
      const file = path.join(claudeProjectsDir, d, n);
      try { files.push({ id, file, mtime: fs.statSync(file).mtimeMs }); } catch {}
    }
  }
  files.sort((a, b) => b.mtime - a.mtime);
  const out = [];
  for (const { id, file } of files) {
    if (out.length >= limit) break;
    let info;
    try { info = cliSessionInfo({ agyDataDir, roots }, file, id); } catch { continue; }
    if (info?.cwd && fs.existsSync(info.cwd)) out.push({ id, ...info });
  }
  return out;
}

const extUsageCache = new Map();

export function scanExternalUsageRecords({ agyDataDir, claudeProjectsDir, trackedIds, sinceMs = 0 }) {
  const files = [];
  try {
    for (const id of fs.readdirSync(path.join(agyDataDir, 'brain'))) {
      if (trackedIds.has(id)) continue;
      const f = path.join(agyDataDir, 'brain', id, '.system_generated', 'logs', 'transcript.jsonl');
      if (fs.existsSync(f)) files.push(f);
    }
  } catch {}
  const walkClaude = (dir, depth = 0) => {
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const f = path.join(dir, e.name);
      if (e.isDirectory() && depth < 3) walkClaude(f, depth + 1);
      else if (e.name.endsWith('.jsonl')) files.push(f);
    }
  };
  walkClaude(claudeProjectsDir);

  const out = [];
  for (const file of files) {
    let stat;
    try { stat = fs.statSync(file); } catch { continue; }
    if (stat.mtimeMs < sinceMs) continue;
    const hit = extUsageCache.get(file);
    let recs = hit && hit.mtimeMs === stat.mtimeMs && hit.size === stat.size ? hit.records : null;
    if (!recs) {
      recs = [];
      let text = '';
      try { text = fs.readFileSync(file, 'utf8'); } catch {}
      const brainMatch = file.match(/[/\\]brain[/\\]([\w-]+)[/\\]\.system_generated[/\\]logs[/\\]transcript\.jsonl$/);
      const brainId = brainMatch ? brainMatch[1] : null;
      const brainCwd = brainId ? (getAgyConversationMeta(agyDataDir).get(brainId)?.cwd ?? '') : '';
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
          recs.push({
            dedupeId: `${brainId}-step-${r.step_index}`,
            bucketKey: `ext:${file}`,
            ts: Date.parse(r.created_at) || stat.mtimeMs || 0,
            model: 'agy',
            cwd: brainCwd,
            billing: 'sub',
            input: inp,
            output: outTok >= thinkTok ? outTok : outTok + thinkTok,
            thinking: thinkTok,
            cacheRead,
            cacheWrite: 0,
            costUsd: 0,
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
        recs.push({
          dedupeId: r.message.id ?? r.requestId ?? r.uuid,
          bucketKey: `ext:${file}`,
          ts: Date.parse(r.timestamp) || stat.mtimeMs || 0,
          model: modelName,
          cwd: r.cwd ?? '',
          billing,
          input: inp,
          output: effectiveOut,
          thinking: thinkTok,
          cacheRead,
          cacheWrite: u.cache_creation_input_tokens ?? 0,
          costUsd: billing === 'api' ? estimateApiCostUsd(modelName, inp, effectiveOut, cacheRead) : 0,
        });
      }
      extUsageCache.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, records: recs });
    }
    for (const r of recs) out.push(r);
  }
  return out;
}

// ---------- terminal (PTY / login) ----------

const TERM_BUFFER = 256 * 1024;
const shBin = ['/bin/sh', '/system/bin/sh'].find((p) => fs.existsSync(p));

function isLocalRedirectUrl(url) {
  try {
    const parsed = new URL(url);
    const redirectUri = parsed.searchParams.get('redirect_uri') || '';
    return /^https?:\/\/(localhost|127\.0\.0\.1)(:|\/|$)/i.test(redirectUri);
  } catch {
    return false;
  }
}

export class TerminalManager {
  constructor({ stateDir, agyDataDir, claudeBin, ptyPy, onLoginComplete }) {
    this.stateDir = stateDir;
    this.agyDataDir = agyDataDir;
    this.claudeBin = claudeBin;
    this.ptyPy = ptyPy;
    this.onLoginComplete = onLoginComplete ?? (() => {});
    this.terminals = new Map();
    this.openUrlSh = path.join(stateDir, 'open-url.sh');
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(this.openUrlSh, `#!${shBin}\nprintf '%s\\n' "$1" > "$CCM_OPEN_URL.tmp" && mv "$CCM_OPEN_URL.tmp" "$CCM_OPEN_URL"\n`, { mode: 0o755 });
  }

  chrootShell() {
    if (process.env.CCM_TERM_SHELL) return process.env.CCM_TERM_SHELL.split(' ');
    if (fs.existsSync('/etc/debian_version') && !process.execPath.includes('/com.termux/')) return ['bash', '-l'];
    if (!fs.existsSync('/data/ccm/ccm-chroot')) throw new Error("The Debian chroot isn't installed. Set it up with: sh chroot/ccm-chroot install");
    return [process.env.CCM_SU ?? 'su', '-c', `sh ${path.join(path.dirname(this.ptyPy), '..', 'chroot', 'ccm-chroot')} shell`];
  }

  open({ cols = 80, rows = 24, kind = 'shell', id = '', fresh = false, client, carbonGatewayUrl }) {
    const k = kind === 'login' ? 'login' : 'shell';
    const ofKind = [...this.terminals.values()].filter((t) => t.kind === k);
    if (fresh && k === 'login') ofKind.forEach((t) => t.close());
    const term = this.terminals.get(String(id ?? '')) ?? (fresh ? null : ofKind.at(-1)) ?? new Terminal({
      cols, rows, kind: k, manager: this, carbonGatewayUrl,
    });
    term.clients.add(client);
    if (cols && rows) term.resize(cols, rows);
    return term;
  }

  get(id) {
    const term = this.terminals.get(String(id ?? ''));
    if (!term) throw new Error('That terminal has ended.');
    return term;
  }

  detachClient(client) {
    for (const term of this.terminals.values()) term.clients.delete(client);
  }
}

class Terminal {
  constructor({ cols, rows, kind, manager, carbonGatewayUrl }) {
    this.id = randomUUID();
    this.kind = kind;
    this.manager = manager;
    this.chunks = [];
    this.size = 0;
    this.clients = new Set();
    this.links = [];
    this.loginHomeDir = null;
    this.loginAgyDir = null;
    this.loginTokenSeenAt = 0;
    this.loginCompleted = false;
    this.oauthMethodSelected = false;
    this.loginPlainTail = '';
    this.loginRawTail = '';
    this.urlCheck = null;
    this.selectTimer = null;

    const { stateDir, agyDataDir, claudeBin, ptyPy } = manager;
    const geminiApiKey = kind !== 'login' && isGeminiApiActive(stateDir, agyDataDir)
      ? getGeminiApiKey(stateDir, agyDataDir)
      : null;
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

    let command = () => manager.chrootShell();
    if (kind === 'login') {
      command = () => [claudeBin];
      this.urlFile = path.join(stateDir, `login-${this.id}.url`);
      for (const key of [
        'GEMINI_API_KEY', 'AGY_ADC_AUTH', 'GOOGLE_APPLICATION_CREDENTIALS',
        'AGY_LLM_GATEWAY_URL', 'GOOGLE_GEMINI_BASE_URL',
        'ANTIGRAVITY_LS_ADDRESS', 'ANTIGRAVITY_CSRF_TOKEN', 'ANTIGRAVITY_AGENT',
        'AGY_SESSION_ID', 'ANTIGRAVITY_CONVERSATION_ID', 'ANTIGRAVITY_SOURCE_METADATA',
      ]) {
        delete env[key];
      }
      this.loginHomeDir = path.join(stateDir, `login-home-${this.id}`);
      this.loginAgyDir = path.join(this.loginHomeDir, '.gemini', 'antigravity-cli');
      const loginBinDir = path.join(this.loginHomeDir, 'bin');
      fs.mkdirSync(this.loginAgyDir, { recursive: true, mode: 0o700 });
      fs.mkdirSync(loginBinDir, { recursive: true, mode: 0o700 });
      for (const opener of ['xdg-open', 'termux-open-url']) {
        fs.writeFileSync(path.join(loginBinDir, opener), `#!${shBin}\nexec "${manager.openUrlSh}" "$@"\n`, { mode: 0o755 });
      }
      const proxyTokenFile = process.env.TERMUX_PROXY_TOKEN_FILE || path.join(os.homedir(), '.config', 'termux-http-proxy', 'token');
      const envPass = [process.env.AGY_ENV_PASS, 'BROWSER', 'CCM_OPEN_URL', 'DISPLAY', 'TERMUX_PROXY_TOKEN_FILE'].filter(Boolean).join(' ');
      Object.assign(env, {
        HOME: this.loginHomeDir,
        ANTIGRAVITY_APP_DATA_DIR: this.loginAgyDir,
        CCM_AGY_DIR: this.loginAgyDir,
        TERMUX_PROXY_TOKEN_FILE: proxyTokenFile,
        DISPLAY: process.env.DISPLAY || ':0',
        BROWSER: manager.openUrlSh,
        CCM_OPEN_URL: this.urlFile,
        PATH: `${loginBinDir}:${env.PATH ?? ''}`,
        AGY_ENV_PASS: envPass,
      });
      this.urlCheck = setInterval(() => this.checkLink(), 100);
    }
    applyProxyEnv(stateDir, env, { requireLoopbackBypass: Boolean(geminiApiKey && carbonGatewayUrl) });
    this.proc = spawn('python3', [ptyPy, String(cols), String(rows), ...command()], {
      cwd: os.homedir(),
      env,
      stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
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
      manager.terminals.delete(this.id);
      const exitCode = this.loginCompleted ? 0 : code;
      for (const c of this.clients) c.send({ ev: 'term_exit', id: this.id, code: exitCode });
    });
    manager.terminals.set(this.id, this);
  }

  promoteLoginToken(closing = false) {
    if (!this.loginAgyDir || this.loginCompleted) return false;
    const stagedPath = path.join(this.loginAgyDir, 'antigravity-oauth-token');
    if (!fs.existsSync(stagedPath)) return false;
    let raw;
    let parsed;
    try {
      raw = fs.readFileSync(stagedPath, 'utf8');
      parsed = JSON.parse(raw);
    } catch { return false; }
    const valid = Boolean(
      parsed?.token?.access_token || parsed?.token?.refresh_token ||
      parsed?.access_token || parsed?.refresh_token
    );
    if (!valid) return false;
    if (!closing) {
      if (!this.loginTokenSeenAt) {
        this.loginTokenSeenAt = Date.now();
        return false;
      }
      if (Date.now() - this.loginTokenSeenAt < 300) return false;
    }
    try {
      fs.mkdirSync(this.manager.agyDataDir, { recursive: true, mode: 0o700 });
      const destPath = path.join(this.manager.agyDataDir, 'antigravity-oauth-token');
      const tmpPath = `${destPath}.tmp-${process.pid}`;
      fs.writeFileSync(tmpPath, raw.endsWith('\n') ? raw : raw + '\n', { mode: 0o600 });
      fs.renameSync(tmpPath, destPath);
    } catch { return false; }
    this.loginCompleted = true;
    this.manager.onLoginComplete();
    if (!closing) this.close();
    return true;
  }

  checkLink() {
    this.promoteLoginToken(false);
    let url;
    try { url = fs.readFileSync(this.urlFile, 'utf8').trim(); } catch { return; }
    fs.rmSync(this.urlFile, { force: true });
    if (/^https:\/\//.test(url)) this.link(url, isLocalRedirectUrl(url));
  }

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
          this.selectTimer = setTimeout(() => { try { this.proc.stdin.write('\r'); } catch {} }, 80);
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
  close() { this.proc.kill('SIGTERM'); }
}
