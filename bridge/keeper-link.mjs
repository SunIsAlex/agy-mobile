// The bridge's end of a keeper (keeper.mjs), which runs one agent process detached from the bridge.
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { connectKeeper } from './keeper-ipc.mjs';
import { keeperAlive, readText, signalKeeperTree } from './keeper-process.mjs';

const READ_CHUNK = 256 * 1024; // also the most handled before other work, such as a cancel, gets a turn
const TICK_MS = 1000;
const FAST_POLL_MS = 100; // without a socket, while a reply is likely
const FAST_POLL_FOR_MS = 5000;
const SAVE_OFFSET_MS = 100;
const HARD_KILL_GIVE_UP_MS = 1000;
const readBuffer = Buffer.allocUnsafe(READ_CHUNK); // shared: reads are synchronous and copied out

/**
 * Output is read from the keeper's `out` file; the position after the last line handled is saved
 * in `read`, so a restarted bridge carries on from there. A keeper with a socket (keeper-ipc.mjs)
 * says when there is more and takes input there. One from before that gets input through its
 * pipe, and its folder is watched, with polling because watching misses changes at times.
 */
export class KeeperLink {
  constructor(dir, { onLine, onExit, onTick, reattached = false }) {
    this.dir = dir;
    this.onLine = onLine;
    this.onExit = onExit;
    this.onTick = onTick;
    this.reattached = reattached;
    this.offset = Number(readText(path.join(dir, 'read'))) || 0;
    this.savedOffset = this.offset;
    this.partial = [];
    this.partialBytes = 0;
    this.closed = false;
    this.killRequested = false;
    this.killSentAt = 0;
    this.since = Date.now();
    this.activeUntil = Date.now() + FAST_POLL_FOR_MS;
    this.transport = 'pending'; // then 'connecting', 'socket' or 'pipe'
    this.ipc = null;
    this.input = null;
    this.queued = []; // lines written before the keeper could take them
    this.cachedInfo = null;
    // Our own writes to `read` must not wake us up again.
    try { this.watcher = fs.watch(dir, (_type, name) => { if (name !== 'read') this.poll(); }); } catch {}
    this.timer = setInterval(() => this.poll(true), TICK_MS);
    this.fastTimer = null;
    // Deferred so `this.link = new KeeperLink(...)` completes before an already-exited keeper
    // can trigger onExit() and clear `this.link`.
    queueMicrotask(() => this.poll());
  }

  get info() {
    if (!this.cachedInfo) {
      try { this.cachedInfo = JSON.parse(fs.readFileSync(path.join(this.dir, 'keeper.json'), 'utf8')); } catch {}
    }
    return this.cachedInfo;
  }

  write(line) {
    if (this.closed) return false;
    this.activeUntil = Date.now() + FAST_POLL_FOR_MS;
    if (this.transport === 'pending') this.openTransport();
    if (this.transport === 'socket') this.ipc.input(line);
    else if (this.transport === 'pipe' && this.openPipe()) this.input.write(line + '\n');
    else this.queued.push(line);
    this.scheduleFastPoll();
    return true;
  }

  /** Picks how to talk to the keeper, once it has said (in keeper.json) what it supports. */
  openTransport() {
    const info = this.info;
    if (!info || this.transport !== 'pending') return;
    if (!info.ipc) { this.usePipe(); return; }
    this.transport = 'connecting';
    const lost = () => {
      this.ipc = null;
      if (this.closed) return;
      // The keeper has gone, which polling confirms, or its socket doesn't work: use its pipe.
      this.usePipe();
      this.poll();
    };
    try {
      this.ipc = connectKeeper(this.dir, {
        onConnect: () => {
          if (this.closed) return;
          this.transport = 'socket';
          this.watcher?.close();
          this.watcher = null;
          for (const line of this.queued.splice(0)) this.ipc.input(line);
          this.poll();
        },
        onDoorbell: () => this.poll(),
        onClose: lost,
      });
    } catch { lost(); }
  }

  usePipe() {
    this.transport = 'pipe';
    this.activeUntil = Date.now() + FAST_POLL_FOR_MS;
    this.openPipe();
    this.scheduleFastPoll();
  }

  /**
   * Opens the keeper's pipe without blocking (a blocking open waits forever if the keeper never
   * reads it, and a stuck thread keeps Node from exiting). Fails until the keeper is reading.
   */
  openPipe() {
    if (this.input) return true;
    if (this.closed) return false;
    let fd;
    try { fd = fs.openSync(path.join(this.dir, 'in'), fs.constants.O_WRONLY | fs.constants.O_NONBLOCK); } catch { return false; }
    this.input = new net.Socket({ fd, readable: false, writable: true });
    this.input.on('error', () => {});
    for (const line of this.queued.splice(0)) this.input.write(line + '\n');
    return true;
  }

  /** Polls faster while something is expected soon and nothing would tell us about it. */
  scheduleFastPoll() {
    if (this.fastTimer || this.closed || this.transport === 'socket') return;
    if (Date.now() >= this.activeUntil) return;
    const wait = this.transport === 'pipe' ? FAST_POLL_MS : 20;
    this.fastTimer = setTimeout(() => { this.fastTimer = null; this.poll(); this.scheduleFastPoll(); }, wait);
    this.fastTimer.unref?.();
  }

  kill(signal = 'SIGTERM') {
    const info = this.info;
    if (!info?.pid) { this.killRequested = true; return; } // not started yet; poll() kills it
    if (!this.killSentAt) this.killSentAt = Date.now();
    try { this.input?.end(); } catch {}
    signalKeeperTree(info, signal);
  }

