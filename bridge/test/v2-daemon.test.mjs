import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const bridgeEntry = path.join(here, '..', 'ccm-bridge.mjs');
const fakeAcp = path.join(here, 'fake-acp.mjs');

function freePort() {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

function fakeAgyWrapper(dir) {
  const sh = ['/bin/sh', '/system/bin/sh', '/data/data/com.termux/files/usr/bin/sh'].find((p) => fs.existsSync(p));
  const file = path.join(dir, 'agy');
  fs.writeFileSync(file, `#!${sh}\nexec "${process.execPath}" "${fakeAcp}" "$@"\n`, { mode: 0o755 });
  return file;
}

function startV2Daemon(stateDir, roots, port, env = {}) {
  const proc = spawn(process.execPath, [bridgeEntry, '--port', String(port), '--roots', roots.join(','), '--state-dir', stateDir], {
    env: {
      ...process.env,
      CCM_ROOT: '0',
      CCM_DISABLE_WAKELOCK: '1',
      CCM_AGY_DIR: path.join(path.dirname(stateDir), 'agy-data'),
      CLAUDE_CONFIG_DIR: path.join(path.dirname(stateDir), 'claude-config'),
      ...env,
      CCM_AGY_BIN: fakeAgyWrapper(path.dirname(stateDir)),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return new Promise((resolve, reject) => {
    let errBuf = '';
    proc.stderr.on('data', (d) => { errBuf += d.toString(); });
    proc.stdout.on('data', (d) => {
      if (d.toString().includes('ccm-bridge listening')) resolve(proc);
    });
    proc.once('exit', (code) => reject(new Error(`Daemon exited (${code}): ${errBuf}`)));
  });
}

async function stopDaemon(proc) {
  if (!proc || proc.exitCode !== null) return;
  proc.kill('SIGTERM');
  await new Promise((r) => proc.once('exit', r));
}

function connectWs(port, token = null) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1');
    const wsKey = randomBytes(16).toString('base64');
    const expectedAccept = createHash('sha1').update(wsKey + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    let upgraded = false;
    let buf = Buffer.alloc(0);
    const queue = [];
    const waiters = [];

    const deliver = (obj) => {
      const idx = waiters.findIndex((w) => w.pred(obj));
      if (idx >= 0) {
        const [w] = waiters.splice(idx, 1);
        w.resolve(obj);
      } else {
        queue.push(obj);
      }
    };

    const sendFrame = (opcode, payloadBuf) => {
      const len = payloadBuf.length;
      const mask = randomBytes(4);
      const header = len < 126
        ? Buffer.from([0x80 | opcode, 0x80 | len])
        : (len < 65536
          ? Buffer.concat([Buffer.from([0x80 | opcode, 0x80 | 126]), Buffer.from([(len >> 8) & 0xff, len & 0xff])])
          : (() => {
            const b = Buffer.allocUnsafe(10);
            b[0] = 0x80 | opcode;
            b[1] = 0x80 | 127;
            b.writeBigUInt64BE(BigInt(len), 2);
            return b;
          })());
      const masked = Buffer.from(payloadBuf);
      for (let i = 0; i < masked.length; i++) masked[i] ^= mask[i & 3];
      socket.write(Buffer.concat([header, mask, masked]));
    };

    const parseFrames = () => {
      while (buf.length >= 2) {
        const b0 = buf[0];
        const b1 = buf[1];
        const opcode = b0 & 0x0f;
        let len = b1 & 0x7f;
        let off = 2;
        if (len === 126) {
          if (buf.length < 4) return;
          len = buf.readUInt16BE(2);
          off = 4;
        } else if (len === 127) {
          if (buf.length < 10) return;
          len = Number(buf.readBigUInt64BE(2));
          off = 10;
        }
        if (buf.length < off + len) return;
        const payload = buf.subarray(off, off + len);
        buf = buf.subarray(off + len);
        if (opcode === 0x8) { socket.end(); return; }
        if (opcode === 0x9) { sendFrame(0xA, payload); continue; }
        if (opcode === 0x1 || opcode === 0x2) {
          deliver(JSON.parse(payload.toString('utf8')));
        }
      }
    };

    socket.on('connect', () => {
      const headers = [
        'GET /ws HTTP/1.1',
        `Host: 127.0.0.1:${port}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Key: ${wsKey}`,
        'Sec-WebSocket-Version: 13',
        ...(token ? [`Authorization: Bearer ${token}`] : []),
        '', '',
      ].join('\r\n');
      socket.write(headers);
    });

    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (!upgraded) {
        const endIdx = buf.indexOf('\r\n\r\n');
        if (endIdx < 0) return;
        const headerStr = buf.subarray(0, endIdx).toString('latin1');
        buf = buf.subarray(endIdx + 4);
        if (!headerStr.includes('101') || !headerStr.includes(expectedAccept)) {
          socket.destroy();
          return reject(new Error(`WebSocket upgrade failed: ${headerStr.split('\r\n')[0]}`));
        }
        upgraded = true;
        resolve({
          send: (obj) => sendFrame(0x1, Buffer.from(JSON.stringify(obj), 'utf8')),
          next: (pred = () => true, timeoutMs = 4000, label = '') => {
            const idx = queue.findIndex(pred);
            if (idx >= 0) return Promise.resolve(queue.splice(idx, 1)[0]);
            const err = new Error(`Timeout waiting for WS message ${label}`);
            return new Promise((res, rej) => {
              const t = setTimeout(() => rej(err), timeoutMs);
              waiters.push({ pred, resolve: (m) => { clearTimeout(t); res(m); } });
            });
          },
          close: () => socket.destroy(),
        });
      }
      parseFrames();
    });
    socket.on('error', reject);
  });
}

