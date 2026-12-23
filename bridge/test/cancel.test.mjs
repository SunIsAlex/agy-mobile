// Cancelling a turn, end to end, on both bridges: ccm-bridge.mjs with keepers (v1) and the daemon (v2).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
// CCM_TEST_BRIDGE: another copy of ccm-bridge.mjs to run these against, for comparison.
const bridgeEntry = process.env.CCM_TEST_BRIDGE ?? path.join(here, '..', 'ccm-bridge.mjs');
const fakeAcp = path.join(here, 'fake-acp.mjs');
const NUDGE_MS = 400;
const FORCE_MS = 1200;
const HANDOFF_MS = 220;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

async function startBridge(engine, extraEnv = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), `cancel-${engine}-`));
  const stateDir = path.join(tmp, 'state');
  const repo = path.join(tmp, 'repo');
  const logFile = path.join(tmp, 'acp.jsonl');
  fs.mkdirSync(repo);
  const sh = ['/bin/sh', '/system/bin/sh'].find((p) => fs.existsSync(p));
  const agy = path.join(tmp, 'agy');
  fs.writeFileSync(agy, `#!${sh}\nexec "${process.execPath}" "${fakeAcp}" "$@"\n`, { mode: 0o755 });
  const env = { ...process.env };
  for (const k of ['AGY_SESSION_ID', 'ANTIGRAVITY_CONVERSATION_ID', 'GEMINI_API_KEY', 'CCM_LEGACY_PROTO']) delete env[k];
  Object.assign(env, {
    CCM_ROOT: '0', CCM_DISABLE_WAKELOCK: '1', CCM_AGY_PROTOCOL: 'acp', CCM_AGY_BIN: agy,
    CCM_BRIDGE_ENGINE: engine === 'v2' ? 'acp' : 'v1',
    CCM_AGY_DIR: path.join(tmp, 'agy-data'), CLAUDE_CONFIG_DIR: path.join(tmp, 'claude'), CLOUDSDK_CONFIG: tmp,
    FAKE_ACP_LOG: logFile, CCM_CANCEL_NUDGE_MS: String(NUDGE_MS), CCM_CANCEL_FORCE_MS: String(FORCE_MS), CCM_CANCEL_HANDOFF_MS: String(HANDOFF_MS), ...extraEnv,
  });
  let proc;
  let socket;
  const b = {
    repo,
    msgs: [], // everything received, in order, as {at, ...message}
    log: () => { try { return fs.readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l)); } catch { return []; } },
    async open() {
      proc = spawn(process.execPath, [bridgeEntry, '--port', '0', '--roots', repo, '--state-dir', stateDir], { env, stdio: ['ignore', 'pipe', 'inherit'] });
      const port = await new Promise((resolve, reject) => {
        proc.once('exit', (c) => reject(new Error(`bridge exited (${c})`)));
        let text = '';
        proc.stdout.on('data', (d) => { text += d; const m = text.match(/listening on \S+:(\d+)/); if (m) resolve(Number(m[1])); });
      });
      socket = net.connect(port, '127.0.0.1');
      socket.setNoDelay(true);
      let buf = '';
      socket.setEncoding('utf8').on('data', (c) => {
        buf += c;
        let nl;
        while ((nl = buf.indexOf('\n')) >= 0) { b.msgs.push({ at: performance.now(), ...JSON.parse(buf.slice(0, nl)) }); buf = buf.slice(nl + 1); }
      });
      b.send({ op: 'hello', token: fs.readFileSync(path.join(stateDir, 'token'), 'utf8').trim() });
      await b.wait((m) => m.ev === 'hello', 0);
    },
    send: (o) => socket.write(JSON.stringify(o) + '\n'),
    /** The first message at or after index [from] that matches. */
    async wait(match, from, ms = 8000) {
      for (const end = performance.now() + ms; ;) {
        const found = b.msgs.slice(from).find(match);
        if (found) return found;
        if (performance.now() > end) throw new Error(`timed out waiting for ${match}`);
        await sleep(2);
      }
    },
    async stopBridge() {
      socket.destroy();
      proc.kill('SIGTERM');
      await new Promise((r) => (proc.exitCode !== null || proc.signalCode ? r() : proc.once('exit', r)));
    },
    async close() {
      await b.stopBridge();
      const keepers = path.join(stateDir, 'keepers');
      for (const id of fs.existsSync(keepers) ? fs.readdirSync(keepers) : []) {
        try { process.kill(JSON.parse(fs.readFileSync(path.join(keepers, id, 'keeper.json'), 'utf8')).pid, 'SIGTERM'); } catch {}
      }
      await sleep(200);
      for (const pid of new Set(b.log().flatMap((e) => [e.pid, e.toolPid ?? e.pid]))) if (alive(pid)) { try { process.kill(pid, 'SIGKILL'); } catch {} }
      fs.rmSync(tmp, { recursive: true, force: true });
    },
  };
  await b.open();
  return b;
}