  /**
   * Ends the agent now, giving it no chance to clean up. onExit follows within about
   * HARD_KILL_GIVE_UP_MS whatever state the agent and its keeper are in.
   */
  hardKill() {
    if (this.closed || this.hardKilledAt) return;
    this.hardKilledAt = this.killSentAt = Date.now();
    const viaKeeper = this.transport === 'socket';
    if (viaKeeper) this.ipc.control({ op: 'kill' }); // it records the exit and all output first
    else signalKeeperTree(this.info, 'SIGKILL');
    const check = () => {
      if (this.closed) return;
      const waited = Date.now() - this.hardKilledAt;
      if (viaKeeper && waited >= HARD_KILL_GIVE_UP_MS / 2) signalKeeperTree(this.info, 'SIGKILL');
      this.poll();
      if (this.closed) return;
      const pid = this.info?.pid;
      if (waited >= HARD_KILL_GIVE_UP_MS || (pid && !keeperAlive(pid, this.dir))) {
        signalKeeperTree(this.info, 'SIGKILL');
        this.finish(null, 'SIGKILL');
        return;
      }
      setTimeout(check, 40);
    };
    setTimeout(check, 40);
  }

  /** Stops reading (the bridge is shutting down); the keeper and the agent keep running. */
  close() {
    this.closed = true;
    clearInterval(this.timer);
    clearTimeout(this.fastTimer);
    this.saveOffset(true);
    this.watcher?.close();
    this.input?.end();
    this.ipc?.close();
  }

  poll(tick = false) {
    if (this.closed || this.polling) return;
    this.polling = true;
    try {
      // Checked before reading: once exit.json exists, `out` is complete.
      const exited = fs.existsSync(path.join(this.dir, 'exit.json'));
      if (this.transport === 'pending') this.openTransport();
      else if (this.transport === 'pipe' && this.queued.length) this.openPipe();
      const more = this.read();
      if (this.closed) return;
      if (more) { setImmediate(() => this.poll()); if (!tick) return; }
      if (tick) this.onTick?.();
      if (this.closed || more) return;
      const info = this.info;
      const pid = info?.pid;
      if (pid && this.killRequested) { this.killRequested = false; this.kill('SIGTERM'); }
      if (exited) {
        let code = null, signal = null;
        try { ({ code, signal } = JSON.parse(fs.readFileSync(path.join(this.dir, 'exit.json'), 'utf8'))); } catch {}
        this.finish(code, signal);
      } else if (tick && this.killSentAt > 0 && Date.now() - this.killSentAt >= 3500) {
        signalKeeperTree(info, 'SIGKILL');
        if (!pid || !keeperAlive(pid, this.dir)) this.finish(null, 'SIGKILL');
      } else if ((tick || this.reattached) && pid && !keeperAlive(pid, this.dir) && !fs.existsSync(path.join(this.dir, 'exit.json'))) {
        this.finish(null, 'SIGKILL'); // the keeper itself was killed (or its PID was reused after reboot)
      } else if (tick && (!fs.existsSync(this.dir) || (!pid && Date.now() - this.since > 15_000))) {
        // The folder was removed under us, or the keeper never started: nothing will ever answer.
        this.finish(null, 'SIGKILL');
      }
    } finally {
      this.polling = false;
    }
  }

  /** Handles up to READ_CHUNK bytes of new output. Returns whether there may be more. */
  read() {
    let n = 0;
    try {
      const fd = fs.openSync(path.join(this.dir, 'out'), 'r');
      try { n = fs.readSync(fd, readBuffer, 0, READ_CHUNK, this.offset + this.partialBytes); } finally { fs.closeSync(fd); }
    } catch { return false; }
    if (!n) return false;
    this.activeUntil = Date.now() + FAST_POLL_FOR_MS;
    const chunk = Buffer.from(readBuffer.subarray(0, n)); // onLine may end up back in here for another link
    let from = 0;
    let nl;
    while (!this.closed && (nl = chunk.indexOf(10, from)) >= 0) {
      const tail = chunk.subarray(from, nl);
      const line = this.partial.length ? Buffer.concat([...this.partial, tail]) : tail;
      this.partial = [];
      this.partialBytes = 0;
      from = nl + 1;
      this.offset += line.length + 1;
      this.onLine(line.toString('utf8'));
    }
    if (from < n) { this.partial.push(chunk.subarray(from)); this.partialBytes += n - from; }
    this.saveOffset();
    this.scheduleFastPoll();
    return n === READ_CHUNK;
  }

  /** Saves the position at most every SAVE_OFFSET_MS, as this can follow every few tokens. */
  saveOffset(now = false) {
    if (now) { clearTimeout(this.saveTimer); this.saveTimer = null; }
    if (this.offset === this.savedOffset || this.saveTimer) return;
    const save = () => {
      this.saveTimer = null;
      if (this.offset === this.savedOffset) return;
      this.savedOffset = this.offset;
      this.savedAt = Date.now();
      // The folder can vanish under us (see poll()); the next tick notices and ends the link.
      try { fs.writeFileSync(path.join(this.dir, 'read'), String(this.offset)); } catch {}
    };
    if (now || Date.now() - (this.savedAt ?? 0) >= SAVE_OFFSET_MS) save();
    else this.saveTimer = setTimeout(save, SAVE_OFFSET_MS);
  }

  finish(code, signal) {
    if (this.closed) return;
    while (this.read() && !this.closed); // whatever is left
    if (this.closed) return;
    const err = readText(path.join(this.dir, 'err')).slice(-4000);
    this.close();
    fs.rmSync(this.dir, { recursive: true, force: true });
    this.onExit(code, signal, err);
  }
}
