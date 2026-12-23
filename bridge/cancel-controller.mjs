// Cancelling a turn, for both bridges (ccm-bridge.mjs and v2/session-manager.mjs).
//
// One CancelController per session. It owns the three things a cancel needs and nothing else:
// which turns are cancelled (tokens), whether the agent's output may still be shown (the fence),
// and what to do when the agent doesn't stop (the escalation ladder). It knows nothing about
// ACP, processes or the app; those are the callbacks.
//
//   idle ── request() ──> cancelling ── settle() ──> quarantine ── next begin() / quiet ──> idle
//                           │ nudgeMs: onNudge()   (ask again, signal the turn's own tools)
//                           │ forceMs, or request({force}), or a second plain request: onForce()
//
// Invariants:
//   - Every token issued before a request() is cancelled for good; tokens issued after it never are.
//   - From request() until settle(), and for quietMs after, admit() is false.
//   - onForce() runs at most once per cancel, and no timer outlives settle().

const positive = (v, fallback) => (Number(v) > 0 ? Number(v) : fallback);

/** Escalation timings, overridable by environment for tests and slow machines. */
export function cancelTimings(env = process.env) {
  return {
    nudgeMs: positive(env.CCM_CANCEL_NUDGE_MS, 800),
    forceMs: positive(env.CCM_CANCEL_FORCE_MS, 3000),
    handoffMs: positive(env.CCM_CANCEL_HANDOFF_MS, 500),
    quietMs: positive(env.CCM_CANCEL_QUIET_MS, 400),
    repeatMs: positive(env.CCM_CANCEL_REPEAT_MS, 600),
  };
}

export class CancelController {
  constructor({ onNudge = () => {}, onForce = () => {}, onQuiet = () => {}, timings = cancelTimings(), now = Date.now } = {}) {
    this.callbacks = { onNudge, onForce, onQuiet };
    this.timings = timings;
    this.now = now;
    this.generation = 0;
    this.cancelledThrough = 0; // tokens up to this generation are cancelled
    this.cancelling = false;
    this.forced = false;
    this.nudged = false;
    this.requestedAt = 0;
    this.forceAt = 0;
    this.quarantineUntil = 0;
    this.awaitReply = true;
    this.timers = new Map();
    this.waiters = new Set(); // guard() promises to release when a cancel starts or settles
  }

  /** Marks the start of a turn. The token says whether that turn has since been cancelled. */
  begin() {
    const generation = ++this.generation;
    if (!this.cancelling) this.quarantineUntil = 0;
    const owner = this;
    return { generation, get cancelled() { return generation <= owner.cancelledThrough; } };
  }

  /**
   * Asks for everything running to be cancelled.
   * [awaitReply]: false when no reply will mark the end (a turn the agent began by itself), so
   * the end is output going quiet.
   * Returns 'started' (send the cancel now), 'forced' (onForce has run) or 'pending' (a repeat
   * too soon after the first to be anything but a double tap, or already forced).
   */
  request({ force = false, awaitReply = true } = {}) {
    if (!this.cancelling) {
      this.cancelling = true;
      this.forced = false;
      this.nudged = false;
      this.requestedAt = this.now();
      this.cancelledThrough = this.generation;
      this.awaitReply = awaitReply;
      this.release('start');
      if (force) { this.escalate('user'); return 'forced'; }
      this.arm('nudge', this.timings.nudgeMs, () => this.nudge());
      this.forceAt = this.requestedAt + this.timings.forceMs;
      this.arm('force', this.timings.forceMs, () => this.escalate('timeout'));
      if (!awaitReply) this.armQuiet();
      return 'started';
    }
    if (this.forced) return 'pending';
    // Older apps have no force flag: tapping stop again after a moment means the same.
    if (!force && this.now() - this.requestedAt < this.timings.repeatMs) return 'pending';
    this.escalate('user');
    return 'forced';
  }

  nudge() {
    if (!this.cancelling || this.forced || this.nudged) return;
    this.nudged = true;
    clearTimeout(this.timers.get('nudge'));
    this.timers.delete('nudge');
    this.callbacks.onNudge();
  }

  /**
   * Called when a new user message is waiting on this cancel to finish: nudges immediately
   * and tightens the force deadline so the new turn is not stalled for the full forceMs wait.
   */
  hurry() {
    if (!this.cancelling || this.forced) return false;
    if (!this.nudged) this.nudge();
    if (!this.cancelling || this.forced) return true;
    const handoffMs = positive(this.timings.handoffMs, 500);
    const targetAt = this.now() + handoffMs;
    if (!this.forceAt || targetAt < this.forceAt) {
      this.forceAt = targetAt;
      this.arm('force', handoffMs, () => this.escalate('timeout'));
    }
    return true;
  }

  escalate(reason) {
    if (!this.cancelling || this.forced) return;
    this.forced = true;
    this.forceAt = 0;
    this.clearTimers();
    this.callbacks.onForce(reason);
  }

  /** Whether output arriving now may be shown. Dropped output extends the wait for quiet. */
  admit() {
    if (this.cancelling) {
      if (!this.awaitReply && !this.forced) this.armQuiet();
      return false;
    }
    if (this.quarantineUntil > this.now()) {
      this.quarantineUntil = this.now() + this.timings.quietMs;
      return false;
    }
    return true;
  }

  /** The cancelled turn is over. Returns false if there was no cancel to settle. */
  settle() {
    if (!this.cancelling) return false;
    this.cancelling = false;
    this.nudged = false;
    this.forceAt = 0;
    this.clearTimers();
    // A turn begun meanwhile (a message sent while stopping) must not lose its own output.
    this.quarantineUntil = this.generation > this.cancelledThrough ? 0 : this.now() + this.timings.quietMs;
    this.release('settle');
    return true;
  }

  /**
   * Waits for [promise], or until the cancel gets there first: as soon as it starts with
   * [until] 'start' (setup nobody needs any more), or once it settles with 'settle' (a reply
   * that may never come). Resolves to {cancelled: true} or {value}; rejects as [promise] does.
   */
  guard(promise, token, until = 'settle') {
    return new Promise((resolve, reject) => {
      const waiter = { token, until, resolve: () => resolve({ cancelled: true }) };
      const done = (fn) => (value) => { this.waiters.delete(waiter); fn(value); };
      promise.then(done((value) => resolve({ value })), done(reject));
      if (until === 'start' && token.cancelled) waiter.resolve();
      else this.waiters.add(waiter);
    });
  }

  release(stage) {
    for (const w of [...this.waiters]) {
      if (!w.token.cancelled || (stage === 'start' && w.until !== 'start')) continue;
      this.waiters.delete(w);
      w.resolve();
    }
  }

  arm(name, ms, fn) {
    clearTimeout(this.timers.get(name));
    const timer = setTimeout(() => { this.timers.delete(name); fn(); }, ms);
    timer.unref?.();
    this.timers.set(name, timer);
  }

  armQuiet() { this.arm('quiet', this.timings.quietMs, () => this.callbacks.onQuiet()); }

  clearTimers() {
    for (const t of this.timers.values()) clearTimeout(t);
    this.timers.clear();
  }
}
