import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { withStore } from '../lib/db.js';
import { insertSource, sourceHandle } from '../lib/store.js';
import { chunkText } from '../lib/chunk.js';
import { rankQuery, searchQuery, toMatch, searchTerms, trigramMatch } from '../lib/fts.js';
import { buildSnippet } from '../lib/snippet.js';
import { selectChunks, moreLine, handleLine, replaceBudget } from '../lib/select.js';
import { searchRequest } from '../lib/search.js';
import { resolveConfig } from '../lib/config.js';
import { byteLen } from '../lib/util.js';

const cfg = resolveConfig({});

function tempProject() {
  const dir = mkdtempSync(join(tmpdir(), 'ctx-mode-srch-'));
  return { project: { dbPath: join(dir, 'context.db'), projectDir: dir }, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function add(store, { sessionId = 'sess-a', worktree = '/proj', label, text, kind = 'content', createdTs }) {
  return insertSource(store, {
    sessionId,
    worktree,
    agent: 'desktop',
    kind,
    label,
    chunks: chunkText(text, 'text', 4096),
    units: [],
    createdTs,
  });
}

test('query helpers quote terms and drop stopwords', () => {
  assert.equal(toMatch('alpha beta'), '"alpha"* "beta"*');
  assert.equal(toMatch('  '), '');
  assert.deepEqual(searchTerms('the alpha'), ['"alpha"*']);
  assert.deepEqual(searchTerms('the of'), ['"the"*', '"of"*']);
});

test('porter and trigram ranking find the right source', async () => {
  const { project, cleanup } = tempProject();
  try {
    await withStore(project, (store) => {
      const a = add(store, { label: 'a', text: 'compaction state block selection\n' });
      const b = add(store, { label: 'b', text: 'the quick brown fox jumps\n' });
      const c = add(store, { label: 'c', text: 'storage path src/core/store/fts.ts lives here\n' });
      const rows = rankQuery(store, { query: 'compaction', match: toMatch('compaction'), all: toMatch('compaction'), scope: 'worktree', sessionId: 'sess-a', worktree: '/proj' });
      assert.ok(rows.length >= 1);
      assert.equal(rows[0].sourceId, a.sourceId);
      const tri = rankQuery(store, { query: 'store/fts', match: toMatch('store/fts'), all: toMatch('store/fts'), scope: 'worktree', sessionId: 'sess-a', worktree: '/proj' });
      assert.ok(tri.some((row) => row.sourceId === c.sourceId));
      const none = rankQuery(store, { query: 'zzzznothing', match: toMatch('zzzznothing'), all: toMatch('zzzznothing'), scope: 'worktree', sessionId: 'sess-a', worktree: '/proj' });
      assert.equal(none.length, 0);
      assert.ok(b.sourceId > 0);
    });
  } finally {
    cleanup();
  }
});

test('scope filters session, worktree and project', async () => {
  const { project, cleanup } = tempProject();
  try {
    await withStore(project, (store) => {
      add(store, { sessionId: 'sess-a', worktree: '/proj', label: 'mine', text: 'needle in my session\n' });
      add(store, { sessionId: 'sess-b', worktree: '/other', label: 'other', text: 'needle in another session\n' });
      const base = { query: 'needle', match: toMatch('needle'), all: toMatch('needle'), sessionId: 'sess-a', worktree: '/proj' };
      const session = rankQuery(store, { ...base, scope: 'session' });
      assert.equal(session.length, 1);
      assert.equal(session[0].sourceId, 1);
      const worktree = rankQuery(store, { ...base, scope: 'worktree' });
      assert.equal(worktree.length, 1);
      const all = rankQuery(store, { ...base, scope: 'project' });
      assert.equal(all.length, 2);
      assert.equal(all[0].sourceId, 1, 'current session ranks first');
    });
  } finally {
    cleanup();
  }
});

test('spelling fix recovers one mistyped word', async () => {
  const { project, cleanup } = tempProject();
  try {
    await withStore(project, (store) => {
      const a = add(store, { label: 'a', text: 'compaction state block\n' });
      const rows = searchQuery(store, { query: 'compactionn', match: toMatch('compactionn'), all: toMatch('compactionn'), scope: 'worktree', sessionId: 'sess-a', worktree: '/proj' });
      assert.ok(rows.some((row) => row.sourceId === a.sourceId));
    });
  } finally {
    cleanup();
  }
});

test('snippet keeps a fenced block and obeys the prose cap', () => {
  const prose = Array.from({ length: 200 }, (_, i) => `line ${i} ${'x'.repeat(20)}`).join('\n');
  const snippet = buildSnippet(prose, ['line'], 300, 2048);
  assert.ok(byteLen(snippet) <= 300, `prose ${byteLen(snippet)}`);
  const fenced = '```js\nconst alpha = 1;\nconst beta = 2;\n```';
  assert.equal(buildSnippet(fenced, ['alpha'], 100, 2048), fenced);
});

test('whole-chunk selection keeps reading order and reports more', async () => {
  const { project, cleanup } = tempProject();
  try {
    await withStore(project, (store) => {
      const chunks = chunkText(Array.from({ length: 40 }, (_, i) => `block ${i} ${'z'.repeat(30)}`).join('\n\n'), 'text', 40);
      const selected = selectChunks(store, chunks, { intent: 'block 33', budget: 120 });
      assert.ok(selected.text.length > 0);
      assert.ok(byteLen(selected.text) <= 120);
      assert.equal(selected.more, true);
      const ords = chunks.map((chunk, i) => ({ chunk, i })).filter(({ chunk }) => selected.text.includes(chunk.text)).map(({ chunk }) => chunk.ord);
      assert.deepEqual(ords, [...ords].sort((a, b) => a - b));
    });
  } finally {
    cleanup();
  }
});

test('budget formulas match the handle and more lines', () => {
  const intent = 'git log --oneline';
  const handle = handleLine(20000, intent, 's1a');
  const more = moreLine(intent, 'Bash:git log#1');
  const budget = replaceBudget(1024, handle, more);
  assert.ok(budget >= 0);
  assert.ok(handle.includes('Cut, 20000 B:'));
  assert.ok(handle.endsWith('queries:[""] in order'));
  assert.ok(more.startsWith('ctx_search({queries:["git log --oneline"]'));
});

test('searchRequest returns hits, a source card and an ordered read', async () => {
  const { project, cleanup } = tempProject();
  try {
    await withStore(project, (store) => {
      const a = add(store, { label: 'Tool:log#1', text: 'build failed: cache miss on esbuild\nbuild ok after retry\n' });
      const context = { sessionId: 'sess-a', worktree: '/proj' };
      const hits = searchRequest(store, cfg, { queries: ['cache miss'], scope: 'worktree' }, context);
      assert.ok(hits.startsWith('Query "cache miss":'), hits);
      assert.ok(hits.includes('Tool:log#1 #0:'), hits);
      const card = searchRequest(store, cfg, { queries: [], source: sourceHandle(a.sourceId), scope: 'worktree' }, context);
      assert.ok(card.startsWith(`Source s`) || card.startsWith('Source '), card);
      assert.ok(card.includes('Label:'), card);
      const ordered = searchRequest(store, cfg, { queries: [''], source: sourceHandle(a.sourceId), scope: 'worktree' }, context);
      assert.ok(ordered.includes('in order, bytes 0-'), ordered);
      assert.ok(ordered.includes('build failed'), ordered);
      const missing = searchRequest(store, cfg, { queries: ['nothingmatchesxyz'] }, context);
      assert.ok(missing.startsWith('No hits in scope "worktree"'), missing);
    });
  } finally {
    cleanup();
  }
});

test('search hits and ordered reads mark the source accessed; a source card does not', async () => {
  const { project, cleanup } = tempProject();
  try {
    await withStore(project, (store) => {
      const a = add(store, { label: 'log', text: 'alpha cache miss marker\n' });
      const context = { sessionId: 'sess-a', worktree: '/proj' };
      const read = (id) => store.raw.prepare('SELECT access_count FROM sources WHERE id = ?').get(id);
      searchRequest(store, cfg, { queries: [], source: sourceHandle(a.sourceId), scope: 'worktree' }, context);
      assert.equal(Number(read(a.sourceId).access_count), 0, 'a source card returns no content');
      searchRequest(store, cfg, { queries: ['cache miss'], scope: 'worktree' }, context);
      assert.equal(Number(read(a.sourceId).access_count), 1, 'a hit marks the source');
      searchRequest(store, cfg, { queries: [''], source: sourceHandle(a.sourceId), scope: 'worktree' }, context);
      assert.equal(Number(read(a.sourceId).access_count), 2, 'an ordered read marks it again');
      searchRequest(store, cfg, { queries: [''], source: sourceHandle(a.sourceId), scope: 'worktree', offset: 999999 }, context);
      assert.equal(Number(read(a.sourceId).access_count), 2, 'an exhausted cursor is not a read');
      searchRequest(store, cfg, { queries: ['nothingmatchesxyz'], scope: 'worktree' }, context);
      assert.equal(Number(read(a.sourceId).access_count), 2, 'a miss marks nothing');
    });
  } finally {
    cleanup();
  }
});

test('ordered read pages a large source through the byte cursor', async () => {
  const { project, cleanup } = tempProject();
  try {
    await withStore(project, (store) => {
      const text = Array.from({ length: 2000 }, (_, i) => `record ${i} ${'q'.repeat(20)}`).join('\n');
      const a = add(store, { label: 'big', text });
      const context = { sessionId: 'sess-a', worktree: '/proj' };
      const first = searchRequest(store, cfg, { queries: [''], source: sourceHandle(a.sourceId) }, context);
      assert.ok(byteLen(first) <= cfg.outputCap);
      assert.ok(first.includes('More:'));
      const match = /bytes 0-(\d+) of \d+/.exec(first);
      assert.ok(match !== null);
      const second = searchRequest(store, cfg, { queries: [''], source: sourceHandle(a.sourceId), offset: Number(match[1]) }, context);
      assert.ok(second.includes(`bytes ${match[1]}-`), second.slice(0, 120));
    });
  } finally {
    cleanup();
  }
});
