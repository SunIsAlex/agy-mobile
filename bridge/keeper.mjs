#!/usr/bin/env node
// Keeps one Claude Code process running independently of ccm-bridge, so restarting the bridge
// doesn't stop a task or the background jobs Claude started. The bridge starts it detached and
// talks to it through files in its folder:
//
//   in           named pipe; bytes written to it go to claude's stdin
//   out          claude's stdout, appended; the bridge reads it from an offset (see KeeperLink)
//   err          claude's stderr
//   sock         the fast way in: input, "there is more in `out`" and kill (see keeper-ipc.mjs);
//                `in` works as well, for a bridge from before the socket
//   keeper.json  {pid, claudePid, startedAt, protocol, ipc}
//   exit.json    {code, signal}, written once claude has exited and `out` is complete
//
//   keeper.mjs <dir> <cwd> <command> [args...]     (SIGTERM is passed on to claude)
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { IPC_VERSION, SOCKET_NAME, serveKeeper } from './keeper-ipc.mjs';

const [dirArg, cwd, command, ...args] = process.argv.slice(2);
const dir = path.resolve(dirArg);
const file = (name) => path.join(dir, name);
fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
process.chdir(dir); // for the socket's path; claude gets its own folder below
if (!fs.existsSync(file('in'))) execFileSync('mkfifo', ['-m', '600', file('in')]);
const out = fs.createWriteStream(file('out'), { flags: 'a', mode: 0o600 });
const err = fs.createWriteStream(file('err'), { flags: 'a', mode: 0o600 });

for (const stream of [out, err]) stream.on('error', () => {}); // the folder can be removed under us
let outSize = (() => { try { return fs.statSync(file('out')).size; } catch { return 0; } })();

let done = false;
let shuttingDown = false;
function finish(code, signal) {
  if (done) return;
  done = true;
  out.end(() => {
    // The bridge may already have given up on us and removed the folder.
    try {
      fs.writeFileSync(file('exit.json'), JSON.stringify({ code, signal }));
      fs.rmSync(file('in'), { force: true });
      fs.rmSync(file(SOCKET_NAME), { force: true });
    } catch {}
    ipc.exited();
    setTimeout(() => process.exit(0), 20); // lets the goodbye out
  });
}

const child = spawn(command, args, { cwd, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
child.on('error', (e) => { err.write(`Could not start ${command}: ${e.message}\n`); finish(127, null); });
// 'close' comes after stdout has ended, so `out` is complete when exit.json appears.
child.on('close', (code, signal) => finish(code, signal));
// A tool that outlives claude can hold its stdout open, and 'close' then never comes.
child.on('exit', (code, signal) => { if (shuttingDown) setTimeout(() => finish(code, signal), 500); });

const ipc = serveKeeper(dir, {
  size: () => outSize,
  onInput: (line) => { if (child.stdin.writable) child.stdin.write(Buffer.concat([line, Buffer.from('\n')])); },
  onControl: (message) => { if (message?.op === 'kill') stopChild(true); },
  onReady: (listening) => {
    // Renamed into place: a bridge must never read half of it.
    fs.writeFileSync(file('keeper.json.tmp'), JSON.stringify({
      pid: process.pid,
      claudePid: child.pid,
      startedAt: Date.now(),
      protocol: args[0] === 'acp' ? 'acp' : 'print',
      ...(listening ? { ipc: IPC_VERSION } : {}),
    }));
    fs.renameSync(file('keeper.json.tmp'), file('keeper.json'));
  },
});

// Opened read-write so the pipe never reads as ended when a bridge closes its end, and
// non-blocking through a socket: a blocking read would hold a thread that keeps Node from exiting.
const input = fs.openSync(file('in'), fs.constants.O_RDWR | fs.constants.O_NONBLOCK);
const inputSocket = new net.Socket({ fd: input, readable: true, writable: false });
inputSocket.pipe(child.stdin);
inputSocket.on('error', () => {});
child.stdin.on('error', () => {});
child.stdout.on('data', (chunk) => {
  if (done) return;
  // Announced once written, so what the bridge is told about is there to read.
  const more = out.write(chunk, () => { outSize += chunk.length; ipc.announce(); });
  if (!more) { child.stdout.pause(); out.once('drain', () => child.stdout.resume()); }
});
child.stderr.pipe(err);

function signalChild(signal) {
  // Signal the child's whole process group so wrapper scripts (e.g. ~/.local/bin/agy bash -> agy.bin)
  // terminate immediately instead of bash deferring SIGTERM while waiting on agy.bin.
  if (child.pid) {
    try { process.kill(-child.pid, signal); } catch {}
  }
  try { child.kill(signal); } catch {}
}
function stopChild(now = false) {
  if (done || (shuttingDown && !now)) return;
  shuttingDown = true;
  try { inputSocket.destroy(); } catch {}
  try { child.stdin.end(); } catch {}
  if (now) { signalChild('SIGKILL'); return; }
  signalChild('SIGTERM');
  setTimeout(() => { if (!done) signalChild('SIGKILL'); }, 3000).unref();
}

process.on('SIGHUP', () => {});
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => stopChild());
