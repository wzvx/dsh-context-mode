/**
 * Database lifecycle for dsh-context-mode.
 *
 * Uses Node's built-in `node:sqlite`. The capability probe runs once; a profile
 * without FTS5/trigram/fts5vocab keeps the plugin active but its tools return a
 * single actionable line instead of throwing into the agent loop.
 *
 * Concurrency: every write is one `BEGIN IMMEDIATE` transaction of synchronous
 * statements, and the database is opened per operation with a 5 s busy timeout.
 * The Host's event loop is single-threaded, so a transaction never interleaves
 * with another one in this process.
 */

import { existsSync, mkdirSync, renameSync } from 'node:fs';
import { applySchema, SCHEMA_VERSION } from './schema.js';
import { drainSpool } from './journal.js';

const DB_TIMEOUT_MS = 5000;
const SQLITE_BUSY = 5;
const SQLITE_CORRUPT = 11;
const SQLITE_NOTADB = 26;

/** One-line, action-shaped storage failure. */
export class StoreError extends Error {
  /**
   * @param {string} code stable code (`NO_SQLITE`, `DB_CORRUPT`, `DB_BUSY`, …).
   * @param {string} message the model-facing line.
   */
  constructor(code, message) {
    super(message);
    this.name = 'StoreError';
    this.code = code;
  }
}

let sqlitePromise;
let probePromise;

async function loadSqlite() {
  if (sqlitePromise === undefined) {
    sqlitePromise = (async () => {
      try {
        return await import('node:sqlite');
      } catch (error) {
        throw new StoreError(
          'NO_SQLITE',
          `node:sqlite failed to load (${error?.message ?? error}). Fix: use a Node 24.15+ runtime.`,
        );
      }
    })();
  }
  return sqlitePromise;
}

/**
 * Probe the SQLite build once for FTS5, the trigram tokenizer and fts5vocab.
 * @returns `{ ok: boolean, reason?: string }`
 */
export async function probeStorage() {
  if (probePromise === undefined) {
    probePromise = (async () => {
      try {
        const { DatabaseSync } = await loadSqlite();
        const db = new DatabaseSync(':memory:');
        try {
          db.exec("CREATE VIRTUAL TABLE f1 USING fts5(x, tokenize='porter unicode61 remove_diacritics 2')");
          db.exec("CREATE VIRTUAL TABLE f2 USING fts5(x, tokenize='trigram', content='')");
          db.exec('CREATE VIRTUAL TABLE f3 USING fts5vocab(f1, \'row\')');
        } finally {
          db.close();
        }
        return { ok: true };
      } catch (error) {
        return { ok: false, reason: error?.message ?? String(error) };
      }
    })();
  }
  return probePromise;
}

function asStoreError(error, fallbackCode = 'DB_ERROR') {
  if (error instanceof StoreError) return error;
  if (error?.code === 'SCHEMA_STALE') {
    return new StoreError('SCHEMA_STALE', `${error.message}. Fix: update dsh-context-mode.`);
  }
  const primary = typeof error?.errcode === 'number' ? error.errcode & 255 : undefined;
  if (primary === undefined) return error instanceof Error ? error : new Error(String(error));
  if (primary === SQLITE_BUSY) {
    return new StoreError('DB_BUSY', 'context.db is busy. Fix: retry the call.');
  }
  if (primary === SQLITE_CORRUPT || primary === SQLITE_NOTADB) {
    return new StoreError('DB_CORRUPT', 'context.db failed an integrity check. Fix: delete the project database and re-index.');
  }
  return new StoreError(fallbackCode, `context.db operation failed: ${error?.message ?? error}. Fix: retry; if it repeats, delete the database.`);
}

/**
 * An open database handle plus the helpers every caller uses.
 */
export class Store {
  /**
   * @param {import('node:sqlite').DatabaseSync} raw
   * @param {string} path
   */
  constructor(raw, path) {
    this.raw = raw;
    this.path = path;
    this.closed = false;
  }

