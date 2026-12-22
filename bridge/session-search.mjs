import fs from 'node:fs/promises';

const MAX_TERMS = 8;
const MAX_LINE_PARSE_CHARS = 250_000;
const MAX_TOOL_TEXT_CHARS = 1_500;
const DEFAULT_CACHE_MAX_CHARS = 12_000_000;
const DEFAULT_CACHE_IDLE_MS = 5 * 60_000;

export function tokenizeSearchQuery(rawQuery) {
  const normalized = String(rawQuery ?? '').trim().replace(/\s+/g, ' ');
  if (!normalized) return { normalized: '', lower: '', terms: [] };
  const lower = normalized.toLowerCase();
  const seen = new Set();
  const terms = [];
  for (const part of lower.split(' ')) {
    if (!part || seen.has(part)) continue;
    seen.add(part);
    terms.push(part);
    if (terms.length >= MAX_TERMS) break;
  }
  return { normalized, lower, terms };
}

function summarizeToolUse(block) {
  const name = String(block?.name ?? '').trim();
  const input = block?.input && typeof block.input === 'object' ? block.input : {};
  const parts = [];
  if (name) parts.push(name);
  for (const key of ['CommandLine', 'command', 'Path', 'path', 'file_path', 'TargetFile', 'Query', 'query', 'pattern', 'toolSummary', 'description']) {
    const val = input[key];
    if (typeof val === 'string' && val.trim()) {
      parts.push(val.trim().slice(0, 300));
    }
  }
  return parts.join(': ').slice(0, 600);
}

function extractToolResultText(content) {
  if (typeof content === 'string') return content.slice(0, MAX_TOOL_TEXT_CHARS);
  if (Array.isArray(content)) {
    const parts = [];
    let len = 0;
    for (const b of content) {
      if (b?.type === 'text' && typeof b.text === 'string') {
        const piece = b.text.slice(0, MAX_TOOL_TEXT_CHARS - len);
        if (piece) {
          parts.push(piece);
          len += piece.length;
        }
        if (len >= MAX_TOOL_TEXT_CHARS) break;
      }
    }
    return parts.join('\n');
  }
  return '';
}

/**
 * Extracts searchable text blocks from one bridge transcript event.
 * Skips streaming deltas and raw base64 payloads.
 */
export function extractEventSearchTexts(ev) {
  if (!ev || typeof ev !== 'object') return [];
  const out = [];
  const type = ev.type;

  if (type === 'user') {
    const content = ev.message?.content;
    if (typeof content === 'string' && content.trim()) {
      out.push({ role: 'user', text: content, priority: 4 });
    } else if (Array.isArray(content)) {
      for (const b of content) {
        if (!b || typeof b !== 'object') continue;
        if (b.type === 'text' && typeof b.text === 'string' && b.text.trim()) {
          out.push({ role: 'user', text: b.text, priority: 4 });
        } else if (b.type === 'tool_result') {
          const text = extractToolResultText(b.content);
          if (text.trim()) out.push({ role: 'tool', text, priority: 1 });
        }
      }
    }
    return out;
  }

  if (type === 'assistant') {
    const content = ev.message?.content;
    if (typeof content === 'string' && content.trim()) {
      out.push({ role: 'assistant', text: content, priority: 3 });
    } else if (Array.isArray(content)) {
      for (const b of content) {
        if (!b || typeof b !== 'object') continue;
        if (b.type === 'text' && typeof b.text === 'string' && b.text.trim()) {
          out.push({ role: 'assistant', text: b.text, priority: 3 });
        } else if (b.type === 'tool_use') {
          const text = summarizeToolUse(b);
          if (text.trim()) out.push({ role: 'tool', text, priority: 2 });
        }
      }
    }
    return out;
  }

  if (type === 'bridge' && typeof ev.message === 'string' && ev.message.trim()) {
    out.push({ role: 'note', text: ev.message, priority: 2 });
  }

  return out;
}

/**
 * Produces a concise single-line snippet centered around the best query match.
 */
