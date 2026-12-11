/**
 * SQLite schema for dsh-context-mode.
 *
 * One database per project. `PRAGMA user_version` is the schema marker; v1 is
 * the first and only version. Every table is created with `IF NOT EXISTS`, so a
 * crash between the first open and the version bump leaves a database that the
 * next open completes instead of corrupting.
 */

export const SCHEMA_VERSION = 1;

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
  unit_hi     INTEGER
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