let nextRef = 1;
const isCli = (sid, type) => (m) => m.ev === 'cli' && m.sid === sid && m.msg.type === type;
const isStatus = (sid, status) => (m) => m.ev === 'session' && m.session.id === sid && m.session.status === status;
const isStopping = (sid) => (m) => m.ev === 'session' && m.session.id === sid && m.session.stopping === true;

async function begin(b, prompt) {
  const ref = nextRef++;
  const from = b.msgs.length;
  b.send({ op: 'start', ref, cwd: b.repo, prompt, mode: 'default' });
  const sid = (await b.wait((m) => m.ev === 'started' && m.ref === ref, from)).session.id;
  b.send({ op: 'subscribe', sid });
  await b.wait((m) => m.ev === 'history' && m.sid === sid, from);
  return { sid, from };
}

async function interrupt(b, sid, extra = {}) {
  const from = b.msgs.length;
  const at = performance.now();
  b.send({ op: 'interrupt', sid, ...extra });
  return { from, idle: async () => (await b.wait(isStatus(sid, 'idle'), from)).at - at, stopping: async () => (await b.wait(isStopping(sid), from)).at - at };
}

/** Sends [text] and checks the answer is to it, whole, and the only thing that comes. Returns agy's pid. */
async function answers(b, sid, text) {
  const from = b.msgs.length;
  b.send({ op: 'send', sid, text });
  return answered(b, sid, text, from);
}
async function answered(b, sid, text, from) {
  const reply = await b.wait((m) => isCli(sid, 'assistant')(m) && JSON.stringify(m.msg).includes('ACK pid='), from);
  assert.ok(JSON.stringify(reply.msg).includes(text));
  const end = await b.wait((m) => isCli(sid, 'result')(m) && m.msg.subtype !== 'cancelled', from);
  assert.equal(end.msg.subtype, 'success');
  await b.wait(isStatus(sid, 'idle'), b.msgs.indexOf(end));
  return Number(JSON.stringify(reply.msg).match(/ACK pid=(\d+)/)[1]);
}

function checkEnded(b, sid, from) {
  const results = b.msgs.slice(from).filter(isCli(sid, 'result'));
  assert.deepEqual(results.map((m) => m.msg.subtype), ['cancelled']);
  assert.equal(b.msgs.slice(from).some((m) => m.ev === 'session' && m.session.id === sid && m.session.status === 'error'), false);
}

