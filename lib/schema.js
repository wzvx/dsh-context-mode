/**
 * SQLite schema for dsh-context-mode.
 *
 * One database per project. `PRAGMA user_version` is the schema marker; v2 adds
 * `events.batch_size`, v3 adds the source retrieval columns (`origin`,
 * `access_count`, `content_hash`, `duplicate_of`). Older databases are migrated
 * in place, never rebuilt. Every table is created with `IF NOT EXISTS`, so a
 * crash between the first open and the version bump leaves a database that the
 * next open completes instead of corrupting.
 */

import { chunksHash } from './chunk.js';

export const SCHEMA_VERSION = 3;

/** The one tokenizer shared by the store and the in-memory ranking table. */
export const FTS_TOKENIZE = "tokenize = 'porter unicode61 remove_diacritics 2'";

const DDL = `
CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS events (
  seq            INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id     TEXT NOT NULL,
  worktree       TEXT NOT NULL,
  agent          TEXT NOT NULL,
  kind           TEXT NOT NULL CHECK (kind IN ('prompt','edit','cmd','toolerr','index','cost','decision')),
  tool           TEXT,
  key            TEXT,
  path           TEXT,
  ok             INTEGER,
  exit_code      INTEGER,
  bytes          INTEGER,
  body           TEXT,
  turn           INTEGER NOT NULL DEFAULT 0,
  sandbox_bytes  INTEGER NOT NULL DEFAULT 0,
  returned_bytes INTEGER NOT NULL DEFAULT 0,
  -- commands covered by one ctx_batch call; 0 for every other tool
  batch_size     INTEGER NOT NULL DEFAULT 0,
  created_at     INTEGER NOT NULL,
  accessed_at    INTEGER NOT NULL,
  call_id        TEXT
);
CREATE INDEX IF NOT EXISTS idx_events_session_kind_seq ON events(session_id, kind, seq);
CREATE INDEX IF NOT EXISTS idx_events_session_kind_key_seq ON events(session_id, kind, key, seq);
CREATE INDEX IF NOT EXISTS idx_events_call_id ON events(call_id) WHERE call_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_events_cost_session_turn ON events(session_id, turn) WHERE kind = 'cost';

CREATE TABLE IF NOT EXISTS sources (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id  TEXT NOT NULL,
  worktree    TEXT NOT NULL,
  agent       TEXT NOT NULL,
  kind        TEXT NOT NULL CHECK (kind IN ('path','content','url')),
  label       TEXT NOT NULL,
  bytes_total INTEGER NOT NULL,
  chunk_count INTEGER NOT NULL,
  created_ts  INTEGER NOT NULL,
  created_at  TEXT NOT NULL,
  accessed_ts INTEGER NOT NULL,
  unit_lo     INTEGER,
  unit_hi     INTEGER,
  -- v3: where the source came from, how often it was retrieved, and whether
  -- a later replacement re-produced content an unread copy already held.
  origin       TEXT NOT NULL DEFAULT '',
  access_count INTEGER NOT NULL DEFAULT 0,
  content_hash TEXT,
  duplicate_of INTEGER
);
CREATE INDEX IF NOT EXISTS idx_sources_accessed ON sources(accessed_ts);
CREATE INDEX IF NOT EXISTS idx_sources_session ON sources(session_id, id);
CREATE INDEX IF NOT EXISTS idx_sources_label ON sources(label);

CREATE VIRTUAL TABLE IF NOT EXISTS chunks USING fts5(
  source_id UNINDEXED,
  session_id UNINDEXED,
  worktree UNINDEXED,
  agent UNINDEXED,
  ord UNINDEXED,
  body,
  title,
  ${FTS_TOKENIZE}
);

CREATE VIRTUAL TABLE IF NOT EXISTS chunks_tri USING fts5(
  body,
  title,
  tokenize = 'trigram',
  content = ''
);

CREATE VIRTUAL TABLE IF NOT EXISTS chunks_vocab USING fts5vocab(chunks, 'row');

CREATE VIRTUAL TABLE IF NOT EXISTS line_units USING fts5(
  body,
  source_id UNINDEXED,
  session_id UNINDEXED,
  ord UNINDEXED,
  ${FTS_TOKENIZE}
);
`;

