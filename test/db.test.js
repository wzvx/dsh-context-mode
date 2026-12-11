import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openStore, withStore, probeStorage } from '../lib/db.js';
import { insertSource, sourceText, pickSource, parseSourceHandle, sourceHandle, deleteSources, purgeProject, sweepRetention } from '../lib/store.js';
import { chunkText } from '../lib/chunk.js';

function tempProject() {
  const dir = mkdtempSync(join(tmpdir(), 'ctx-mode-db-'));
  return {
    dir,
    project: { dbPath: join(dir, 'context.db'), projectDir: dir, cwd: dir, worktree: dir, key: 'k' },
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

function seed(store, text = 'alpha beta\ngamma delta\n') {
  const chunks = chunkText(text, 'text', 4096);
  return insertSource(store, {
    sessionId: 'sess-1',
    worktree: '/proj',
    agent: 'desktop',
    kind: 'content',
    label: 'Tool:alpha#1',
    chunks,
    units: [{ ord: 0, body: 'alpha beta' }, { ord: 1, body: 'gamma delta' }],
  });
}

test('storage probe reports FTS5 support', async () => {
  const probe = await probeStorage();
  assert.equal(probe.ok, true, probe.reason);
});

test('openStore creates the schema and WAL mode', async () => {
  const { project, cleanup } = tempProject();
  try {
    const store = await openStore(project);
    try {
      assert.equal(Number(store.raw.prepare('PRAGMA user_version').get().user_version), 1);
      assert.equal(String(store.raw.prepare('PRAGMA journal_mode').get().journal_mode).toLowerCase(), 'wal');
      store.setMeta('k', 'v');
      assert.equal(store.getMeta('k'), 'v');
      assert.equal(store.takeMeta('k'), 'v');
      assert.equal(store.getMeta('k'), undefined);
    } finally {
      store.close();
    }
  } finally {
    cleanup();
  }
});

test('insertSource round-trips its text and resolves by label and handle', async () => {
  const { project, cleanup } = tempProject();
  try {
    await withStore(project, (store) => {
      const inserted = seed(store);
      assert.ok(inserted.sourceId > 0);
      assert.equal(inserted.chunks, 1);
      assert.equal(sourceText(store, inserted.sourceId), 'alpha beta\ngamma delta');
      assert.equal(sourceHandle(inserted.sourceId), `s${inserted.sourceId.toString(36)}`);
      assert.equal(parseSourceHandle(sourceHandle(inserted.sourceId)), inserted.sourceId);
      assert.equal(parseSourceHandle('nope'), null);
      const byLabel = pickSource(store, 'Tool:alpha#1');
      assert.equal(byLabel.id, inserted.sourceId);
      const byHandle = pickSource(store, sourceHandle(inserted.sourceId));
      assert.equal(byHandle.id, inserted.sourceId);
      const suffix = pickSource(store, 'Tool:alpha', true);
      assert.equal(suffix.id, inserted.sourceId);
      const noSuffix = pickSource(store, 'Tool:alpha', false);
      assert.equal(noSuffix.id, null);
      const unitRow = store.raw.prepare('SELECT COUNT(*) AS n FROM line_units').get();
      assert.equal(Number(unitRow.n), 2);
      const span = store.raw.prepare('SELECT unit_lo, unit_hi FROM sources WHERE id = ?').get(inserted.sourceId);
      assert.ok(Number(span.unit_lo) > 0);
      assert.ok(Number(span.unit_hi) >= Number(span.unit_lo));
    });
  } finally {
    cleanup();
  }
});

test('deleting a source removes porter, trigram and unit rows', async () => {
  const { project, cleanup } = tempProject();
  try {
    await withStore(project, (store) => {
      const { sourceId } = seed(store, 'uniqueword alpha\n');
      assert.equal(store.raw.prepare("SELECT rowid FROM chunks WHERE chunks MATCH '\"uniqueword\"'").all().length, 1);
      assert.equal(store.raw.prepare("SELECT rowid FROM chunks_tri WHERE chunks_tri MATCH '\"uniqueword\"'").all().length, 1);
      const deleted = deleteSources(store, { sourceId });
      assert.equal(deleted, 1);
      assert.equal(store.raw.prepare("SELECT rowid FROM chunks WHERE chunks MATCH '\"uniqueword\"'").all().length, 0);
      assert.equal(store.raw.prepare("SELECT rowid FROM chunks_tri WHERE chunks_tri MATCH '\"uniqueword\"'").all().length, 0);
      assert.equal(Number(store.raw.prepare('SELECT COUNT(*) AS n FROM line_units').get().n), 0);
    });
  } finally {
    cleanup();
  }
});

test('purgeProject empties every table', async () => {
  const { project, cleanup } = tempProject();
  try {
    await withStore(project, (store) => {
      seed(store);
      store.raw.prepare("INSERT INTO events(session_id, worktree, agent, kind, created_at, accessed_at) VALUES ('s','w','a','prompt',1,1)").run();
      const deleted = purgeProject(store);
      assert.equal(deleted, 2);
      assert.equal(Number(store.raw.prepare('SELECT COUNT(*) AS n FROM chunks').get().n), 0);
      assert.equal(Number(store.raw.prepare('SELECT COUNT(*) AS n FROM sources').get().n), 0);
      assert.equal(Number(store.raw.prepare('SELECT COUNT(*) AS n FROM events').get().n), 0);
    });
  } finally {
    cleanup();
  }
});

test('retention sweep drops old sources and enforces a size cap', async () => {
  const { project, cleanup } = tempProject();
  try {
    await withStore(project, (store) => {
      const old = seed(store);
      store.raw.prepare('UPDATE sources SET accessed_ts = 1 WHERE id = ?').run(old.sourceId);
      const fresh = seed(store);
      store.raw.prepare('UPDATE sources SET accessed_ts = ? WHERE id = ?').run(Date.now(), fresh.sourceId);
      const deleted = sweepRetention(store, { cutoffMs: 1000, capBytes: 0 });
      assert.equal(deleted, 1);
      assert.equal(Number(store.raw.prepare('SELECT COUNT(*) AS n FROM sources').get().n), 1);
    });
  } finally {
    cleanup();
  }
});