const scenarios = {
  async 'while output streams: instant, nothing after it shows, the next turn is clean'(b, t) {
    const { sid, from } = await begin(b, 'CANCEL_TAIL');
    await b.wait(isCli(sid, 'stream_event'), from);
    const stop = await interrupt(b, sid);
    const seen = await stop.stopping();
    const idle = await stop.idle();
    t.diagnostic(`acknowledged after ${seen.toFixed(1)} ms; agy, which talks on for 100 ms, done after ${idle.toFixed(1)} ms`);
    assert.ok(seen < 150, `${seen} ms`);
    checkEnded(b, sid, from);
    const cut = b.msgs.findIndex((m) => isCli(sid, 'result')(m));
    await sleep(100);
    assert.equal(b.msgs.slice(cut + 1).some((m) => isCli(sid, 'stream_event')(m)), false);
    await answers(b, sid, 'next please');
    const text = JSON.stringify(b.msgs.slice(from));
    assert.ok(!text.includes('LATE'));
    assert.ok(b.msgs.slice(from).some((m) => isCli(sid, 'assistant')(m) && JSON.stringify(m.msg).includes('early')), 'what was said is kept');
  },
  async 'while waiting for permission: the request is withdrawn and agy is answered'(b, t) {
    await blockedOnUser(b, t, 'HOLD_FOR_REPLY USE_TOOL', { outcome: { outcome: 'cancelled' } });
  },
  async 'while waiting for an answer to a question'(b, t) {
    await blockedOnUser(b, t, 'HOLD_FOR_REPLY ASK_CHOICE_BOX', { action: 'cancel' });
  },
  async 'while a command runs: the command is ended, and agy survives'(b, t) {
    const { sid, from } = await begin(b, 'CANCEL_AFTER_TOOL');
    await b.wait((m) => isCli(sid, 'assistant')(m) && JSON.stringify(m.msg).includes('sleep 60'), from);
    const tool = b.log().findLast((e) => e.event === 'tool');
    const stop = await interrupt(b, sid);
    const idle = await stop.idle();
    t.diagnostic(`idle after ${idle.toFixed(0)} ms (nudge at ${NUDGE_MS})`);
    assert.ok(idle < FORCE_MS, `${idle} ms`);
    assert.equal(alive(tool.toolPid), false);
    checkEnded(b, sid, from);
    const closed = b.msgs.slice(from).find((m) => isCli(sid, 'user')(m) && m.msg.message.content[0]?.type === 'tool_result');
    assert.deepEqual([closed.msg.message.content[0].content, closed.msg.message.content[0].is_error], ['Interrupted', true]);
    assert.equal(await answers(b, sid, 'after the tool'), tool.pid);
  },
  async 'when agy ignores it: ended by force in bounded time, and the task goes on'(b, t) {
    const { sid, from } = await begin(b, 'CANCEL_IGNORED');
    await b.wait(isCli(sid, 'stream_event'), from);
    const { pid } = b.log().findLast((e) => e.event === 'session/prompt');
    const idle = await (await interrupt(b, sid)).idle();
    t.diagnostic(`idle after ${idle.toFixed(0)} ms (force at ${FORCE_MS})`);
    assert.ok(idle >= FORCE_MS - 50 && idle < FORCE_MS + 700, `${idle} ms`);
    checkEnded(b, sid, from);
    assert.notEqual(await answers(b, sid, 'after the force'), pid);
    assert.equal(alive(pid), false);
  },
  async 'asked twice: ended by force at once'(b, t) {
    const { sid, from } = await begin(b, 'CANCEL_IGNORED');
    await b.wait(isCli(sid, 'stream_event'), from);
    await (await interrupt(b, sid)).stopping();
    const idle = await (await interrupt(b, sid, { force: true })).idle();
    t.diagnostic(`idle ${idle.toFixed(1)} ms after the second request`);
    assert.ok(idle < 400, `${idle} ms`);
    await answers(b, sid, 'after two taps');
  },
  async 'a message sent while stopping hurries cancel and is answered fast'(b, t) {
    const { sid, from } = await begin(b, 'CANCEL_IGNORED');
    await b.wait(isCli(sid, 'stream_event'), from);
    await (await interrupt(b, sid)).stopping();
    const sentAt = performance.now();
    await answers(b, sid, 'sent while stopping');
    const elapsed = performance.now() - sentAt;
    t.diagnostic(`answered after ${elapsed.toFixed(0)} ms (handoff=${HANDOFF_MS} ms, force=${FORCE_MS} ms)`);
    assert.ok(elapsed < FORCE_MS, `expected fast handoff (< ${FORCE_MS} ms), got ${elapsed.toFixed(0)} ms`);
  },
  async 'with nothing running it changes nothing'(b) {
    const { sid, from } = await begin(b, 'hello there');
    await answered(b, sid, 'hello there', from);
    await (await interrupt(b, sid)).idle();
    await answers(b, sid, 'still fine');
  },
};

