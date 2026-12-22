// The socket between a keeper (keeper.mjs) and the bridge (keeper-link.mjs).
//
// The keeper's `out` file stays the only copy of the agent's output, so a bridge that restarts
// carries on from its saved offset, and output is never both pushed and replayed. The socket
// carries what files are slow or unreliable at: "there is more to read", input, and kill.
//
//   bridge -> keeper   `>` + a line for the agent's stdin       `!` + JSON control ({"op":"kill"})
//   keeper -> bridge   `o<bytes in out>`                        `x` once exit.json is written
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';

export const SOCKET_NAME = 'sock';
export const IPC_VERSION = 1;

/** Calls [onLine] for each complete line from [socket]; a line cut off by a disconnect is dropped. */
function eachLine(socket, onLine) {
  let parts = [];
  socket.on('data', (chunk) => {
    let from = 0;
    let nl;
    while ((nl = chunk.indexOf(10, from)) >= 0) {
      parts.push(chunk.subarray(from, nl));
      const line = parts.length === 1 ? parts[0] : Buffer.concat(parts);
      parts = [];
      from = nl + 1;
      onLine(line);
    }
    if (from < chunk.length) parts.push(chunk.subarray(from));
  });
}

/**
 * Listens in [dir], which must be the process's working directory: a socket's path can be only
 * 107 bytes, too few for a state folder in Termux's home. Calls [onReady] with whether it works.
 */
export function serveKeeper(dir, { onInput, onControl, size, onReady }) {
  const clients = new Set();
  const server = net.createServer((socket) => {
    clients.add(socket);
    socket.on('error', () => {});
    socket.on('close', () => clients.delete(socket));
    eachLine(socket, (line) => {
      if (line[0] === 0x3e) onInput(line.subarray(1));
      else if (line[0] === 0x21) {
        try { onControl(JSON.parse(line.subarray(1).toString('utf8'))); } catch {}
      }
    });
    socket.write(`o${size()}\n`);
  });
  let ready = false;
  const report = (ok) => { if (!ready) { ready = true; onReady(ok); } };
  server.on('error', () => report(false));
  try {
    fs.rmSync(path.join(dir, SOCKET_NAME), { force: true });
    server.listen(SOCKET_NAME, () => report(true));
  } catch { report(false); }
  const send = (line) => { for (const c of clients) c.write(line); };
  return {
    announce: () => send(`o${size()}\n`),
    exited: () => { for (const c of clients) c.end('x\n'); server.close(); },
  };
}

/** Connects to the keeper in [dir], by way of an open directory because of the same path limit. */
export function connectKeeper(dir, { onConnect, onDoorbell, onClose }) {
  let dirFd = null;
  let target = path.join(dir, SOCKET_NAME);
  if (Buffer.byteLength(target) > 100) {
    dirFd = fs.openSync(dir, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
    target = `/proc/self/fd/${dirFd}/${SOCKET_NAME}`;
  }
  const releaseDir = () => { if (dirFd !== null) { try { fs.closeSync(dirFd); } catch {} dirFd = null; } };
  const socket = net.connect(target);
  socket.on('connect', () => { releaseDir(); onConnect(); });
  socket.on('error', () => {});
  socket.on('close', () => { releaseDir(); onClose(); });
  eachLine(socket, () => onDoorbell());
  return {
    input: (line) => socket.write(`>${line}\n`),
    control: (message) => socket.write(`!${JSON.stringify(message)}\n`),
    close: () => socket.end(),
  };
}
