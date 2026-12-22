import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  buildSnippet,
  createJsonlSearchCache,
  extractEventSearchTexts,
  readMatchingJsonlEvents,
  searchSessions,
  tokenizeSearchQuery,
} from '../session-search.mjs';

test('tokenizeSearchQuery normalizes whitespace and deduplicates terms', () => {
  assert.deepEqual(tokenizeSearchQuery('  Gemini   4   helium  gemini '), {
    normalized: 'Gemini 4 helium gemini',
    lower: 'gemini 4 helium gemini',
    terms: ['gemini', '4', 'helium'],
  });
  assert.deepEqual(tokenizeSearchQuery('   '), { normalized: '', lower: '', terms: [] });
});

test('extractEventSearchTexts handles user, assistant, tool_use, tool_result, and bridge notes', () => {
  const userEv = { type: 'user', message: { role: 'user', content: 'Fix markdown table rendering' } };
  assert.deepEqual(extractEventSearchTexts(userEv), [
    { role: 'user', text: 'Fix markdown table rendering', priority: 4 },
  ]);

  const assistEv = {
    type: 'assistant',
    message: {
      role: 'assistant',
      content: [
        { type: 'text', text: 'Checking RichText.kt now.' },
        { type: 'tool_use', name: 'run_command', input: { CommandLine: 'git diff app/src' } },
      ],
    },
  };
  assert.deepEqual(extractEventSearchTexts(assistEv), [
    { role: 'assistant', text: 'Checking RichText.kt now.', priority: 3 },
    { role: 'tool', text: 'run_command: git diff app/src', priority: 2 },
  ]);

  const noteEv = { type: 'bridge', subtype: 'note', message: 'Switched to Gemini Helium' };
  assert.deepEqual(extractEventSearchTexts(noteEv), [
    { role: 'note', text: 'Switched to Gemini Helium', priority: 2 },
  ]);

  // stream_event should be ignored to avoid duplicates
  assert.deepEqual(extractEventSearchTexts({ type: 'stream_event', event: {} }), []);
});

test('buildSnippet centers long text around the match with accurate bounds', () => {
  const prefix = 'alpha '.repeat(25);
  const suffix = 'omega '.repeat(25);
  const text = `${prefix}Gemini Helium rollout works great ${suffix}`;
  const q = tokenizeSearchQuery('helium rollout');
  const res = buildSnippet(text, q, 80);
  assert.ok(res.snippet.startsWith('…'));
  assert.ok(res.snippet.endsWith('…'));
  assert.equal(res.snippet.slice(res.matchStart, res.matchEnd).toLowerCase(), 'helium rollout');
});

test('searchSessions ranks title & phrase matches above partial matches and scans JSONL files cleanly', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'ccm-search-'));
  try {
    const logA = path.join(tmp, 'a.jsonl');
    const logB = path.join(tmp, 'b.jsonl');
    const logC = path.join(tmp, 'c.jsonl');

    await fs.writeFile(logA, [
      JSON.stringify({ type: 'user', message: { role: 'user', content: 'Please add search across sessions in the app.' } }),
      JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'I will implement full-text session search.' }] } }),
    ].join('\n') + '\n');

    await fs.writeFile(logB, [
      JSON.stringify({ type: 'user', message: { role: 'user', content: 'The termux bridge failed to start.' } }),
      JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Fixed BAL block in BridgeLauncher.kt.' }] } }),
    ].join('\n') + '\n');

    await fs.writeFile(logC, [
      JSON.stringify({ type: 'user', message: { role: 'user', content: 'Running a quick search in logs' } }),
      JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'All sessions look healthy now.' }] } }),
    ].join('\n') + '\n');

    const sessions = [
      {
        summary: { id: 'a', title: 'Add session search', cwd: '/home/agy-mobile', status: 'idle', updatedAt: 1000 },
        loadEvents: (terms) => readMatchingJsonlEvents(logA, terms),
      },
      {
        summary: { id: 'b', title: 'Fix Termux bridge', cwd: '/home/agy-mobile', status: 'working', updatedAt: 3000 },
        loadEvents: (terms) => readMatchingJsonlEvents(logB, terms),
      },
      {
        summary: { id: 'c', title: 'Check logs', cwd: '/home/other', status: 'idle', updatedAt: 2000 },
        loadEvents: (terms) => readMatchingJsonlEvents(logC, terms),
      },
    ];

    // Title + body match ranks session 'a' first, while 'c' also matches across separate messages.
    const hits = await searchSessions(sessions, 'search sessions');
    assert.deepEqual(hits.map((h) => h.sid), ['a', 'c']);
    assert.equal(hits[0].titleMatched, true); // title contains "search"
    assert.ok(hits[0].matches.length >= 1);
    assert.equal(hits[0].matches[0].role, 'user');

    // Exact tool/code term matches session 'b'
    const balHits = await searchSessions(sessions, 'BridgeLauncher');
    assert.deepEqual(balHits.map((h) => h.sid), ['b']);
    assert.equal(balHits[0].matches[0].role, 'assistant');
    assert.ok(balHits[0].matches[0].snippet.includes('BridgeLauncher.kt'));

    // Scope filtering works
    const activeOnly = await searchSessions(sessions, 'agy-mobile', { scope: 'active' });
    assert.deepEqual(activeOnly.map((h) => h.sid), ['b']);
    const finishedOnly = await searchSessions(sessions, 'agy-mobile', { scope: 'finished' });
    assert.deepEqual(finishedOnly.map((h) => h.sid), ['a']);

    // Cache serves repeat queries and invalidates when JSONL grows
    const cache = createJsonlSearchCache({ idleMs: 60_000 });
    try {
      const cachedSessions = [
        {
          summary: { id: 'a', title: 'Add session search', cwd: '/home/agy-mobile', status: 'idle', updatedAt: 1000 },
          loadChunks: () => cache.loadChunks(logA),
        },
      ];
      const before = await searchSessions(cachedSessions, 'freshkeyword');
      assert.equal(before.length, 0);
      await fs.appendFile(logA, JSON.stringify({ type: 'user', message: { role: 'user', content: 'Now with freshkeyword inside' } }) + '\n');
      const after = await searchSessions(cachedSessions, 'freshkeyword');
      assert.equal(after.length, 1);
      assert.ok(after[0].matches[0].snippet.includes('freshkeyword'));
    } finally {
      cache.clear();
    }
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});