function ensureColumns(raw, table, columns) {
  const present = new Set(raw.prepare(`SELECT name FROM pragma_table_info('${table}')`).all().map((row) => String(row.name)));
  for (const [name, ddl] of Object.entries(columns)) {
    if (!present.has(name)) raw.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${ddl}`);
  }
}

/**
 * Backfill the v3 source columns for rows written by older versions. Origin is
 * inferred from the label prefix and the journal (`ctx_index` rows carry a
 * matching `kind='index'` event with `tool='ctx_index'`); everything else was
 * created by the replace hook. The content hash is rebuilt from the stored
 * chunks with the same algorithm `insertSource` uses, and identical unread
 * sources in one worktree are linked oldest-to-newest the way the replace hook
 * links them at runtime.
 * @param {import('node:sqlite').DatabaseSync} raw
 */
export function backfillSourceMeta(raw) {
  raw.exec(`UPDATE sources SET origin = CASE
      WHEN label LIKE 'ctx_batch:%' THEN 'batch'
      WHEN label LIKE 'ctx_execute:%' THEN 'exec'
      WHEN EXISTS (SELECT 1 FROM events e WHERE e.session_id = sources.session_id AND e.kind = 'index' AND e.tool = 'ctx_index' AND e.key = sources.label) THEN 'index'
      ELSE 'replace' END
    WHERE origin = ''`);
  const pending = new Set(raw.prepare('SELECT id FROM sources WHERE content_hash IS NULL').all().map((row) => Number(row.id)));
  if (pending.size > 0) {
    // One ordered pass over the FTS table: a chunk lookup per source is a full
    // virtual-table scan each time (17 s on an 80 MB database; this is 82 ms).
    const update = raw.prepare('UPDATE sources SET content_hash = ? WHERE id = ?');
    let currentId = null;
    let parts = [];
    const flush = () => {
      if (currentId !== null && parts.length > 0 && pending.has(currentId)) {
        update.run(chunksHash(parts.map((text) => ({ text }))), currentId);
      }
      parts = [];
    };
    for (const row of raw.prepare('SELECT source_id, body FROM chunks ORDER BY source_id ASC, ord ASC').iterate()) {
      const id = Number(row.source_id);
      if (id !== currentId) {
        flush();
        currentId = id;
      }
      parts.push(String(row.body ?? ''));
    }
    flush();
  }
  // Link identical unread copies: the later row points at the newest earlier
  // unread copy with the same content in the same worktree.
  const rows = raw.prepare('SELECT id, worktree, content_hash, duplicate_of, access_count FROM sources WHERE content_hash IS NOT NULL ORDER BY id ASC').all();
  const unread = new Map();
  const link = raw.prepare('UPDATE sources SET duplicate_of = ? WHERE id = ?');
  for (const row of rows) {
    const key = `${String(row.worktree)}\u0000${String(row.content_hash)}`;
    const previous = unread.get(key);
    if (previous !== undefined && row.duplicate_of === null) link.run(previous, Number(row.id));
    if (Number(row.access_count) === 0) unread.set(key, Number(row.id));
  }
}

/**
 * Migrate an older database in place. ALTER TABLE keeps every row, and the
 * column checks make a fresh database (already created from DDL) a no-op.
 * @param {import('node:sqlite').DatabaseSync} raw
 * @param {number} from the version the database had before this open.
 */
function migrate(raw, from) {
  if (from < 2) {
    ensureColumns(raw, 'events', { batch_size: 'INTEGER NOT NULL DEFAULT 0' });
  }
  if (from < 3) {
    ensureColumns(raw, 'sources', {
      origin: "TEXT NOT NULL DEFAULT ''",
      access_count: 'INTEGER NOT NULL DEFAULT 0',
      content_hash: 'TEXT',
      duplicate_of: 'INTEGER',
    });
    backfillSourceMeta(raw);
  }
  // Indexes on v3 columns cannot live in DDL: on an older database the DDL
  // runs before the columns exist.
  raw.exec('CREATE INDEX IF NOT EXISTS idx_sources_hash ON sources(content_hash)');
}

function userVersion(raw) {
  const row = raw.prepare('PRAGMA user_version').get();
  return Number(row?.user_version ?? 0);
}

/**
 * Apply the schema if the database is older. A newer database is refused rather
 * than written.
 * @param {import('node:sqlite').DatabaseSync} raw an open database handle.
 */
export function applySchema(raw) {
  const version = userVersion(raw);
  if (version === SCHEMA_VERSION) return;
  if (version > SCHEMA_VERSION) {
    const error = new Error(`database schema v${version} is newer than this plugin (v${SCHEMA_VERSION})`);
    error.code = 'SCHEMA_STALE';
    throw error;
  }
  raw.exec('BEGIN IMMEDIATE');
  try {
    raw.exec(DDL);
    migrate(raw, version);
    raw.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    raw.exec('COMMIT');
  } catch (error) {
    try {
      if (raw.isTransaction) raw.exec('ROLLBACK');
    } catch {
      /* the rollback itself failed; the original error wins */
    }
    throw error;
  }
}
