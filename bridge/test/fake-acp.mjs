#!/usr/bin/env node
// Fake `agy` binary supporting `agy acp` (JSON-RPC 2.0) and `auth status --json` / `-p /usage` for v2 tests.
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import readline from 'node:readline';

const args = process.argv.slice(2);
const logFile = process.env.FAKE_ACP_LOG || '';
const recordLog = (entry) => {
  if (!logFile) return;
  try {
    fs.appendFileSync(logFile, JSON.stringify({ pid: process.pid, ts: Date.now(), ...entry }) + '\n');
  } catch {}
};

// Handle auxiliary CLI subcommands called by bridge helpers
if (args[0] === 'auth' && args[1] === 'status') {
  console.log(JSON.stringify({ loggedIn: true, authMethod: 'google-oauth', email: 'test@example.com' }));
  process.exit(0);
}
if (args[0] === 'models') {
  const agyDir = process.env.CCM_AGY_DIR || process.env.ANTIGRAVITY_APP_DATA_DIR || '';
  const customFile = process.env.FAKE_AGY_MODELS_FILE || (agyDir ? `${agyDir}/fake-models.txt` : '');
  if (customFile && fs.existsSync(customFile)) {
    process.stdout.write(fs.readFileSync(customFile, 'utf8'));
    process.exit(0);
  }
  console.log([
    'gemini-4-neon-high             Gemini 4 Neon (High)',
    'gemini-4-neon-xhigh            Gemini 4 Neon (XHigh)',
    'gemini-4-neon-medium           Gemini 4 Neon (Medium)',
    'gemini-4-neon-low              Gemini 4 Neon (Low)',
    'gemini-4-hydrogen-high         Gemini 4 Hydrogen (High)',
    'gemini-4-hydrogen-xhigh        Gemini 4 Hydrogen (XHigh)',
    'gemini-4-carbon-medium         Gemini 4 Carbon (Medium)',
    'gemini-4-carbon-high           Gemini 4 Carbon (High)',
    'gemini-4-argon-high            Gemini 4 Argon (High)',
    'gemini-3.8-flash-high          Gemini 3.8 Flash (High)',
    'gemini-pro-orchestrator-neon   Orchestrator (Neon)',
    'gemini-pro-orchestrator        Orchestrator (Carbon)',
    'claude-opus-5-5-high           Claude Opus 5.5 (High)',
  ].join('\n'));
  process.exit(0);
}
if (args[0] === '-p') {
  const cmd = args[1] || '';
  if (cmd.trim() === '/usage') {
    console.log(JSON.stringify({
      groups: [{
        buckets: [
          { id: 'gemini-neon', remaining_fraction: 0.75, reset_time: new Date(Date.now() + 3600_000).toISOString() },
          { id: 'gemini-default', remaining_fraction: 0.9, reset_time: new Date(Date.now() + 3600_000).toISOString() },
        ],
      }],
    }));
  } else {
    console.log(`Executed slash command: ${cmd}`);
  }
  process.exit(0);
}
if (args[0] !== 'acp') {
  console.error(`fake-acp unexpected args: ${args.join(' ')}`);
  process.exit(2);
}

const AVAILABLE_MODELS = [
  'gemini-4-neon-low', 'gemini-4-neon-medium', 'gemini-4-neon-high', 'gemini-4-neon-xhigh',
  'gemini-4-hydrogen-low', 'gemini-4-hydrogen-medium', 'gemini-4-hydrogen-high', 'gemini-4-hydrogen-xhigh',
  'gemini-4-carbon-low', 'gemini-4-carbon-medium', 'gemini-4-carbon-high',
  'gemini-4-argon-low', 'gemini-4-argon-medium', 'gemini-4-argon-high',
  'gemini-3.8-flash-low', 'gemini-3.8-flash-medium', 'gemini-3.8-flash-high',
  'gemini-pro-orchestrator-neon',
  'claude-opus-5-5-high',
].map((id) => ({ modelId: id, name: id }));

const AVAILABLE_MODES = [
  { id: 'default', name: 'Default' },
  { id: 'accept-edits', name: 'Accept Edits' },
  { id: 'auto', name: 'Auto' },
  { id: 'plan', name: 'Plan' },
];

const sessions = new Map();
const pendingPerms = new Map();
const activePrompts = new Map();
let permSeq = 1;