async function blockedOnUser(b, t, prompt, expected) {
  const { sid, from } = await begin(b, prompt);
  const { request } = await b.wait((m) => m.ev === 'approval' && m.sid === sid, from);
  const logged = b.log().length;
  const idle = await (await interrupt(b, sid)).idle();
  t.diagnostic(`idle after ${idle.toFixed(1)} ms`);
  assert.ok(idle < NUDGE_MS, `${idle} ms`);
  await b.wait((m) => m.ev === 'approval_done' && m.requestId === request.request_id, from);
  const after = b.log().slice(logged).filter((e) => ['session/cancel', 'reply'].includes(e.event));
  assert.deepEqual(after.map((e) => e.event), ['session/cancel', 'reply'], 'the cancel comes first');
  assert.deepEqual(after[1].result, expected);
  checkEnded(b, sid, from);
  await answers(b, sid, 'after the question');
}

test('cancel', { concurrency: true }, async (t) => {
  await Promise.all(['v1', 'v2'].flatMap((engine) => [
    t.test(engine, async (t) => {
      const b = await startBridge(engine);
      try {
        for (const [name, run] of Object.entries(scenarios)) await t.test(name, (t) => run(b, t));
      } finally { await b.close(); }
    }),
    t.test(`${engine} while agy starts: instant, and the prompt never runs`, async (t) => {
      const b = await startBridge(engine, { FAKE_ACP_START_DELAY_MS: '1200' });
      try {
        const { sid, from } = await begin(b, 'never mind this');
        await sleep(400);
        const idle = await (await interrupt(b, sid)).idle();
        t.diagnostic(`idle after ${idle.toFixed(1)} ms`);
        assert.ok(idle < 200, `${idle} ms`);
        checkEnded(b, sid, from);
        await answers(b, sid, 'the real one');
        assert.deepEqual(b.log().filter((e) => e.event === 'session/prompt').map((e) => e.text), ['the real one']);
        assert.equal(b.log().filter((e) => e.event === 'session/new').length, 1);
      } finally { await b.close(); }
    }),
  ]).concat([
    t.test('v1 overlapping prompt during background task stays working and cancels cleanly', async () => {
      const b = await startBridge('v1');
      try {
        const { sid, from } = await begin(b, 'BG_HOLD');
        await b.wait((m) => isCli(sid, 'stream_event')(m) && String(m.msg.text_delta).includes('waiting on background'), from);
        const followFrom = b.msgs.length;
        // Follow-up triggers BG_HOLD to return end_turn immediately while CANCEL_TAIL stays active.
        b.send({ op: 'send', sid, text: 'CANCEL_TAIL follow-up' });
        await b.wait((m) => isCli(sid, 'stream_event')(m) && String(m.msg.text_delta).includes('early'), followFrom);
        // Must NOT have emitted a premature result/success or flipped to idle while the follow-up is running.
        assert.equal(b.msgs.slice(followFrom).some(isCli(sid, 'result')), false, 'no premature result while follow-up runs');
        assert.equal(b.msgs.slice(followFrom).some(isStatus(sid, 'idle')), false, 'must stay working while follow-up runs');
        await (await interrupt(b, sid)).idle();
        await answers(b, sid, 'after bg follow-up cancel');
      } finally { await b.close(); }
    }),
    t.test('v1 after the bridge restarts mid-turn', async () => {
      const b = await startBridge('v1');
      try {
        const { sid, from } = await begin(b, 'CANCEL_TAIL');
        await b.wait(isCli(sid, 'stream_event'), from);
        await b.stopBridge();
        await b.open();
        const again = b.msgs.length;
        b.send({ op: 'subscribe', sid });
        await b.wait(isCli(sid, 'stream_event'), again);
        await (await interrupt(b, sid)).idle();
        checkEnded(b, sid, again);
        await answers(b, sid, 'after the restart');
        assert.ok(!JSON.stringify(b.msgs).includes('LATE'));
        assert.equal(new Set(b.log().filter((e) => e.event === 'session/prompt').map((e) => e.pid)).size, 1);
      } finally { await b.close(); }
    }),
  ]));
});
