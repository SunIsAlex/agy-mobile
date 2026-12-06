import fs from 'node:fs';
import path from 'node:path';

export const SWARM_TOOLS = new Set(['swarm', 'post_message', 'read_board', 'swarm_wait']);

export const SWARM_BOARD_ACTIVITY = {
  swarm_wait: 'Waiting for posts',
  read_board: 'Reading the board',
  post_message: 'Posting to the board',
};

export const SWARM_DIRECTIVE =
  '[Swarm Mode: Execute this request using AGY native Swarm mode. Read ~/.gemini/antigravity-cli/builtin/skills/native_swarm/SKILL.md if needed, name the swarm with `swarm{action:"title", ...}`, add specialized workers via `swarm{action:"add", ...}`, and coordinate on the board with `post_message`, `read_board`, and `swarm_wait` until verified and done.]';

export function swarmDirForConv(agyDataDir, convId) {
  if (!convId || !/^[\w-]+$/.test(String(convId))) return null;
  return path.join(agyDataDir, 'brain', String(convId), '.system_generated', 'swarm');
}

function unquoteSwarmArg(v) {
  if (typeof v !== 'string') return v == null ? '' : String(v);
  const s = v.trim();
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    try { return String(JSON.parse(s)); } catch { return s.slice(1, -1); }
  }
  return s;
}

function summarizeSwarmToolCall(tc) {
  const name = tc?.name || '';
  if (!name) return '';
  if (SWARM_BOARD_ACTIVITY[name]) return SWARM_BOARD_ACTIVITY[name];
  const args = tc.args && typeof tc.args === 'object' ? tc.args : {};
  const summary = unquoteSwarmArg(args.toolSummary || args.toolAction || '');
  if (summary) return summary.slice(0, 96);
  const target = unquoteSwarmArg(args.Path || args.TargetFile || args.AbsolutePath || args.CommandLine || args.Query || args.Pattern || '');
  if (target) return `${name} ${path.basename(target) || target}`.slice(0, 96);
  return name.slice(0, 96);
}

export function findAgyBrainTranscript(agyDataDir, id) {
  if (!id || !/^[\w-]+$/.test(id)) return null;
  const f = path.join(agyDataDir, 'brain', id, '.system_generated', 'logs', 'transcript.jsonl');
  return fs.existsSync(f) ? f : null;
}