  /** Run one write transaction; `fn` must be synchronous. */
  withWrite(fn) {
    this.raw.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.raw.exec('COMMIT');
      return result;
    } catch (error) {
      try {
        if (this.raw.isTransaction) this.raw.exec('ROLLBACK');
      } catch {
        /* keep the original error */
      }
      throw error;
    }
  }

  /** Read one meta value. */
  getMeta(key) {
    const row = this.raw.prepare('SELECT value FROM meta WHERE key = ?').get(key);
    return row === undefined ? undefined : String(row.value);
  }

  /** Write one meta value. */
  setMeta(key, value) {
    this.raw
      .prepare('INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(key, String(value));
  }

  /** Read and delete one meta value (a one-shot marker). */
  takeMeta(key) {
    const row = this.raw.prepare('DELETE FROM meta WHERE key = ? RETURNING value').get(key);
    return row === undefined ? undefined : String(row.value);
  }

  /** Close with a passive checkpoint. Never throws. */
  close() {
    if (this.closed) return;
    this.closed = true;
    try {
      this.raw.exec('PRAGMA wal_checkpoint(PASSIVE)');
    } catch {
      /* checkpoint is best effort */
    }
    try {
      this.raw.close();
    } catch {
      /* closing twice is harmless */
    }
  }
}

/**
 * Open (and, when missing, create) the database for one project.
 * @param {{ dbPath: string, projectDir: string }} project
 * @returns {Promise<Store>}
 */
/**
 * True when the database file itself cannot be read (a bad header, a truncated
 * file, a WAL that no longer matches). Those are the cases where the index can
 * be thrown away safely: it is derived data, and every recoverable fact is
 * replayed from the spool.
 */
function isCorruptError(error) {
  const primary = typeof error?.errcode === 'number' ? error.errcode & 255 : undefined;
  if (primary === SQLITE_CORRUPT || primary === SQLITE_NOTADB) return true;
  return /malformed|not a database|file is encrypted|database disk image is corrupt/i.test(String(error?.message ?? ''));
}

/** Move the unreadable database (and its side files) out of the way, keeping it for post-mortem. */
function quarantine(project) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  for (const suffix of ['', '-wal', '-shm']) {
    const from = project.dbPath + suffix;
    try {
      if (!existsSync(from)) continue;
      renameSync(from, `${from}.corrupt-${stamp}`);
    } catch {
      /* best effort: the recreate below may then fail, and the caller sees that error */
    }
  }
  return stamp;
}

async function openOnce(project) {
  const { DatabaseSync } = await loadSqlite();
  mkdirSync(project.projectDir, { recursive: true });
  const raw = new DatabaseSync(project.dbPath, { timeout: DB_TIMEOUT_MS });
  try {
    raw.exec(`PRAGMA busy_timeout = ${DB_TIMEOUT_MS}`);
    raw.exec('PRAGMA journal_mode = WAL');
    applySchema(raw);
    raw.exec('PRAGMA synchronous = NORMAL');
  } catch (error) {
    try {
      raw.close();
    } catch {
      /* ignore */
    }
    throw error;
  }
  return new Store(raw, project.dbPath);
}

export async function openStore(project) {
  const capability = await probeStorage();
  if (!capability.ok) {
    throw new StoreError(
      'NO_FTS5',
      `this SQLite build lacks FTS5 (${capability.reason}). Fix: run DSH on a Node 24.15+ runtime with bundled SQLite.`,
    );
  }
  let store;
  try {
    store = await openOnce(project);
  } catch (error) {
    if (!isCorruptError(error)) throw asStoreError(error);
    const stamp = quarantine(project);
    try {
      store = await openOnce(project);
    } catch (again) {
      throw asStoreError(again);
    }
    store.healed = { reason: 'corrupt', at: stamp };
    try {
      store.setMeta('healed-at', stamp);
    } catch {
      /* the marker is a convenience, not a requirement */
    }
  }
  try {
    drainSpool(store);
  } catch {
    /* fail open: a spool that cannot be replayed must not fail the tool call */
  }
  return store;
}

/**
 * Open, run a synchronous callback, and always close.
 * @template T
 * @param {{ dbPath: string, projectDir: string }} project
 * @param {(store: Store) => T} fn
 * @returns {Promise<T>}
 */
export async function withStore(project, fn) {
  const store = await openStore(project);
  try {
    return fn(store);
  } finally {
    store.close();
  }
}

export { asStoreError };

/** Remove a project database and its side files (used only by explicit purge). */
export async function removeProjectDatabase(project) {
  const { rmSync } = await import('node:fs');
  for (const suffix of ['', '-wal', '-shm']) {
    try {
      rmSync(project.dbPath + suffix, { force: true });
    } catch {
      /* ignore */
    }
  }
}

export { SCHEMA_VERSION };