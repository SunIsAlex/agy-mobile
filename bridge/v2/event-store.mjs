import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { MAX_HISTORY_BYTES } from './config.mjs';

export class EventStore {
  constructor(dbPath, { estimateApiCostUsd, slimEvent } = {}) {
    this.dbPath = dbPath;
    this.estimateApiCostUsd = estimateApiCostUsd ?? (() => 0);
    this.slimEvent = slimEvent ?? ((e) => e);
    fs.mkdirSync(path.dirname(dbPath), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(dbPath);
    try { fs.chmodSync(dbPath, 0o600); } catch {}
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA foreign_keys = ON;
      PRAGMA busy_timeout = 5000;

      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        cli_session_id TEXT,
        cwd TEXT NOT NULL,
        title TEXT NOT NULL,
        model TEXT,
        effective_model TEXT,
        billing TEXT,
        effort TEXT,
        mode TEXT NOT NULL DEFAULT 'bypassPermissions',
        status TEXT NOT NULL DEFAULT 'idle',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        last_activity TEXT NOT NULL DEFAULT '',
        cost_usd REAL NOT NULL DEFAULT 0,
        input_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        thinking_tokens INTEGER NOT NULL DEFAULT 0,
        cache_read_tokens INTEGER NOT NULL DEFAULT 0,
        requests INTEGER NOT NULL DEFAULT 0,
        auto_continue INTEGER NOT NULL DEFAULT 0,
        resume_at INTEGER,
        swarm_mode INTEGER NOT NULL DEFAULT 0,
        bucket_exhausted_json TEXT NOT NULL DEFAULT '{}',
        started INTEGER NOT NULL DEFAULT 0,
        cli_size INTEGER,
        last_seq INTEGER NOT NULL DEFAULT 0,
        archived INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        seq INTEGER NOT NULL,
        dedupe_key TEXT,
        ts INTEGER NOT NULL,
        event_type TEXT,
        payload_json TEXT NOT NULL,
        UNIQUE(session_id, seq)
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_events_dedupe
        ON events(session_id, dedupe_key) WHERE dedupe_key IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_events_session_seq
        ON events(session_id, seq);

      CREATE TABLE IF NOT EXISTS usage_ledger (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        turn_key TEXT NOT NULL,
        ts INTEGER NOT NULL,
        cwd TEXT NOT NULL DEFAULT '',
        model TEXT NOT NULL DEFAULT 'unknown',
        billing TEXT NOT NULL DEFAULT 'sub',
        input_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        thinking_tokens INTEGER NOT NULL DEFAULT 0,
        cache_read_tokens INTEGER NOT NULL DEFAULT 0,
        cache_write_tokens INTEGER NOT NULL DEFAULT 0,
        cost_usd REAL NOT NULL DEFAULT 0,
        UNIQUE(session_id, turn_key)
      );
      CREATE INDEX IF NOT EXISTS idx_usage_ts ON usage_ledger(ts);

      CREATE TABLE IF NOT EXISTS client_msgs (
        session_id TEXT NOT NULL,
        client_msg_id TEXT NOT NULL,
        seq INTEGER,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (session_id, client_msg_id)
      );

      CREATE TABLE IF NOT EXISTS kv (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL
      );
    `);

    this.stmts = {
      getSession: this.db.prepare('SELECT * FROM sessions WHERE id = ?'),
      listSessions: this.db.prepare('SELECT * FROM sessions WHERE archived = 0 ORDER BY updated_at DESC'),
      upsertSession: this.db.prepare(`
        INSERT INTO sessions (
          id, cli_session_id, cwd, title, model, effective_model, billing, effort, mode,
          status, created_at, updated_at, last_activity, cost_usd, input_tokens, output_tokens,
          thinking_tokens, cache_read_tokens, requests, auto_continue, resume_at, swarm_mode,
          bucket_exhausted_json, started, cli_size, last_seq, archived
        ) VALUES (
          @id, @cli_session_id, @cwd, @title, @model, @effective_model, @billing, @effort, @mode,
          @status, @created_at, @updated_at, @last_activity, @cost_usd, @input_tokens, @output_tokens,
          @thinking_tokens, @cache_read_tokens, @requests, @auto_continue, @resume_at, @swarm_mode,
          @bucket_exhausted_json, @started, @cli_size, @last_seq, @archived
        )
        ON CONFLICT(id) DO UPDATE SET
          cli_session_id = excluded.cli_session_id,
          cwd = excluded.cwd,
          title = excluded.title,
          model = excluded.model,
          effective_model = excluded.effective_model,
          billing = excluded.billing,
          effort = excluded.effort,
          mode = excluded.mode,
          status = excluded.status,
          updated_at = excluded.updated_at,
          last_activity = excluded.last_activity,
          cost_usd = excluded.cost_usd,
          input_tokens = excluded.input_tokens,
          output_tokens = excluded.output_tokens,
          thinking_tokens = excluded.thinking_tokens,
          cache_read_tokens = excluded.cache_read_tokens,
          requests = excluded.requests,
          auto_continue = excluded.auto_continue,
          resume_at = excluded.resume_at,
          swarm_mode = excluded.swarm_mode,
          bucket_exhausted_json = excluded.bucket_exhausted_json,
          started = excluded.started,
          cli_size = excluded.cli_size,
          archived = excluded.archived
      `),
      deleteSession: this.db.prepare('DELETE FROM sessions WHERE id = ?'),
      deleteClientMsgs: this.db.prepare('DELETE FROM client_msgs WHERE session_id = ?'),
      findDedupe: this.db.prepare('SELECT seq, payload_json FROM events WHERE session_id = ? AND dedupe_key = ?'),
      getLastSeq: this.db.prepare('SELECT last_seq FROM sessions WHERE id = ?'),
      insertEvent: this.db.prepare(
        'INSERT INTO events (session_id, seq, dedupe_key, ts, event_type, payload_json) VALUES (?, ?, ?, ?, ?, ?)'
      ),
      bumpSessionSeq: this.db.prepare('UPDATE sessions SET last_seq = ?, updated_at = MAX(updated_at, ?) WHERE id = ?'),
      getEventsAfter: this.db.prepare('SELECT seq, payload_json FROM events WHERE session_id = ? AND seq > ? ORDER BY seq ASC'),
      getAllEvents: this.db.prepare('SELECT seq, payload_json FROM events WHERE session_id = ? ORDER BY seq ASC'),
      getSearchableEvents: this.db.prepare("SELECT seq, payload_json FROM events WHERE session_id = ? AND event_type IN ('user', 'assistant', 'bridge') ORDER BY seq ASC"),
      hasClientMsg: this.db.prepare('SELECT seq FROM client_msgs WHERE session_id = ? AND client_msg_id = ?'),
      insertClientMsg: this.db.prepare(
        'INSERT OR IGNORE INTO client_msgs (session_id, client_msg_id, seq, created_at) VALUES (?, ?, ?, ?)'
      ),
      insertUsage: this.db.prepare(`
        INSERT OR IGNORE INTO usage_ledger (
          session_id, turn_key, ts, cwd, model, billing,
          input_tokens, output_tokens, thinking_tokens, cache_read_tokens, cache_write_tokens, cost_usd
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `),
      addSessionUsage: this.db.prepare(`
        UPDATE sessions SET
          input_tokens = input_tokens + ?,
          output_tokens = output_tokens + ?,
          thinking_tokens = thinking_tokens + ?,
          cache_read_tokens = cache_read_tokens + ?,
          requests = requests + 1,
          cost_usd = cost_usd + ?
        WHERE id = ?
      `),
      queryUsageSince: this.db.prepare('SELECT * FROM usage_ledger WHERE ts >= ? ORDER BY ts ASC'),
      queryApiCostSince: this.db.prepare("SELECT COALESCE(SUM(cost_usd), 0) AS total FROM usage_ledger WHERE billing = 'api' AND ts >= ?"),
      getKv: this.db.prepare('SELECT value_json FROM kv WHERE key = ?'),
      setKv: this.db.prepare('INSERT INTO kv (key, value_json) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json'),
    };
  }

  close() {
    try { this.db.close(); } catch {}
  }

  getKv(key, fallback = null) {
    const row = this.stmts.getKv.get(key);
    if (!row) return fallback;
    try { return JSON.parse(row.value_json); } catch { return fallback; }
  }

  setKv(key, value) {
    this.stmts.setKv.run(key, JSON.stringify(value));
  }

  rowToMeta(row) {
    if (!row) return null;
    let bucketExhaustedUntil = {};
    try { bucketExhaustedUntil = JSON.parse(row.bucket_exhausted_json || '{}') || {}; } catch {}
    return {
      id: row.id,
      cliSessionId: row.cli_session_id ?? null,
      cwd: row.cwd,
      title: row.title,
      model: row.model ?? null,
      effectiveModel: row.effective_model ?? row.model ?? null,
      billing: row.billing ?? null,
      effort: row.effort ?? null,
      mode: row.mode,
      status: row.status,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      lastActivity: row.last_activity,
      costUsd: row.cost_usd,
      inputTokens: row.input_tokens,
      outputTokens: row.output_tokens,
      thinkingTokens: row.thinking_tokens,
      cacheReadTokens: row.cache_read_tokens,
      requests: row.requests,
      autoContinue: Boolean(row.auto_continue),
      resumeAt: row.resume_at ?? null,
      swarmMode: Boolean(row.swarm_mode),
      bucketExhaustedUntil,
      started: Boolean(row.started),
      cliSize: row.cli_size ?? null,
      lastSeq: row.last_seq ?? 0,
      archived: Boolean(row.archived),
    };
  }

  listSessions() {
    return this.stmts.listSessions.all().map((r) => this.rowToMeta(r));
  }

  getSession(id) {
    return this.rowToMeta(this.stmts.getSession.get(id));
  }

  upsertSession(s) {
    this.stmts.upsertSession.run({
      id: s.id,
      cli_session_id: s.cliSessionId ?? null,
      cwd: s.cwd,
      title: s.title ?? 'Task',
      model: s.model ?? null,
      effective_model: s.effectiveModel ?? s.model ?? null,
      billing: s.billing ?? null,
      effort: s.effort ?? null,
      mode: s.mode ?? 'bypassPermissions',
      status: s.status ?? 'idle',
      created_at: s.createdAt ?? Date.now(),
      updated_at: s.updatedAt ?? Date.now(),
      last_activity: s.lastActivity ?? '',
      cost_usd: Number(s.costUsd) || 0,
      input_tokens: Math.trunc(Number(s.inputTokens) || 0),
      output_tokens: Math.trunc(Number(s.outputTokens) || 0),
      thinking_tokens: Math.trunc(Number(s.thinkingTokens) || 0),
      cache_read_tokens: Math.trunc(Number(s.cacheReadTokens) || 0),
      requests: Math.trunc(Number(s.requests) || 0),
      auto_continue: s.autoContinue ? 1 : 0,
      resume_at: s.resumeAt ?? null,
      swarm_mode: s.swarmMode ? 1 : 0,
      bucket_exhausted_json: JSON.stringify(s.bucketExhaustedUntil ?? {}),
      started: s.started ? 1 : 0,
      cli_size: s.cliSize ?? null,
      last_seq: Math.trunc(Number(s.lastSeq) || 0),
      archived: s.archived ? 1 : 0,
    });
  }

  deleteSession(id) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.stmts.deleteClientMsgs.run(id);
      this.stmts.deleteSession.run(id);
      this.db.exec('COMMIT');
    } catch (e) {
      try { this.db.exec('ROLLBACK'); } catch {}
      throw e;
    }
  }

  findSearchableEvents(sessionId, terms) {
    if (!Array.isArray(terms) || !terms.length) return [];
    const rows = this.stmts.getSearchableEvents.all(sessionId);
    const out = [];
    for (const row of rows) {
      const raw = row.payload_json;
      if (!raw || raw.length > 250_000) continue;
      const lower = raw.toLowerCase();
      if (!terms.some((t) => lower.includes(t))) continue;
      try {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') {
          if (typeof parsed.seq !== 'number') parsed.seq = row.seq;
          out.push(parsed);
        }
      } catch {}
    }
    return out;
  }

  hasClientMsg(sessionId, clientMsgId) {
    if (!clientMsgId) return false;
    return Boolean(this.stmts.hasClientMsg.get(sessionId, clientMsgId));
  }

  recordClientMsg(sessionId, clientMsgId, seq = null) {
    if (!clientMsgId) return;
    this.stmts.insertClientMsg.run(sessionId, clientMsgId, seq, Date.now());
  }

  appendEvent(sessionId, payload, { dedupeKey = null, ts = Date.now() } = {}) {
    const payloadJson = JSON.stringify(payload);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (dedupeKey) {
        const existing = this.stmts.findDedupe.get(sessionId, dedupeKey);
        if (existing) {
          this.db.exec('COMMIT');
          return { inserted: false, seq: existing.seq, payload: JSON.parse(existing.payload_json) };
        }
      }
      const row = this.stmts.getLastSeq.get(sessionId);
      if (!row) {
        this.db.exec('ROLLBACK');
        return { inserted: false, seq: 0, payload };
      }
      const seq = (row.last_seq ?? 0) + 1;
      const eventType = typeof payload?.type === 'string' ? payload.type : null;
      this.stmts.insertEvent.run(sessionId, seq, dedupeKey, ts, eventType, payloadJson);
      this.stmts.bumpSessionSeq.run(seq, ts, sessionId);
      this.db.exec('COMMIT');
      return { inserted: true, seq, payload };
    } catch (e) {
      try { this.db.exec('ROLLBACK'); } catch {}
      throw e;
    }
  }

  recordTurnUsage(sessionId, turnKey, { ts = Date.now(), cwd = '', model = 'unknown', billing = 'sub', inputTokens = 0, outputTokens = 0, thinkingTokens = 0, cacheReadTokens = 0, cacheWriteTokens = 0, costUsd = 0 }) {
    const inp = Math.max(0, Math.trunc(Number(inputTokens) || 0));
    const out = Math.max(0, Math.trunc(Number(outputTokens) || 0));
    const think = Math.max(0, Math.trunc(Number(thinkingTokens) || 0));
    const cacheRead = Math.max(0, Math.trunc(Number(cacheReadTokens) || 0));
    const cacheWrite = Math.max(0, Math.trunc(Number(cacheWriteTokens) || 0));
    if (!inp && !out && !think && !cacheRead) return false;
    const effectiveOut = out >= think ? out : out + think;
    const cost = Number(costUsd) || 0;

    this.db.exec('BEGIN IMMEDIATE');
    try {
      const res = this.stmts.insertUsage.run(
        sessionId,
        turnKey,
        ts,
        cwd,
        model || 'unknown',
        billing === 'api' ? 'api' : 'sub',
        inp,
        effectiveOut,
        think,
        cacheRead,
        cacheWrite,
        cost,
      );
      if (res.changes > 0) {
        this.stmts.addSessionUsage.run(inp, effectiveOut, think, cacheRead, cost, sessionId);
      }
      this.db.exec('COMMIT');
      return res.changes > 0;
    } catch (e) {
      try { this.db.exec('ROLLBACK'); } catch {}
      throw e;
    }
  }

  getEventsAfter(sessionId, afterSeq = 0, maxBytes = MAX_HISTORY_BYTES) {
    const sRow = this.stmts.getLastSeq.get(sessionId);
    const lastSeq = sRow?.last_seq ?? 0;
    const after = Math.trunc(Number(afterSeq) || 0);
    if (after > 0 && after <= lastSeq) {
      const rows = this.stmts.getEventsAfter.all(sessionId, after);
      let bytes = 0;
      let fits = true;
      const events = [];
      for (const r of rows) {
        bytes += r.payload_json.length + 2;
        if (bytes > maxBytes) {
          fits = false;
          break;
        }
        try {
          const obj = JSON.parse(r.payload_json);
          obj.seq = r.seq;
          events.push(obj);
        } catch {}
      }
      if (fits) return { mode: 'delta', events, lastSeq };
    }

    const allRows = this.stmts.getAllEvents.all(sessionId);
    let bytes = 0;
    let i = allRows.length;
    while (i > 0) {
      const n = allRows[i - 1].payload_json.length;
      if (bytes + n > maxBytes) break;
      bytes += n;
      i--;
    }
    const sliced = allRows.slice(i).map((r) => {
      const obj = JSON.parse(r.payload_json);
      obj.seq = r.seq;
      return obj;
    });
    if (i > 0) {
      sliced.unshift({
        type: 'bridge',
        subtype: 'note',
        message: `${i} earlier events not shown: too large to load on the phone.`,
      });
    }
    return { mode: 'full', events: sliced, lastSeq };
  }

  todayApiCostUsd() {
    const now = new Date();
    const startOfLocalDay = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    const row = this.stmts.queryApiCostSince.get(startOfLocalDay);
    return Number(row?.total) || 0;
  }

  usageSummary(days = 7, tzOffsetMin = 0, { externalRecords = [], dailyApiLimitUsd = 0 } = {}) {
    const clampedDays = Math.min(Math.max(Math.trunc(days) || 7, 1), 90);
    const offset = (Number(tzOffsetMin) || 0) * 60_000;
    const dayOf = (t) => new Date(t + offset).toISOString().slice(0, 10);
    const today = Date.now();
    const byDay = new Map();
    for (let i = clampedDays - 1; i >= 0; i--) {
      const date = dayOf(today - i * 86_400_000);
      byDay.set(date, {
        date,
        input: 0, output: 0, thinking: 0, cacheRead: 0, cacheWrite: 0, requests: 0,
        apiInput: 0, apiOutput: 0, apiRequests: 0, apiCostUsd: 0,
      });
    }
    const since = Date.parse(byDay.keys().next().value + 'T00:00:00Z') - offset;
    const byModel = new Map();
    const byProject = new Map();
    const seen = new Set();
    const sessionBuckets = new Set();

    const addRecord = (r) => {
      if (r.ts < since || (r.dedupeId && seen.has(r.dedupeId))) return;
      if (r.dedupeId) seen.add(r.dedupeId);
      const d = byDay.get(dayOf(r.ts));
      if (!d) return;
      if (r.bucketKey) sessionBuckets.add(r.bucketKey);
      d.input += r.input;
      d.output += r.output;
      d.thinking += r.thinking;
      d.cacheRead += r.cacheRead;
      d.cacheWrite += r.cacheWrite;
      d.requests += 1;
      if (r.billing === 'api') {
        d.apiInput += r.input + r.cacheRead + r.cacheWrite;
        d.apiOutput += r.output;
        d.apiRequests += 1;
        d.apiCostUsd += r.costUsd;
      }
      for (const [map, key] of [[byModel, r.model || 'unknown'], [byProject, r.cwd || '']]) {
        const e = map.get(key) ?? { key, output: 0, input: 0, requests: 0 };
        e.output += r.output;
        e.input += r.input + r.cacheRead + r.cacheWrite;
        e.requests += 1;
        map.set(key, e);
      }
    };

    for (const row of this.stmts.queryUsageSince.all(since)) {
      addRecord({
        dedupeId: `${row.session_id}:${row.turn_key}`,
        bucketKey: `db:${row.session_id}`,
        ts: row.ts,
        cwd: row.cwd,
        model: row.model,
        billing: row.billing,
        input: row.input_tokens,
        output: row.output_tokens,
        thinking: row.thinking_tokens,
        cacheRead: row.cache_read_tokens,
        cacheWrite: row.cache_write_tokens,
        costUsd: row.cost_usd,
      });
    }

    for (const r of externalRecords) {
      addRecord(r);
    }

    const dayList = [...byDay.values()].map((d) => ({ ...d, apiCostUsd: Math.round(d.apiCostUsd * 10000) / 10000 }));
    const ranked = (map) => [...map.values()].sort((a, b) => b.output - a.output);
    return {
      days: dayList,
      models: ranked(byModel),
      projects: ranked(byProject),
      sessions: sessionBuckets.size,
      dailyApiLimitUsd,
      todayApiCostUsd: dayList.at(-1)?.apiCostUsd ?? 0,
    };
  }

  /**
   * One-time idempotent migration of legacy v1 `sessions/*.json(l)` files into SQLite WAL.
   * Existing JSON/JSONL files are left untouched on disk as a backup.
   */
  importLegacySessions(sessionsDir) {
    if (!fs.existsSync(sessionsDir)) return 0;
    let imported = 0;
    let files = [];
    try { files = fs.readdirSync(sessionsDir); } catch { return 0; }
    for (const f of files) {
      if (!f.endsWith('.json')) continue;
      let meta;
      try { meta = JSON.parse(fs.readFileSync(path.join(sessionsDir, f), 'utf8')); } catch { continue; }
      if (!meta?.id) continue;
      if (this.stmts.getSession.get(meta.id)) continue;

      const jsonlPath = path.join(sessionsDir, `${meta.id}.jsonl`);
      const parsedAll = [];
      if (fs.existsSync(jsonlPath)) {
        try {
          for (const line of fs.readFileSync(jsonlPath, 'utf8').split('\n')) {
            if (!line.trim()) continue;
            try { parsedAll.push(this.slimEvent(JSON.parse(line), meta.id)); } catch {}
          }
        } catch {}
      }

      const filtered = parsedAll.filter(
        (e) => !(e?.type === 'assistant' && Array.isArray(e.message?.content) && e.message.content.length === 0),
      );
      const hasAssistantUsage = parsedAll.some((e) => e?.type === 'assistant' && e.message?.model !== '<synthetic>' && e.message?.usage);
      const status = ['stopped', 'error', 'limited'].includes(meta.status) ? meta.status : 'idle';

      this.db.exec('BEGIN IMMEDIATE');
      try {
        this.stmts.upsertSession.run({
          id: meta.id,
          cli_session_id: meta.cliSessionId ?? null,
          cwd: meta.cwd || process.cwd(),
          title: meta.title || 'Task',
          model: meta.model ?? null,
          effective_model: meta.effectiveModel ?? meta.model ?? null,
          billing: meta.billing ?? null,
          effort: meta.effort ?? null,
          mode: meta.mode ?? 'bypassPermissions',
          status,
          created_at: meta.createdAt ?? Date.now(),
          updated_at: meta.updatedAt ?? meta.createdAt ?? Date.now(),
          last_activity: ['working', 'needs_approval'].includes(meta.status) ? 'Idle' : (meta.lastActivity ?? ''),
          cost_usd: hasAssistantUsage ? 0 : (Number(meta.costUsd) || 0),
          input_tokens: hasAssistantUsage ? 0 : (Math.trunc(Number(meta.inputTokens) || 0)),
          output_tokens: hasAssistantUsage ? 0 : (Math.trunc(Number(meta.outputTokens) || 0)),
          thinking_tokens: hasAssistantUsage ? 0 : (Math.trunc(Number(meta.thinkingTokens) || 0)),
          cache_read_tokens: hasAssistantUsage ? 0 : (Math.trunc(Number(meta.cacheReadTokens) || 0)),
          requests: hasAssistantUsage ? 0 : (Math.trunc(Number(meta.requests) || 0)),
          auto_continue: meta.autoContinue ? 1 : 0,
          resume_at: meta.resumeAt ?? null,
          swarm_mode: meta.swarmMode ? 1 : 0,
          bucket_exhausted_json: JSON.stringify(meta.bucketExhaustedUntil ?? {}),
          started: meta.started ? 1 : 0,
          cli_size: meta.cliSize ?? null,
          last_seq: filtered.length,
          archived: 0,
        });

        let seq = 0;
        for (const ev of filtered) {
          seq += 1;
          const ts = Date.parse(ev.timestamp || '') || meta.updatedAt || meta.createdAt || Date.now();
          this.stmts.insertEvent.run(
            meta.id,
            seq,
            ev.uuid ? `legacy:${seq}:${ev.uuid}` : null,
            ts,
            typeof ev.type === 'string' ? ev.type : null,
            JSON.stringify(ev),
          );
        }

        if (hasAssistantUsage) {
          let uIdx = 0;
          for (const ev of parsedAll) {
            const u = ev?.type === 'assistant' && ev.message?.model !== '<synthetic>' ? ev.message?.usage : null;
            if (!u) continue;
            uIdx += 1;
            const inp = Number(u.input_tokens) || 0;
            const out = Number(u.output_tokens) || 0;
            const think = Number(u.thinking_tokens) || 0;
            const cacheRead = Number(u.cache_read_input_tokens ?? u.cache_read_tokens) || 0;
            const cacheWrite = Number(u.cache_creation_input_tokens) || 0;
            if (!inp && !out && !think && !cacheRead) continue;
            const effectiveOut = out >= think ? out : out + think;
            const billing = ev.billing === 'api' ? 'api' : 'sub';
            const modelName = ev.message?.model ?? meta.model ?? 'agy';
            const costUsd = billing === 'api' ? this.estimateApiCostUsd(modelName, inp, effectiveOut, cacheRead) : 0;
            const ts = Date.parse(ev.timestamp || '') || meta.updatedAt || meta.createdAt || Date.now();
            const turnKey = ev.message?.id ?? ev.uuid ?? `legacy-u-${uIdx}`;
            const res = this.stmts.insertUsage.run(
              meta.id,
              turnKey,
              ts,
              ev.cwd ?? meta.cwd ?? '',
              modelName,
              billing,
              inp,
              effectiveOut,
              think,
              cacheRead,
              cacheWrite,
              costUsd,
            );
            if (res.changes > 0) {
              this.stmts.addSessionUsage.run(inp, effectiveOut, think, cacheRead, costUsd, meta.id);
            }
          }
        }
        this.db.exec('COMMIT');
        imported += 1;
      } catch (e) {
        try { this.db.exec('ROLLBACK'); } catch {}
      }
    }
    return imported;
  }
}