const writeMsg = (obj) => {
  process.stdout.write(JSON.stringify(obj) + '\n');
};
const sendUpdate = (sessionId, update) => {
  writeMsg({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update } });
};
const askPermission = (sessionId, toolCall) => {
  const id = `perm-${permSeq++}`;
  return new Promise((resolve) => {
    pendingPerms.set(id, resolve);
    writeMsg({
      jsonrpc: '2.0',
      id,
      method: 'session/request_permission',
      params: {
        sessionId,
        toolCall,
        options: [
          { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
          { optionId: 'allow_always', name: 'Always Allow', kind: 'allow_always' },
          { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
        ],
      },
    });
  });
};

function makeSessionPayload(sess) {
  return {
    sessionId: sess.sessionId,
    models: { currentModelId: sess.model, availableModels: AVAILABLE_MODELS },
    modes: { currentModeId: sess.mode, availableModes: AVAILABLE_MODES },
    configOptions: [
      { id: 'model', category: 'model', currentValue: sess.model },
      { id: 'thought_level', category: 'thought_level', currentValue: sess.thoughtLevel },
      { id: 'mode', category: 'mode', currentValue: sess.mode },
    ],
  };
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', async (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }

  // Response to our session/request_permission
  if (msg.id && !msg.method) {
    const resolve = pendingPerms.get(String(msg.id));
    if (resolve) {
      pendingPerms.delete(String(msg.id));
      resolve(msg.result);
    }
    return;
  }

  const reply = (result) => msg.id != null && writeMsg({ jsonrpc: '2.0', id: msg.id, result });
  const replyErr = (code, message) => msg.id != null && writeMsg({ jsonrpc: '2.0', id: msg.id, error: { code, message } });

  const p = msg.params || {};
  switch (msg.method) {
    case 'initialize':
      recordLog({
        event: 'initialize',
        hasApiKey: Boolean(process.env.GEMINI_API_KEY),
        gateway: process.env.AGY_LLM_GATEWAY_URL || '',
        proxy: process.env.HTTP_PROXY || '',
        proxyMode: process.env.AGY_PROXY_MODE || '',
      });
      reply({
        protocolVersion: 1,
        agentCapabilities: { loadSession: true, promptCapabilities: { image: true } },
      });
      break;

    case 'session/new': {
      const sessionId = randomUUID();
      const sess = { sessionId, cwd: p.cwd || process.cwd(), model: 'gemini-4-neon-high', mode: 'default', thoughtLevel: 'high', turns: 0 };
      sessions.set(sessionId, sess);
      recordLog({ event: 'session/new', sessionId, cwd: sess.cwd });
      reply(makeSessionPayload(sess));
      break;
    }

    case 'session/resume': {
      let sess = sessions.get(p.sessionId);
      if (!sess) {
        sess = { sessionId: p.sessionId, cwd: p.cwd || process.cwd(), model: 'gemini-4-neon-high', mode: 'default', thoughtLevel: 'high', turns: 1 };
        sessions.set(p.sessionId, sess);
      }
      recordLog({ event: 'session/resume', sessionId: sess.sessionId, cwd: sess.cwd, hasApiKey: Boolean(process.env.GEMINI_API_KEY) });
      reply(makeSessionPayload(sess));
      break;
    }

    case 'session/list':
      reply({ sessions: [...sessions.values()].map((s) => ({ sessionId: s.sessionId, cwd: s.cwd })) });
      break;

    case 'session/close':
      sessions.delete(p.sessionId);
      recordLog({ event: 'session/close', sessionId: p.sessionId });
      reply({});
      break;

    case 'session/set_model': {
      const s = sessions.get(p.sessionId);
      if (!s) return replyErr(-32004, 'Unknown session');
      s.model = p.modelId;
      recordLog({ event: 'session/set_model', sessionId: s.sessionId, modelId: p.modelId });
      reply({ models: { currentModelId: s.model } });
      break;
    }

    case 'session/set_mode': {
      const s = sessions.get(p.sessionId);
      if (!s) return replyErr(-32004, 'Unknown session');
      s.mode = p.modeId;
      recordLog({ event: 'session/set_mode', sessionId: s.sessionId, modeId: p.modeId });
      reply({ modes: { currentModeId: s.mode } });
      break;
    }

    case 'session/set_config_option': {
      const s = sessions.get(p.sessionId);
      if (!s) return replyErr(-32004, 'Unknown session');
      if (p.configId === 'thought_level') s.thoughtLevel = p.value;
      if (p.configId === 'model') s.model = p.value;
      if (p.configId === 'mode') s.mode = p.value;
      recordLog({ event: 'session/set_config_option', sessionId: s.sessionId, configId: p.configId, value: p.value });
      reply({});
      break;
    }

    case 'session/cancel': {
      const state = activePrompts.get(p.sessionId);
      if (state) state.cancel();
      recordLog({ event: 'session/cancel', sessionId: p.sessionId });
      if (msg.id != null) reply({});
      break;
    }

    case 'session/prompt': {
      const s = sessions.get(p.sessionId);
      if (!s) return replyErr(-32004, 'Unknown session');
      s.turns += 1;
      const blocks = Array.isArray(p.prompt) ? p.prompt : [];
      const text = blocks.filter((b) => b.type === 'text').map((b) => b.text).join('\n');
      const images = blocks.filter((b) => b.type === 'image').length;

      if (text.includes('TRIGGER_429_ONCE') && !process.env.GEMINI_API_KEY) {
        return replyErr(-32000, 'API error: 429 RESOURCE_EXHAUSTED Quota resets in 120s');
      }

      let cancelled = false;
      let cancelResolve = null;
      const cancelPromise = new Promise((r) => { cancelResolve = r; });
      activePrompts.set(s.sessionId, {
        cancel: () => {
          cancelled = true;
          for (const [, r] of pendingPerms) r({ outcome: { outcome: 'cancelled' } });
          pendingPerms.clear();
          cancelResolve?.('cancelled');
        },
      });

      const readMatch = text.match(/READ_IMAGE:([^\s]+)/);
      if (readMatch) {
        const imgPath = readMatch[1];
        const callId = `call-${randomUUID().slice(0, 8)}`;
        sendUpdate(s.sessionId, {
          sessionUpdate: 'tool_call',
          toolCallId: callId,
          name: 'read_file',
          args: { Path: imgPath },
          status: 'in_progress',
        });
        sendUpdate(s.sessionId, {
          sessionUpdate: 'tool_call_update',
          toolCallId: callId,
          name: 'read_file',
          args: { Path: imgPath },
          status: 'completed',
          content: [{ type: 'content', content: { type: 'text', text: `Viewed ${imgPath}` } }],
        });
      }

      if (text.includes('USE_TOOL')) {
        const callId = `call-${randomUUID().slice(0, 8)}`;
        const tc = {
          sessionUpdate: 'tool_call',
          toolCallId: callId,
          name: 'run_command',
          args: { CommandLine: 'echo FAKE_ACP_OK' },
          status: 'pending',
          kind: 'execute',
          title: 'echo FAKE_ACP_OK',
          rawInput: { CommandLine: 'echo FAKE_ACP_OK' },
        };
        sendUpdate(s.sessionId, tc);
        const outcome = await askPermission(s.sessionId, tc);
        const optId = outcome?.outcome?.optionId;
        const allowed = optId === 'allow' || optId === 'allow_always';
        sendUpdate(s.sessionId, {
          sessionUpdate: 'tool_call_update',
          toolCallId: callId,
          name: 'run_command',
          status: allowed ? 'completed' : 'failed',
          content: [{ type: 'content', content: { type: 'text', text: allowed ? 'FAKE_ACP_OK' : 'Denied by user' } }],
        });
      }

      if (text.includes('SLOW_CANCEL')) {
        sendUpdate(s.sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Working slowly...' } });
        await cancelPromise;
        activePrompts.delete(s.sessionId);
        return reply({ stopReason: 'cancelled' });
      }

      if (cancelled) {
        activePrompts.delete(s.sessionId);
        return reply({ stopReason: 'cancelled' });
      }

      sendUpdate(s.sessionId, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Planning answer' } });
      const answer = `ACK pid=${process.pid} turn=${s.turns} cwd=${s.cwd} model=${s.model} mode=${s.mode} thought=${s.thoughtLevel} apiKey=${Boolean(process.env.GEMINI_API_KEY)} proxy=${process.env.HTTP_PROXY || ''} images=${images} :: ${text.slice(0, 60)}`;
      const mid = Math.floor(answer.length / 2);
      sendUpdate(s.sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: answer.slice(0, mid) } });
      await new Promise((r) => setTimeout(r, 15));
      sendUpdate(s.sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: answer.slice(mid) } });

      activePrompts.delete(s.sessionId);
      reply({
        stopReason: 'end_turn',
        usage: {
          inputTokens: 120,
          outputTokens: 45,
          cachedReadTokens: 80,
          cachedWriteTokens: 0,
          thoughtTokens: 10,
          totalTokens: 255,
        },
      });
      break;
    }

    default:
      replyErr(-32601, `Unknown method: ${msg.method}`);
  }
});
