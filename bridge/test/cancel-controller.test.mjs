import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CancelController } from '../cancel-controller.mjs';

const timings = { nudgeMs: 90, forceMs: 210, handoffMs: 45, quietMs: 120, repeatMs: 75 };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms * 3));
function setup() {
  const calls = [];
  const cancel = new CancelController({
    timings,
    onNudge: () => calls.push('nudge'),
    onForce: (why) => { calls.push(`force:${why}`); cancel.settle(); },
    onQuiet: () => { calls.push('quiet'); cancel.settle(); },
  });
  return { cancel, calls };
}

test('CancelController: a prompt settle stops the ladder, and only earlier turns are cancelled', async () => {
  const { cancel, calls } = setup();
  const turn = cancel.begin();
  assert.equal(cancel.admit(), true);
  assert.equal(cancel.request(), 'started');
  const next = cancel.begin();
  assert.deepEqual([turn.cancelled, next.cancelled, cancel.admit()], [true, false, false]);
  assert.equal(cancel.settle(), true);
  assert.equal(cancel.settle(), false);
  assert.equal(cancel.admit(), true, 'the turn begun meanwhile keeps its output');
  await sleep(100);
  assert.deepEqual(calls, []);
  assert.equal(cancel.timers.size, 0);
});

test('CancelController: escalates once by itself, or as soon as it is asked again', async () => {
  const a = setup();
  a.cancel.begin();
  a.cancel.request();
  await sleep(110);
  assert.deepEqual(a.calls, ['nudge', 'force:timeout']);

  const b = setup();
  b.cancel.begin();
  b.cancel.request();
  assert.equal(b.cancel.request(), 'pending', 'a double tap is one request');
  assert.equal(b.cancel.request({ force: true }), 'forced');
  assert.deepEqual(b.calls, ['force:user']);

  const c = setup();
  c.cancel.begin();
  c.cancel.request();
  await sleep(28);
  assert.equal(c.cancel.request(), 'forced', 'older apps have no force flag');
});

test('CancelController: output after the end stays out until it goes quiet or a turn begins', async () => {
  const { cancel } = setup();
  cancel.begin();
  cancel.request();
  cancel.settle();
  for (let i = 0; i < 4; i++) { assert.equal(cancel.admit(), false); await sleep(15); }
  await sleep(50);
  assert.equal(cancel.admit(), true);
  cancel.begin(); cancel.request(); cancel.settle();
  cancel.begin();
  assert.equal(cancel.admit(), true);
});

test('CancelController: with no reply to wait for, quiet is the end', async () => {
  const { cancel, calls } = setup();
  cancel.begin();
  cancel.request({ awaitReply: false });
  await sleep(20);
  cancel.admit();
  await sleep(28);
  assert.equal(cancel.cancelling, true, 'output put the end off');
  await sleep(20);
  assert.ok(calls.includes('quiet'));
});

test('CancelController: guard lets go at the start or the end of a cancel, and passes results on', async () => {
  const { cancel } = setup();
  const turn = cancel.begin();
  const never = new Promise(() => {});
  const setupDone = cancel.guard(never, turn, 'start');
  let replied = false;
  const reply = cancel.guard(never, turn).then((r) => { replied = true; return r; });
  assert.deepEqual(await cancel.guard(Promise.resolve(5), turn), { value: 5 });
  await assert.rejects(cancel.guard(Promise.reject(new Error('no')), turn), /no/);
  cancel.request();
  assert.deepEqual(await setupDone, { cancelled: true });
  assert.equal(replied, false);
  cancel.settle();
  assert.deepEqual(await reply, { cancelled: true });
  assert.deepEqual(await cancel.guard(never, turn, 'start'), { cancelled: true }, 'already cancelled');
  assert.equal(cancel.waiters.size, 0);
});

test('CancelController: hurry() nudges immediately once and tightens force escalation to handoffMs', async () => {
  const { cancel, calls } = setup();
  cancel.begin();
  cancel.request();
  const t0 = performance.now();
  assert.equal(cancel.hurry(), true);
  assert.deepEqual(calls, ['nudge'], 'hurry nudges synchronously without waiting for nudgeMs');
  assert.equal(cancel.hurry(), true);
  assert.deepEqual(calls, ['nudge'], 'repeated hurry does not double-nudge');
  await sleep(30); // 90ms > handoffMs (45ms) and well under forceMs (210ms)
  const dt = performance.now() - t0;
  assert.deepEqual(calls, ['nudge', 'force:timeout']);
  assert.ok(dt < timings.forceMs, `forced after ${dt.toFixed(0)}ms, should be faster than forceMs=${timings.forceMs}ms`);
  assert.equal(cancel.hurry(), false, 'hurry is a no-op once settled');
});