export function buildSnippet(rawText, { lower: phrase, terms }, maxLen = 150) {
  const flat = String(rawText ?? '').replace(/\s+/g, ' ').trim();
  if (!flat) return { snippet: '', matchStart: -1, matchEnd: -1 };
  const flatLower = flat.toLowerCase();

  let hitIdx = -1;
  let hitLen = 0;
  if (phrase && terms.length > 1) {
    const idx = flatLower.indexOf(phrase);
    if (idx >= 0) {
      hitIdx = idx;
      hitLen = phrase.length;
    }
  }
  if (hitIdx < 0) {
    for (const term of terms) {
      const idx = flatLower.indexOf(term);
      if (idx >= 0 && (hitIdx < 0 || idx < hitIdx)) {
        hitIdx = idx;
        hitLen = term.length;
      }
    }
  }

  if (hitIdx < 0) {
    const clipped = flat.length > maxLen ? `${flat.slice(0, maxLen - 1).trimEnd()}…` : flat;
    return { snippet: clipped, matchStart: -1, matchEnd: -1 };
  }

  if (flat.length <= maxLen) {
    return { snippet: flat, matchStart: hitIdx, matchEnd: hitIdx + hitLen };
  }

  const lead = Math.max(24, Math.floor((maxLen - hitLen) / 3));
  let start = Math.max(0, hitIdx - lead);
  if (start > 0) {
    const space = flat.indexOf(' ', start);
    if (space > start && space < hitIdx && hitIdx - space >= 12) start = space + 1;
  }
  let end = Math.min(flat.length, start + maxLen);
  if (end < flat.length) {
    const space = flat.lastIndexOf(' ', end);
    if (space > hitIdx + hitLen && space > start + 40) end = space;
  }

  const prefix = start > 0 ? '…' : '';
  const suffix = end < flat.length ? '…' : '';
  const snippet = `${prefix}${flat.slice(start, end).trim()}${suffix}`;
  const trimmedStart = start + (flat.slice(start, end).length - flat.slice(start, end).trimStart().length);
  const relStart = prefix.length + Math.max(0, hitIdx - trimmedStart);
  const relEnd = Math.min(snippet.length - suffix.length, relStart + hitLen);
  return { snippet, matchStart: relStart, matchEnd: relEnd };
}

function scoreAndExtractChunks(chunks, parsedQuery, { maxMatchesPerSession }) {
  const { lower: phrase, terms } = parsedQuery;
  const matchedTerms = new Set();
  const candidates = [];
  let matchCount = 0;
  let bestEventBoost = 0;

  let index = 0;
  for (const chunk of chunks) {
    index += 1;
    const lower = chunk.lower ?? chunk.text.toLowerCase();
    let termHits = 0;
    for (const term of terms) {
      if (lower.includes(term)) {
        termHits += 1;
        matchedTerms.add(term);
      }
    }
    if (termHits === 0) continue;

    matchCount += 1;
    const phraseHit = terms.length > 1 && lower.includes(phrase);
    const allTermsHit = termHits === terms.length;
    const boost = (phraseHit ? 50 : 0) + (allTermsHit ? 30 : termHits * 8) + chunk.priority * 4;
    if (boost > bestEventBoost) bestEventBoost = boost;

    candidates.push({
      role: chunk.role,
      text: chunk.text,
      seq: chunk.seq ?? index,
      timestamp: chunk.timestamp,
      score: boost,
      order: index,
    });
  }

  // Keep best matches (highest score first, then most recent), deduplicated by snippet text.
  candidates.sort((a, b) => (b.score - a.score) || (b.order - a.order));
  const matches = [];
  const seenSnippets = new Set();
  for (const c of candidates) {
    if (matches.length >= maxMatchesPerSession) break;
    const built = buildSnippet(c.text, parsedQuery);
    if (!built.snippet) continue;
    const key = `${c.role}:${built.snippet.toLowerCase()}`;
    if (seenSnippets.has(key)) continue;
    seenSnippets.add(key);
    matches.push({
      role: c.role,
      snippet: built.snippet,
      matchStart: built.matchStart,
      matchEnd: built.matchEnd,
      seq: c.seq,
      ...(c.timestamp ? { timestamp: c.timestamp } : {}),
    });
  }

  return { matchedTerms, matchCount, bestEventBoost, matches };
}

