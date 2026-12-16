import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openStore, withStore, probeStorage } from '../lib/db.js';
import { SCHEMA_VERSION, backfillSourceMeta } from '../lib/schema.js';
import { insertSource, findUnreadDuplicate, markSourcesAccessed, sourceText, pickSource, parseSourceHandle, sourceHandle, deleteSources, purgeProject, sweepRetention } from '../lib/store.js';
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

test('a v1 database is migrated in place and keeps its rows', async () => {
  const { project, cleanup } = tempProject();
  try {
    // Build a v1-shaped events table by hand: this is what ships in 0.1/0.2.
    const legacy = new DatabaseSync(project.dbPath);
    legacy.exec(`CREATE TABLE events (
      seq            INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id     TEXT NOT NULL,
      worktree       TEXT NOT NULL,
      agent          TEXT NOT NULL,
      kind           TEXT NOT NULL CHECK (kind IN ('prompt','edit','cmd','toolerr','index','cost','decision')),
      tool           TEXT, key TEXT, path TEXT, ok INTEGER, exit_code INTEGER, bytes INTEGER,
      body           TEXT, turn INTEGER NOT NULL DEFAULT 0,
      sandbox_bytes  INTEGER NOT NULL DEFAULT 0,
      returned_bytes INTEGER NOT NULL DEFAULT 0,
      created_at     INTEGER NOT NULL, accessed_at INTEGER NOT NULL, call_id TEXT
    )`);
    legacy.prepare(
      'INSERT INTO events(session_id, worktree, agent, kind, tool, bytes, sandbox_bytes, returned_bytes, created_at, accessed_at) '
      + "VALUES ('sess-v1', '/p', 'a', 'cmd', 'fl_bash', 10, 100, 10, 1, 1)",
    ).run();
    legacy.exec('PRAGMA user_version = 1');
    legacy.close();

    const store = await openStore(project);
    try {
      assert.equal(Number(store.raw.prepare('PRAGMA user_version').get().user_version), SCHEMA_VERSION);
      const columns = store.raw.prepare("SELECT name FROM pragma_table_info('events')").all().map((row) => row.name);
      assert.ok(columns.includes('batch_size'), 'the new column was added');
      const row = store.raw.prepare("SELECT tool, sandbox_bytes, batch_size FROM events WHERE session_id = 'sess-v1'").get();
      assert.equal(row.tool, 'fl_bash', 'old rows survive the migration');
      assert.equal(Number(row.sandbox_bytes), 100);
      assert.equal(Number(row.batch_size), 0, 'old rows default to zero batches');
    } finally {
      store.close();
    }
  } finally {
    cleanup();
  }
});

