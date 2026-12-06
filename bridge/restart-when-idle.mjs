#!/usr/bin/env node
// Restarts a running ccm-bridge once none of its tasks is working, waiting for approval or running
// background work. Claude's processes run under keepers (keeper.mjs) and survive a restart, so
// this is only a courtesy now: the reply asking for the restart ends before the bridge goes away.
// Keeps the old bridge's arguments (minus --pair), environment and folder; logs to bridge.log.
//
//   setsid nohup node bridge/restart-when-idle.mjs <bridge pid> [--now] >/dev/null 2>&1 </dev/null &
//
// --now skips the wait (e.g. when a task is stuck showing 'working').
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const pid = Number(process.argv[2]);
const now = process.argv.includes('--now');
if (!pid) { console.error('Usage: restart-when-idle.mjs <bridge pid>'); process.exit(2); }
const proc = (file) => fs.readFileSync(`/proc/${pid}/${file}`, 'utf8').split('\0').filter(Boolean);
const [node, ...args] = proc('cmdline');
const env = Object.fromEntries(proc('environ').map((kv) => [kv.slice(0, kv.indexOf('=')), kv.slice(kv.indexOf('=') + 1)]));
const cwd = fs.readlinkSync(`/proc/${pid}/cwd`);
const i = args.indexOf('--state-dir');
const state = i >= 0 ? path.resolve(cwd, args[i + 1]) : path.join(env.XDG_STATE_HOME ?? path.join(env.HOME, '.local', 'state'), 'ccm-bridge');

const log = fs.openSync(path.join(state, 'bridge.log'), 'a');
const say = (m) => fs.writeSync(log, `[restart ${new Date().toISOString()}] ${m}\n`);
const portArgIdx = args.indexOf('--port');
const bridgePort = portArgIdx >= 0 ? Number(args[portArgIdx + 1]) : 8765;
const busyLegacyFiles = () => {
  try {
    return fs.readdirSync(path.join(state, 'sessions')).filter((f) => f.endsWith('.json')).some((f) => {
      try {
        const meta = JSON.parse(fs.readFileSync(path.join(state, 'sessions', f), 'utf8'));
        return ['working', 'needs_approval'].includes(meta.status) || meta.background?.length > 0;
      } catch { return false; }
    });
  } catch { return false; }
};
const busy = async () => {
  if (bridgePort > 0) {
    try {
      const res = await fetch(`http://127.0.0.1:${bridgePort}/health`, { signal: AbortSignal.timeout(1200) });
      if (res.ok) {
        const data = await res.json();
        return Boolean(data.busy);
      }
    } catch {}
  }
  return busyLegacyFiles();
};
const alive = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

if (!now) {
  await sleep(5000);
  while (await busy()) await sleep(3000);
}
say(now ? `restarting bridge ${pid} now` : `all tasks idle, no background work; stopping bridge ${pid}`);
process.kill(pid, 'SIGTERM');
while (alive()) await sleep(500);
const child = spawn(node, args.filter((a) => a !== '--pair'), { cwd, env, detached: true, stdio: ['ignore', log, log] });
child.unref();
say(`started bridge ${child.pid}: ${args.filter((a) => a !== '--pair').join(' ')}`);