function eventsToChunks(events) {
  const chunks = [];
  let index = 0;
  for (const ev of events) {
    index += 1;
    const extracted = extractEventSearchTexts(ev);
    if (!extracted.length) continue;
    const seq = typeof ev.seq === 'number' ? ev.seq : index;
    const timestamp = typeof ev.timestamp === 'string' ? ev.timestamp : undefined;
    for (const c of extracted) {
      chunks.push({ ...c, seq, timestamp });
    }
  }
  return chunks;
}

/**
 * Creates a bounded, mtime-validated per-file search chunk cache for JSONL session logs.
 * Evicts itself after idle time so search holds zero RAM when unused.
 */
export function createJsonlSearchCache({ maxChars = DEFAULT_CACHE_MAX_CHARS, idleMs = DEFAULT_CACHE_IDLE_MS } = {}) {
  const cache = new Map(); // logFile -> { key, chars, chunks }
  let totalChars = 0;
  let idleTimer = null;

  const touchIdle = () => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      cache.clear();
      totalChars = 0;
      idleTimer = null;
    }, idleMs);
    idleTimer.unref?.();
  };

  const evictIfNeeded = () => {
    for (const [k, entry] of cache) {
      if (totalChars <= maxChars) break;
      cache.delete(k);
      totalChars -= entry.chars;
    }
  };

  return {
    async loadChunks(logFile) {
      touchIdle();
      let st;
      try {
        st = await fs.stat(logFile);
      } catch {
        const old = cache.get(logFile);
        if (old) {
          cache.delete(logFile);
          totalChars -= old.chars;
        }
        return [];
      }
      const key = `${st.mtimeMs}:${st.size}`;
      const existing = cache.get(logFile);
      if (existing && existing.key === key) {
        // Refresh LRU order
        cache.delete(logFile);
        cache.set(logFile, existing);
        return existing.chunks;
      }

      let raw;
      try {
        raw = await fs.readFile(logFile, 'utf8');
      } catch {
        return [];
      }
      const chunks = [];
      let chars = 0;
      let lineStart = 0;
      let seq = 0;
      while (lineStart < raw.length) {
        let lineEnd = raw.indexOf('\n', lineStart);
        if (lineEnd < 0) lineEnd = raw.length;
        const lineLen = lineEnd - lineStart;
        if (lineLen > 2) {
          seq += 1;
          if (lineLen <= MAX_LINE_PARSE_CHARS) {
            try {
              const ev = JSON.parse(raw.slice(lineStart, lineEnd));
              const extracted = extractEventSearchTexts(ev);
              const evSeq = typeof ev?.seq === 'number' ? ev.seq : seq;
              const timestamp = typeof ev?.timestamp === 'string' ? ev.timestamp : undefined;
              for (const c of extracted) {
                const lower = c.text.toLowerCase();
                chars += c.text.length + lower.length;
                chunks.push({ role: c.role, text: c.text, lower, priority: c.priority, seq: evSeq, timestamp });
              }
            } catch {}
          }
        }
        lineStart = lineEnd + 1;
      }

      if (existing) totalChars -= existing.chars;
      if (chars <= maxChars) {
        cache.delete(logFile);
        cache.set(logFile, { key, chars, chunks });
        totalChars += chars;
        evictIfNeeded();
      }
      return chunks;
    },
    clear() {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = null;
      cache.clear();
      totalChars = 0;
    },
  };
}

/**
 * Fast pre-filtered JSONL reader: only parses lines that contain at least one query term.
 */
export async function readMatchingJsonlEvents(logFile, terms) {
  let raw;
  try {
    raw = await fs.readFile(logFile, 'utf8');
  } catch {
    return [];
  }
  if (!raw) return [];
  const rawLower = raw.toLowerCase();
  if (!terms.some((t) => rawLower.includes(t))) return [];

  const events = [];
  let lineStart = 0;
  let seq = 0;
  while (lineStart < raw.length) {
    let lineEnd = raw.indexOf('\n', lineStart);
    if (lineEnd < 0) lineEnd = raw.length;
    const lineLen = lineEnd - lineStart;
    if (lineLen > 2) {
      seq += 1;
      if (lineLen <= MAX_LINE_PARSE_CHARS) {
        const lowerSlice = rawLower.slice(lineStart, lineEnd);
        if (terms.some((t) => lowerSlice.includes(t))) {
          try {
            const parsed = JSON.parse(raw.slice(lineStart, lineEnd));
            if (parsed && typeof parsed === 'object') {
              if (typeof parsed.seq !== 'number') parsed.seq = seq;
              events.push(parsed);
            }
          } catch {}
        }
      }
    }
    lineStart = lineEnd + 1;
  }
  return events;
}