test('openStore creates the schema and WAL mode', async () => {
  const { project, cleanup } = tempProject();
  try {
    const store = await openStore(project);
    try {
      assert.equal(Number(store.raw.prepare('PRAGMA user_version').get().user_version), SCHEMA_VERSION);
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

test('a v2 database gains source retrieval columns and backfilled origins', async () => {
  const { project, cleanup } = tempProject();
  try {
    const legacy = new DatabaseSync(project.dbPath);
    legacy.exec(`CREATE TABLE events (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, worktree TEXT NOT NULL, agent TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('prompt','edit','cmd','toolerr','index','cost','decision')),
      tool TEXT, key TEXT, path TEXT, ok INTEGER, exit_code INTEGER, bytes INTEGER, body TEXT, turn INTEGER NOT NULL DEFAULT 0,
      sandbox_bytes INTEGER NOT NULL DEFAULT 0, returned_bytes INTEGER NOT NULL DEFAULT 0,
      batch_size INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, accessed_at INTEGER NOT NULL, call_id TEXT
    )`);
    legacy.exec(`CREATE TABLE sources (
      id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, worktree TEXT NOT NULL, agent TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('path','content','url')), label TEXT NOT NULL, bytes_total INTEGER NOT NULL,
      chunk_count INTEGER NOT NULL, created_ts INTEGER NOT NULL, created_at TEXT NOT NULL, accessed_ts INTEGER NOT NULL,
      unit_lo INTEGER, unit_hi INTEGER
    )`);
    const addEvent = legacy.prepare('INSERT INTO events(session_id, worktree, agent, kind, tool, key, created_at, accessed_at) VALUES (?,?,?,?,?,?,?,?)');
    const addSource = legacy.prepare('INSERT INTO sources(session_id, worktree, agent, kind, label, bytes_total, chunk_count, created_ts, created_at, accessed_ts) VALUES (?,?,?,?,?,?,?,?,?,?)');
    addEvent.run('sess-v2', '/p', 'a', 'index', 'ctx_index', 'docs/manual.md', 10, 10);
    addSource.run('sess-v2', '/p', 'a', 'content', 'ctx_batch:0:1', 100, 1, 1, new Date(1).toISOString(), 1);
    addSource.run('sess-v2', '/p', 'a', 'content', 'docs/manual.md', 100, 1, 1, new Date(1).toISOString(), 1);
    addSource.run('sess-v2', '/p', 'a', 'content', 'fl_bash:cat log', 100, 1, 1, new Date(1).toISOString(), 1);
    legacy.exec('PRAGMA user_version = 2');
    legacy.close();
    const store = await openStore(project);
    try {
      assert.equal(Number(store.raw.prepare('PRAGMA user_version').get().user_version), SCHEMA_VERSION);
      const columns = store.raw.prepare("SELECT name FROM pragma_table_info('sources')").all().map((row) => String(row.name));
      for (const column of ['origin', 'access_count', 'content_hash', 'duplicate_of']) assert.ok(columns.includes(column), column);
      const origins = Object.fromEntries(store.raw.prepare('SELECT label, origin FROM sources').all().map((row) => [String(row.label), String(row.origin)]));
      assert.deepEqual(origins, { 'ctx_batch:0:1': 'batch', 'docs/manual.md': 'index', 'fl_bash:cat log': 'replace' });
      const index = store.raw.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_sources_hash'").get();
      assert.ok(index !== undefined, 'the hash index exists');
      assert.equal(Number(store.raw.prepare('SELECT SUM(access_count) AS n FROM sources').get().n), 0);
    } finally {
      store.close();
    }
  } finally {
    cleanup();
  }
});

test('source access marking and content hashes feed the retrieval metrics', async () => {
  const { project, cleanup } = tempProject();
  try {
    await withStore(project, (store) => {
      const a = seed(store);
      const b = seed(store); // identical stored content
      const rows = store.raw.prepare('SELECT id, content_hash, origin, access_count FROM sources ORDER BY id').all();
      assert.ok(rows[0].content_hash !== null, 'insert stores a content hash');
      assert.equal(rows[0].content_hash, rows[1].content_hash);
      assert.equal(Number(rows[0].access_count), 0);
      assert.equal(findUnreadDuplicate(store, rows[0].content_hash, '/proj').id, b.sourceId, 'newest unread copy wins');
      store.raw.prepare('UPDATE sources SET accessed_ts = 1 WHERE id = ?').run(b.sourceId);
      markSourcesAccessed(store, [b.sourceId]);
      const marked = store.raw.prepare('SELECT access_count, accessed_ts FROM sources WHERE id = ?').get(b.sourceId);
      assert.equal(Number(marked.access_count), 1);
      assert.ok(Number(marked.accessed_ts) > 1, 'access refreshes accessed_ts for LRU retention');
      assert.equal(findUnreadDuplicate(store, rows[0].content_hash, '/proj').id, a.sourceId, 'a read copy is no longer a duplicate candidate');
      // The v3 backfill rebuilds hashes and origins for rows written before the columns existed.
      store.raw.exec("UPDATE sources SET content_hash = NULL, origin = ''");
      backfillSourceMeta(store.raw);
      const restored = store.raw.prepare('SELECT id, content_hash, origin FROM sources ORDER BY id').all();
      assert.equal(restored[0].content_hash, rows[0].content_hash);
      assert.equal(restored[1].content_hash, rows[1].content_hash);
      assert.equal(restored[0].origin, 'replace', 'unlabelled rows default to replacement');
      // With both copies unread, the later one links to the earlier.
      store.raw.exec("UPDATE sources SET access_count = 0, duplicate_of = NULL, content_hash = NULL, origin = ''");
      backfillSourceMeta(store.raw);
      const linked = store.raw.prepare('SELECT id, duplicate_of FROM sources ORDER BY id').all();
      assert.equal(linked[1].duplicate_of, linked[0].id, 'identical unread copies are linked by the backfill');
    });
  } finally {
    cleanup();
  }
});