function connectNdjson(port) {
  return new Promise((resolve) => {
    const socket = net.connect(port, '127.0.0.1');
    socket.setEncoding('utf8');
    let buf = '';
    const queue = [];
    const waiters = [];
    socket.on('data', (c) => {
      buf += c;
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (!line.trim()) continue;
        const obj = JSON.parse(line);
        const idx = waiters.findIndex((w) => w.pred(obj));
        if (idx >= 0) {
          const [w] = waiters.splice(idx, 1);
          w.resolve(obj);
        } else {
          queue.push(obj);
        }
      }
    });
    socket.on('connect', () => resolve({
      send: (obj) => socket.write(JSON.stringify(obj) + '\n'),
      next: (pred = () => true, timeoutMs = 8000) => {
        const idx = queue.findIndex(pred);
        if (idx >= 0) return Promise.resolve(queue.splice(idx, 1)[0]);
        return new Promise((res, rej) => {
          const t = setTimeout(() => rej(new Error('Timeout waiting for NDJSON message')), timeoutMs);
          waiters.push({ pred, resolve: (m) => { clearTimeout(t); res(m); } });
        });
      },
      close: () => socket.destroy(),
    }));
  });
}

test('v2 daemon: WebSocket + NDJSON dual transport, SQLite migration, single-process multi-cwd, hot switches, HTTP images, afterSeq delta, & clientMsgId', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-v2-core-'));
  const stateDir = path.join(tmp, 'state');
  const repoA = path.join(tmp, 'repos', 'alpha');
  const repoB = path.join(tmp, 'repos', 'beta');
  const acpLog = path.join(tmp, 'acp-calls.jsonl');
  fs.mkdirSync(repoA, { recursive: true });
  fs.mkdirSync(repoB, { recursive: true });

  // Seed a legacy v1 session on disk to test lossless startup migration into SQLite WAL
  const legacyId = 'legacy-sess-001';
  const legacySessionsDir = path.join(stateDir, 'sessions');
  fs.mkdirSync(legacySessionsDir, { recursive: true });
  fs.writeFileSync(path.join(legacySessionsDir, `${legacyId}.json`), JSON.stringify({
    id: legacyId,
    cliSessionId: legacyId,
    cwd: repoA,
    title: 'Legacy Task',
    model: 'gemini-4-neon',
    mode: 'bypassPermissions',
    status: 'working', // stale 'working' must normalize to 'idle'
    createdAt: Date.now() - 60_000,
    updatedAt: Date.now() - 10_000,
  }));
  fs.writeFileSync(path.join(legacySessionsDir, `${legacyId}.jsonl`), [
    JSON.stringify({ type: 'user', message: { role: 'user', content: 'Old user question' }, uuid: 'u1' }),
    JSON.stringify({
      type: 'assistant',
      uuid: 'a1',
      billing: 'sub',
      message: { id: 'msg-old-1', role: 'assistant', model: 'gemini-4-neon', content: [{ type: 'text', text: 'Old answer' }], usage: { input_tokens: 500, output_tokens: 50, cache_read_tokens: 100 } },
    }),
  ].join('\n') + '\n');

  const pngPath = path.join(repoA, 'shot.png');
  const pngBytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
  fs.writeFileSync(pngPath, pngBytes);

  const port = await freePort();
  let proc = await startV2Daemon(stateDir, [repoA, repoB], port, { FAKE_ACP_LOG: acpLog });
  try {
    const token = fs.readFileSync(path.join(stateDir, 'token'), 'utf8').trim();

    // 1. Verify /health HTTP endpoint
    const healthRes = await fetch(`http://127.0.0.1:${port}/health`);
    assert.equal(healthRes.status, 200);
    const health = await healthRes.json();
    assert.equal(health.engine, 'v2');
    assert.equal(health.protocol, 'acp');
    assert.equal(health.totalSessions, 1);

    // 2. Connect via RFC 6455 WebSocket & verify migrated legacy session
    const ws = await connectWs(port, token);
    ws.send({ op: 'hello', token });
    const hello = await ws.next((m) => m.ev === 'hello');
    assert.equal(hello.engine, 'v2');
    assert.equal(hello.transport, 'ws');
    assert.ok(hello.capabilities.includes('delta_sync'));
    const sessEv = await ws.next((m) => m.ev === 'sessions');
    const migrated = sessEv.sessions.find((s) => s.id === legacyId);
    assert.ok(migrated);
    assert.equal(migrated.status, 'idle');
    assert.equal(migrated.inputTokens, 500);
    assert.equal(migrated.outputTokens, 50);

    // 3. Start Session 1 in repoA and Session 2 in repoB on the SAME resident agy acp process
    ws.send({ op: 'start', ref: 1, cwd: repoA, prompt: `Hello A READ_IMAGE:${pngPath}`, mode: 'bypassPermissions', model: 'gemini-3.8-flash', effort: 'low', clientMsgId: 'cmsg-1' });
    const startedA = await ws.next((m) => m.ev === 'started' && m.ref === 1);
    const sidA = startedA.session.id;
    const msgA = await ws.next((m) => m.ev === 'cli' && m.sid === sidA && m.msg?.type === 'assistant' && m.msg.message?.content?.[0]?.type === 'text');
    const pidAMatch = msgA.msg.message.content[0].text.match(/pid=(\d+)/);
    assert.ok(pidAMatch);
    const workerPidA = pidAMatch[1];
    const doneA = await ws.next((m) => m.ev === 'session' && m.session.id === sidA && m.session.status === 'idle');
    assert.equal(doneA.session.inputTokens, 120);
    assert.equal(doneA.session.outputTokens, 55);
    assert.ok(doneA.session.ports);

    ws.send({ op: 'start', ref: 2, cwd: repoB, prompt: 'Hello B', mode: 'bypassPermissions' });
    const startedB = await ws.next((m) => m.ev === 'started' && m.ref === 2);
    const sidB = startedB.session.id;
    const msgB = await ws.next((m) => m.ev === 'cli' && m.sid === sidB && m.msg?.type === 'assistant');
    const pidBMatch = msgB.msg.message.content[0].text.match(/pid=(\d+)/);
    assert.equal(pidBMatch[1], workerPidA, 'Both sessions in different cwds should share 1 agy acp worker process');
    await ws.next((m) => m.ev === 'session' && m.session.id === sidB && m.session.status === 'idle');

    // 4. Verify clientMsgId send idempotency (resending same clientMsgId must NOT start another turn!)
    ws.send({ op: 'send', sid: sidA, text: 'Second prompt', clientMsgId: 'cmsg-dup-1' });
    await ws.next((m) => m.ev === 'session' && m.session.id === sidA && m.session.status === 'idle' && m.session.requests === 2);
    ws.send({ op: 'send', sid: sidA, text: 'Second prompt', clientMsgId: 'cmsg-dup-1' });
    await new Promise((r) => setTimeout(r, 150));
    ws.send({ op: 'sessions', ref: 20 });
    const sCheck = await ws.next((m) => m.ev === 'sessions' && m.ref === 20);
    assert.equal(sCheck.sessions.find((s) => s.id === sidA).requests, 2);

    // 5. Verify hot set_model / set_effort / set_mode keep SAME worker PID & apply immediately
    ws.send({ op: 'model', sid: sidA, model: 'gemini-4-neon' });
    ws.send({ op: 'effort', sid: sidA, effort: 'medium' });
    ws.send({ op: 'mode', sid: sidA, mode: 'plan' });
    await new Promise((r) => setTimeout(r, 100));
    ws.send({ op: 'send', sid: sidA, text: 'After hot switch' });
    const msgHot = await ws.next((m) => m.ev === 'cli' && m.sid === sidA && m.msg?.type === 'assistant' && /After hot switch/.test(m.msg.message?.content?.[0]?.text || ''));
    const hotText = msgHot.msg.message.content[0].text;
    assert.ok(hotText.includes(`pid=${workerPidA}`));
    assert.ok(hotText.includes('model=gemini-4-neon-medium'));
    assert.ok(hotText.includes('mode=plan'));
    assert.ok(hotText.includes('thought=medium'));
    await ws.next((m) => m.ev === 'session' && m.session.id === sidA && m.session.status === 'idle');

    // 6. Verify HTTP image download (auth required + exact binary bytes!)
    ws.send({ op: 'subscribe', ref: 30, sid: sidA });
    const histA = await ws.next((m) => m.ev === 'history' && m.ref === 30);
    const imgToolRes = histA.events.find((e) => e.type === 'user' && Array.isArray(e.message?.content) && e.message.content[0]?.type === 'tool_result' && Array.isArray(e.message.content[0]?.content));
    const imgPlaceholder = imgToolRes.message.content[0].content.find((b) => b.type === 'image');
    assert.ok(imgPlaceholder?.ref);
    const unauthImg = await fetch(`http://127.0.0.1:${port}/api/v2/images/${sidA}/${imgPlaceholder.ref}`);
    assert.equal(unauthImg.status, 401);
    const authImg = await fetch(`http://127.0.0.1:${port}/api/v2/images/${sidA}/${imgPlaceholder.ref}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(authImg.status, 200);
    const downloaded = Buffer.from(await authImg.arrayBuffer());
    assert.deepEqual(downloaded, pngBytes);

    // 7. Verify afterSeq incremental delta sync
    const savedLastSeq = histA.lastSeq;
    ws.send({ op: 'send', sid: sidA, text: 'Delta turn' });
    await ws.next((m) => m.ev === 'session' && m.session.id === sidA && m.session.status === 'idle' && m.session.requests === 4);
    ws.close();

    // Open a second WebSocket and ask for subscribe afterSeq=savedLastSeq -> must return events_delta with ONLY new events!
    const ws2 = await connectWs(port);
    ws2.send({ op: 'hello', token });
    await ws2.next((m) => m.ev === 'hello');
    ws2.send({ op: 'subscribe', ref: 31, sid: sidA, afterSeq: savedLastSeq });
    const delta = await ws2.next((m) => m.ev === 'events_delta' && m.ref === 31);
    assert.ok(delta.lastSeq > savedLastSeq);
    assert.ok(delta.events.every((e) => e.seq > savedLastSeq));
    assert.ok(!delta.events.some((e) => /Hello A READ_IMAGE/.test(JSON.stringify(e))));
    assert.ok(delta.events.some((e) => /Delta turn/.test(JSON.stringify(e))));

    // 8. Verify legacy raw TCP NDJSON works on the SAME port simultaneously!
    const tcp = await connectNdjson(port);
    tcp.send({ op: 'hello', token });
    const tcpHello = await tcp.next((m) => m.ev === 'hello');
    assert.equal(tcpHello.transport, 'ndjson');
    tcp.send({ op: 'ping', ref: 99 });
    const pong = await tcp.next((m) => m.ev === 'pong' && m.ref === 99);
    assert.equal(pong.ev, 'pong');
    tcp.close();
    ws2.close();

    // 9. Restart daemon completely and verify SQLite WAL persisted every session & token counter intact!
    await stopDaemon(proc);
    proc = await startV2Daemon(stateDir, [repoA, repoB], port, { FAKE_ACP_LOG: acpLog });
    const ws3 = await connectWs(port, token);
    ws3.send({ op: 'hello', token });
    await ws3.next((m) => m.ev === 'hello');
    const sessAfterRestart = await ws3.next((m) => m.ev === 'sessions');
    const reloadedA = sessAfterRestart.sessions.find((s) => s.id === sidA);
    assert.equal(reloadedA.requests, 4);
    assert.equal(reloadedA.inputTokens, 480);
    assert.equal(reloadedA.outputTokens, 220);

    // Check acp initialize was called only ONCE during the entire first daemon run!
    const acpLines = fs.readFileSync(acpLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const initEventsBeforeRestart = acpLines.filter((l) => l.event === 'initialize');
    assert.equal(initEventsBeforeRestart.length, 1);

    ws3.close();
  } finally {
    await stopDaemon(proc);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('v2 daemon: interactive approval vs YOLO, native session/cancel, proxy worker recycle, and Hybrid Sub->API spillover', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-v2-flow-'));
  const stateDir = path.join(tmp, 'state');
  const agyDir = path.join(tmp, 'agy-data');
  const repo = path.join(tmp, 'repos', 'work');
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(agyDir, { recursive: true });

  // Fake Google OAuth token (so Hybrid sees sub available first)
  fs.writeFileSync(path.join(agyDir, 'antigravity-oauth-token'), JSON.stringify({
    token: { access_token: 'ya29.fake-sub-token', refresh_token: '1//fake' },
    email: 'dev@example.com',
  }));

  const port = await freePort();
  const proc = await startV2Daemon(stateDir, [repo], port);
  try {
    const token = fs.readFileSync(path.join(stateDir, 'token'), 'utf8').trim();
    const ws = await connectWs(port, token);
    ws.send({ op: 'hello', token });
    await ws.next((m) => m.ev === 'hello');

    // 1. Default mode: USE_TOOL triggers interactive permission prompt -> allow -> completes
    ws.send({ op: 'start', ref: 1, cwd: repo, prompt: 'Run USE_TOOL please', mode: 'default' });
    const s1 = (await ws.next((m) => m.ev === 'started' && m.ref === 1)).session.id;
    const approval = await ws.next((m) => m.ev === 'approval' && m.sid === s1);
    assert.equal(approval.request.request.tool_name, 'run_command');
    assert.equal(approval.request.request.permission_suggestions[0].type, 'addRules');
    ws.send({ op: 'permission', sid: s1, requestId: approval.request.request_id, decision: 'allow', always: true });
    await ws.next((m) => m.ev === 'approval_done' && m.requestId === approval.request.request_id);
    const afterAllow = await ws.next((m) => m.ev === 'cli' && m.sid === s1 && m.msg?.type === 'user' && m.msg.message?.content?.[0]?.type === 'tool_result');
    assert.equal(afterAllow.msg.message.content[0].is_error, false);
    assert.equal(afterAllow.msg.message.content[0].content, 'FAKE_ACP_OK');
    await ws.next((m) => m.ev === 'session' && m.session.id === s1 && m.session.status === 'idle');

    // 2. Switch to YOLO (bypassPermissions): USE_TOOL auto-approves in 0ms without emitting ev=approval,
    // and maps to ACP 'accept-edits' (not 'auto', which forces agy's Linux namespace sandbox on).
    ws.send({ op: 'mode', sid: s1, mode: 'bypassPermissions' });
    await ws.next((m) => m.ev === 'session' && m.session.id === s1 && m.session.mode === 'bypassPermissions');
    ws.send({ op: 'send', sid: s1, text: 'Run USE_TOOL in yolo' });
    const yoloRes = await ws.next((m) => m.ev === 'cli' && m.sid === s1 && m.msg?.type === 'user' && m.msg.message?.content?.[0]?.content === 'FAKE_ACP_OK');
    assert.equal(yoloRes.msg.message.content[0].is_error, false);
    const yoloMsg = await ws.next((m) => m.ev === 'cli' && m.sid === s1 && m.msg?.type === 'assistant' && /Run USE_TOOL in yolo/.test(m.msg.message?.content?.[0]?.text || ''));
    assert.ok(yoloMsg.msg.message.content[0].text.includes('mode=accept-edits'), `expected mode=accept-edits, got: ${yoloMsg.msg.message.content[0].text}`);
    await ws.next((m) => m.ev === 'session' && m.session.id === s1 && m.session.status === 'idle' && m.session.requests === 2);

    // 3. Native interrupt (session/cancel) keeps process alive
    ws.send({ op: 'send', sid: s1, text: 'Please do SLOW_CANCEL' });
    await ws.next((m) => m.ev === 'cli' && m.sid === s1 && m.msg?.type === 'stream_event');
    ws.send({ op: 'interrupt', sid: s1 });
    await ws.next((m) => m.ev === 'session' && m.session.id === s1 && m.session.status === 'idle' && m.session.lastActivity === 'Interrupted');
    ws.send({ op: 'send', sid: s1, text: 'Post-cancel works' });
    await ws.next((m) => m.ev === 'cli' && m.sid === s1 && m.msg?.type === 'assistant' && /Post-cancel works/.test(m.msg.message?.content?.[0]?.text || ''));
    await ws.next((m) => m.ev === 'session' && m.session.id === s1 && m.session.status === 'idle');

    // 4. Proxy change recycles ACP worker cleanly
    ws.send({ op: 'set_proxy', ref: 5, mode: 'http', url: 'http://127.0.0.1:10808' });
    await ws.next((m) => m.ev === 'proxy' && m.ref === 5);
    ws.send({ op: 'send', sid: s1, text: 'Check proxy' });
    const proxyMsg = await ws.next((m) => m.ev === 'cli' && m.sid === s1 && m.msg?.type === 'assistant' && /Check proxy/.test(m.msg.message?.content?.[0]?.text || ''));
    assert.ok(proxyMsg.msg.message.content[0].text.includes('proxy=http://127.0.0.1:10808'));
    await ws.next((m) => m.ev === 'session' && m.session.id === s1 && m.session.status === 'idle' && m.session.requests === 4);

    // 5. Hybrid mode Sub -> API spillover on 429 quota error + session/resume
    ws.send({ op: 'set_auth', ref: 6, provider: 'hybrid', apiKey: 'AIzaTestHybridKey12345', dailyApiLimitUsd: 5 });
    const authAck = await ws.next((m) => m.ev === 'auth' && m.ref === 6);
    assert.equal(authAck.auth.provider, 'hybrid');
    ws.send({ op: 'send', sid: s1, text: 'TRIGGER_429_ONCE now' });
    const spillNote = await ws.next((m) => m.ev === 'cli' && m.sid === s1 && m.msg?.type === 'bridge' && /Gemini API/.test(m.msg.message || ''));
    assert.ok(spillNote.msg.message.includes('Gemini API'));
    const spillReply = await ws.next((m) => m.ev === 'cli' && m.sid === s1 && m.msg?.type === 'assistant' && /TRIGGER_429_ONCE/.test(m.msg.message?.content?.[0]?.text || ''));
    assert.ok(spillReply.msg.message.content[0].text.includes('apiKey=true'));
    const finalSess = await ws.next((m) => m.ev === 'session' && m.session.id === s1 && m.session.status === 'idle' && m.session.requests === 5);
    assert.equal(finalSess.session.billing, 'api');
    assert.ok(finalSess.session.costUsd > 0);

    // 6. Interactive choice box (elicitation/create) works in YOLO mode too
    ws.send({ op: 'send', sid: s1, text: 'Please ASK_CHOICE_BOX in v2' });
    const elicitApproval = await ws.next((m) => m.ev === 'approval' && m.sid === s1);
    assert.equal(elicitApproval.request.request.tool_name, 'ask_question');
    assert.equal(elicitApproval.request.request.input.questions.length, 2);
    ws.send({
      op: 'permission',
      sid: s1,
      requestId: elicitApproval.request.request_id,
      decision: 'allow',
      answers: {
        'Root method?': 'SukiSU-Ultra',
        'Extra features?': 'TCP BBR',
      },
    });
    await ws.next((m) => m.ev === 'approval_done' && m.requestId === elicitApproval.request.request_id);
    const elicitReply = await ws.next((m) => m.ev === 'cli' && m.sid === s1 && m.msg?.type === 'assistant' && /ELICIT=/.test(m.msg.message?.content?.[0]?.text || ''));
    assert.ok(elicitReply.msg.message.content[0].text.includes('ELICIT={"action":"accept","content":{"q1":"2","q2":["1"]}}'));
    await ws.next((m) => m.ev === 'session' && m.session.id === s1 && m.session.status === 'idle');

    // 7. Full-text search across sessions finds matches in SQLite transcript events
    ws.send({ op: 'search_sessions', ref: 77, query: 'ASK_CHOICE_BOX' });
    const searchRes = await ws.next((m) => m.ev === 'search_results' && m.ref === 77);
    assert.equal(searchRes.query, 'ASK_CHOICE_BOX');
    assert.equal(searchRes.results.length, 1);
    assert.equal(searchRes.results[0].sid, s1);
    assert.ok(searchRes.results[0].matches.some((m) => m.snippet.includes('ASK_CHOICE_BOX')));

    ws.send({ op: 'archive', sid: s1 });
    await ws.next((m) => m.ev === 'removed' && m.sid === s1);

    ws.close();
  } finally {
    await stopDaemon(proc);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