/**
 * Searches across sessions (metadata + transcript events), returning ranked matches with snippets.
 *
 * Each item in `sessions`:
 * `{ summary, loadEvents: async (terms) => Array<object> }`
 */
export async function searchSessions(sessions, rawQuery, opts = {}) {
  const parsed = tokenizeSearchQuery(rawQuery);
  if (!parsed.terms.length) return [];

  const limit = Math.max(1, Math.min(100, Number(opts.limit) || 30));
  const maxMatchesPerSession = Math.max(1, Math.min(5, Number(opts.maxMatchesPerSession) || 3));
  const scope = opts.scope || 'all'; // 'all' | 'active' | 'finished'
  const cwdFilter = opts.cwd ? String(opts.cwd).trim() : '';

  const ordered = [...sessions].sort((a, b) => (b.summary?.updatedAt ?? 0) - (a.summary?.updatedAt ?? 0));
  const hits = [];

  for (const item of ordered) {
    const s = item.summary;
    if (!s?.id) continue;
    if (cwdFilter && s.cwd !== cwdFilter) continue;
    const isOpen = s.status === 'working' || s.status === 'needs_approval' || s.status === 'limited'
      || (Array.isArray(s.background) && s.background.length > 0)
      || Boolean(s.swarm?.active);
    if (scope === 'active' && !isOpen) continue;
    if (scope === 'finished' && isOpen) continue;

    const repoName = String(s.cwd ?? '').replace(/\/+$/, '').split('/').pop() || '';
    const titleLower = String(s.title ?? '').toLowerCase();
    const metaText = `${s.title ?? ''} ${repoName} ${s.cwd ?? ''} ${s.model ?? ''} ${s.lastActivity ?? ''}`.toLowerCase();

    const metaTerms = new Set();
    let titleHits = 0;
    for (const term of parsed.terms) {
      if (metaText.includes(term)) metaTerms.add(term);
      if (titleLower.includes(term)) titleHits += 1;
    }
    const titleMatched = titleHits > 0;
    const titlePhraseHit = parsed.terms.length > 1 && titleLower.includes(parsed.lower);

    const chunks = typeof item.loadChunks === 'function'
      ? await item.loadChunks(parsed.terms)
      : eventsToChunks(typeof item.loadEvents === 'function' ? await item.loadEvents(parsed.terms) : []);
    const evRes = scoreAndExtractChunks(chunks, parsed, { maxMatchesPerSession });

    // All query terms must match across session metadata + transcript events.
    const allMatched = parsed.terms.every((t) => metaTerms.has(t) || evRes.matchedTerms.has(t));
    if (!allMatched) continue;

    let score = evRes.bestEventBoost;
    if (titlePhraseHit) score += 100;
    else if (titleHits === parsed.terms.length) score += 70;
    else if (titleHits > 0) score += titleHits * 20;
    else if (metaTerms.size === parsed.terms.length) score += 25;

    hits.push({
      score,
      updatedAt: Number(s.updatedAt) || 0,
      result: {
        sid: s.id,
        title: s.title || '',
        cwd: s.cwd || '',
        repoName,
        status: s.status || 'idle',
        updatedAt: Number(s.updatedAt) || 0,
        ...(s.model ? { model: s.model } : {}),
        titleMatched,
        matchCount: evRes.matchCount + (titleMatched ? 1 : 0),
        matches: evRes.matches,
      },
    });
  }

  hits.sort((a, b) => (b.score - a.score) || (b.updatedAt - a.updatedAt));
  return hits.slice(0, limit).map((h) => h.result);
}