function summarizeSwarmMemberTranscript(agyDataDir, convId) {
  const file = convId ? findAgyBrainTranscript(agyDataDir, convId) : null;
  if (!file) return { idle: null, activity: '', failure: null, mtimeMs: 0 };
  try {
    const stat = fs.statSync(file);
    const readLen = Math.min(stat.size, 32768);
    const buf = Buffer.alloc(readLen);
    const fd = fs.openSync(file, 'r');
    fs.readSync(fd, buf, 0, readLen, stat.size - readLen);
    fs.closeSync(fd);
    const steps = [];
    for (const line of buf.toString('utf8').split('\n')) {
      if (!line.trim()) continue;
      try {
        const obj = JSON.parse(line);
        if (obj && typeof obj === 'object' && obj.type) steps.push(obj);
      } catch {}
    }
    if (!steps.length) return { idle: null, activity: '', failure: null, mtimeMs: stat.mtimeMs };

    let activity = '';
    for (let i = steps.length - 1; i >= 0; i--) {
      const st = steps[i];
      if (st.type !== 'PLANNER_RESPONSE') continue;
      const calls = Array.isArray(st.tool_calls) ? st.tool_calls : [];
      if (calls.some((c) => c?.name === 'swarm_wait')) {
        activity = SWARM_BOARD_ACTIVITY.swarm_wait;
        break;
      }
      const labeled = calls.map(summarizeSwarmToolCall).filter(Boolean).pop();
      if (labeled) { activity = labeled; break; }
      const heading = String(st.thinking || '').split('\n').find((l) => /^#{1,3}\s+/.test(l))?.replace(/^#+\s*/, '').trim();
      if (heading) { activity = heading.slice(0, 96); break; }
    }

    let idle = false;
    const results = [];
    for (let i = steps.length - 1; i >= 0; i--) {
      const st = steps[i];
      if (st.type === 'GENERIC') {
        results.unshift(st);
        continue;
      }
      if (st.type === 'PLANNER_RESPONSE') {
        const calls = Array.isArray(st.tool_calls) ? st.tool_calls : [];
        if (calls.length === 0) {
          idle = results.length === 0;
        } else {
          const waitIdx = calls.findIndex((c) => c?.name === 'swarm_wait');
          idle = waitIdx >= 0 && results.length >= calls.length && results[waitIdx]?.status === 'DONE';
        }
        break;
      }
      break;
    }

    const last = steps[steps.length - 1];
    let failure = null;
    if (last?.type === 'ERROR_MESSAGE') {
      const text = String(last.error || last.content || 'Model error');
      failure = /quota|rate.?limit|\b429\b|resource_exhausted/i.test(text) ? 'quota' : 'error';
    } else if (last?.status === 'ERROR' && Date.now() - stat.mtimeMs >= 60_000) {
      failure = 'error';
    }
    return { idle, activity, failure, mtimeMs: stat.mtimeMs };
  } catch {
    return { idle: null, activity: '', failure: null, mtimeMs: 0 };
  }
}

export function readSwarmState(agyDataDir, convId) {
  const dir = swarmDirForConv(agyDataDir, convId);
  if (!dir) return null;
  const membersFile = path.join(dir, 'members.json');
  if (!fs.existsSync(membersFile)) return null;
  let roster;
  try {
    roster = JSON.parse(fs.readFileSync(membersFile, 'utf8'));
  } catch {
    return null;
  }
  if (!roster || typeof roster !== 'object' || !roster.members || typeof roster.members !== 'object') {
    return null;
  }

  const msgs = [];
  const postCounts = new Map();
  const boardFile = path.join(dir, 'board.jsonl');
  let boardStatKey = '0:0';
  try {
    const st = fs.statSync(boardFile);
    boardStatKey = `${st.mtimeMs}:${st.size}`;
    const raw = fs.readFileSync(boardFile, 'utf8');
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      try {
        const m = JSON.parse(line);
        if (!m || typeof m !== 'object' || m.control) continue;
        const agent = String(m.agent ?? '');
        postCounts.set(agent, (postCounts.get(agent) ?? 0) + 1);
        msgs.push({
          seq: Number(m.seq) || (msgs.length + 1),
          agent,
          text: String(m.text ?? ''),
          time: String(m.time ?? ''),
          ...(typeof m.channel === 'string' && m.channel && m.channel !== 'main' ? { channel: m.channel } : {}),
        });
      } catch {}
    }
  } catch {}
  const head = msgs.length ? Number(msgs[msgs.length - 1].seq) || msgs.length : 0;

  let working = 0;
  let waiting = 0;
  let killed = 0;
  const members = Object.entries(roster.members)
    .filter(([, m]) => m && typeof m === 'object')
    .map(([name, m]) => {
      const role = typeof m.role === 'string' && m.role ? m.role : (/^(narrator|monitor)(?:-\d+)?$/.test(name) ? name.replace(/-\d+$/, '') : 'worker');
      const tr = m.killed ? { idle: true, activity: '', failure: null, mtimeMs: 0 } : summarizeSwarmMemberTranscript(agyDataDir, m.conversation_id);
      const status = m.killed
        ? 'killed'
        : (typeof tr.idle === 'boolean'
          ? (tr.idle ? 'waiting' : 'working')
          : (m.wake_mode === 'mentions' || m.wake_mode === 'anything' ? 'waiting' : 'working'));
      if (m.killed) killed++;
      else if (status === 'working') working++;
      else waiting++;
      return {
        name,
        role,
        model: String(m.model || ''),
        status,
        activity: tr.activity || '',
        killed: !!m.killed,
        posts: postCounts.get(name) ?? 0,
        ...(tr.failure ? { failure: tr.failure } : {}),
      };
    })
    .sort((a, b) => (a.role === 'coordinator' ? 0 : 1) - (b.role === 'coordinator' ? 0 : 1) || a.name.localeCompare(b.name));

  const recentMessages = msgs.slice(-120);
  const title = String(roster.title || '');
  const summary = { active: working > 0, working, waiting, killed, title, head, members };
  const signature = `${title}|${head}|${boardStatKey}|${members.map((m) => `${m.name}:${m.status}:${m.model}:${m.failure || ''}:${m.activity}`).join(';')}`;
  return { summary, messages: recentMessages, signature };
}

export function collectSwarmWorkerIds(agyDataDir) {
  const ids = new Set();
  const brainDir = path.join(agyDataDir, 'brain');
  try {
    for (const convId of fs.readdirSync(brainDir)) {
      const mf = path.join(brainDir, convId, '.system_generated', 'swarm', 'members.json');
      if (!fs.existsSync(mf)) continue;
      try {
        const roster = JSON.parse(fs.readFileSync(mf, 'utf8'));
        for (const [name, m] of Object.entries(roster?.members || {})) {
          if (name !== 'coordinator' && m?.conversation_id) ids.add(m.conversation_id);
        }
      } catch {}
    }
  } catch {}
  return ids;
}
