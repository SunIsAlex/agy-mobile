// Looking at and signalling the processes of a keeper: itself, the agent, and the agent's tools.
import fs from 'node:fs';
import os from 'node:os';

export function readText(file) {
  try { return fs.readFileSync(file, 'utf8'); } catch { return ''; }
}

export function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

/**
 * Checks whether [pid] is still the live keeper.mjs process for [dir].
 * On Linux, verifies /proc/<pid>/cmdline so a PID reused by another process after a reboot
 * is not mistaken for a live keeper (note that alive() treats EPERM as alive).
 */
export function keeperAlive(pid, dir = '') {
  if (!pid || !alive(pid)) return false;
  if (process.platform === 'linux') {
    try {
      const cmd = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8');
      if (!cmd || !cmd.includes('keeper.mjs')) return false;
      if (dir && !cmd.includes(dir)) return false;
      return true;
    } catch {
      return false;
    }
  }
  return true;
}

export function procStat(pid) {
  const s = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
  const close = s.lastIndexOf(')');
  const f = s.slice(close + 2).split(' ');
  return { state: f[0], ppid: Number(f[1]), pgid: Number(f[2]), ticks: Number(f[11]) + Number(f[12]), start: Number(f[19]) };
}

/**
 * Signals a keeper and its non-detached CLI runtime tree (e.g. bash wrapper + agy.bin + proxy)
 * without touching user commands detached into their own process group via setsid/nohup.
 */
export function signalKeeperTree(info, signal = 'SIGTERM') {
  const keeperPid = info?.pid;
  const claudePid = info?.claudePid;
  let selfPgid = 0;
  try { selfPgid = procStat(process.pid).pgid; } catch {}
  const signalGroupIfSafe = (pid) => {
    if (!pid) return;
    try {
      const pgid = procStat(pid).pgid;
      if (pgid > 1 && pgid !== selfPgid) process.kill(-pgid, signal);
    } catch {}
  };
  signalGroupIfSafe(keeperPid);
  signalGroupIfSafe(claudePid);
  if (claudePid) {
    let claudePgid = 0;
    try { claudePgid = procStat(claudePid).pgid; } catch {}
    try {
      for (const entry of fs.readdirSync('/proc')) {
        if (!/^\d+$/.test(entry)) continue;
        const p = Number(entry);
        if (p === process.pid) continue;
        try {
          const st = procStat(p);
          if (st.ppid === claudePid || (claudePgid > 1 && claudePgid !== selfPgid && st.pgid === claudePgid)) {
            process.kill(p, signal);
          }
        } catch {}
      }
    } catch {}
    try { process.kill(claudePid, signal); } catch {}
  }
  if (keeperPid) {
    try { process.kill(keeperPid, signal); } catch {}
  }
}

/**
 * Recursively returns all tool subprocess IDs that descend from rootPid (excluding agy.bin and its
 * proxy, unless [runtime]).
 */
export function findDescendantPids(rootPid, { runtime = false } = {}) {
  if (!rootPid) return [];
  const childrenOf = new Map();
  try {
    for (const entry of fs.readdirSync('/proc')) {
      if (!/^\d+$/.test(entry)) continue;
      const pid = Number(entry);
      try {
        const st = procStat(pid);
        if (!childrenOf.has(st.ppid)) childrenOf.set(st.ppid, []);
        childrenOf.get(st.ppid).push(pid);
      } catch {}
    }
  } catch {}
  const isAgyRuntime = (pid) => {
    try {
      const cmd = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8');
      return /(?:^|\/|\0)(?:agy\.bin|termux-http-proxy|dns-proxy)(?:\0|$)/.test(cmd);
    } catch {
      return false;
    }
  };
  const res = [];
  const queue = [...(childrenOf.get(rootPid) ?? [])];
  while (queue.length) {
    const p = queue.shift();
    if (runtime || !isAgyRuntime(p)) res.push(p);
    const ch = childrenOf.get(p);
    if (ch) queue.push(...ch);
  }
  return res;
}

/** Now, in the units of procStat().start, to compare a process's start with. */
export function processClock() { return Math.floor(os.uptime() * 100); }

/**
 * Signals the tools [rootPid] is running that were started at or after [since] (a processClock()
 * time). Older ones, such as a dev server from an earlier turn, are left alone. Returns how many.
 */
export function signalToolsSince(rootPid, since, signal) {
  let count = 0;
  for (const pid of findDescendantPids(rootPid).reverse()) {
    try {
      if (procStat(pid).start < since) continue;
      process.kill(pid, signal);
      count++;
    } catch {}
  }
  return count;
}
