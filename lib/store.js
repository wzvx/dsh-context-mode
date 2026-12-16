/**
 * Source and chunk persistence.
 *
 * A source is one indexed body (a tool result, file, folder member, URL or
 * generated text). Its chunks live in the porter FTS table and, with the same
 * rowid, in the trigram table; deletes always go through the FTS5 `'delete'`
 * command because the trigram table is contentless.
 */

import { MAX_CHUNK_BYTES, chunksHash } from './chunk.js';
import { byteLen } from './util.js';

export const SOURCE_HANDLE_MAX_DIGITS = 10;
const INDEX_WRITE_CHUNK = 1048576;

/** `s<base36 id>` — the short cursor printed in every pointer line. */
export function sourceHandle(id) {
  return `s${Number(id).toString(36)}`;
}

/** Parse a handle back to a source id, rejecting anything that does not round-trip. */
export function parseSourceHandle(text) {
  const s = String(text ?? '');
  if (!s.startsWith('s') || s.length <= 1 || s.length > 1 + SOURCE_HANDLE_MAX_DIGITS) return null;
  let n = 0;
  for (const ch of s.slice(1)) {
    const digit = '0123456789abcdefghijklmnopqrstuvwxyz'.indexOf(ch);
    if (digit < 0) return null;
    n = n * 36 + digit;
  }
  if (!Number.isSafeInteger(n) || n <= 0) return null;
  return sourceHandle(n) === s ? n : null;
}

function normalizeLabel(label) {
  return String(label ?? '').split('\\').join('/');
}

/**
 * Insert one source with its chunks and line units, in one transaction.
 * @param {import('./db.js').Store} store
 * @param {{
 *   sessionId: string, worktree: string, agent: string,
 *   kind: 'path'|'content'|'url', label: string,
 *   chunks: import('./chunk.js').Chunk[],
 *   units?: { ord: number, body: string }[],
 *   createdTs?: number,
 *   origin?: 'replace'|'index'|'exec'|'batch',
 *   duplicateOf?: number|null,
 * }} input
 * @returns {{ sourceId: number, chunks: number }}
 */
export function insertSource(store, input) {
  const chunks = input.chunks ?? [];
  if (chunks.length === 0) return { sourceId: 0, chunks: 0 };
  const createdTs = input.createdTs ?? Date.now();
  const createdAt = new Date(createdTs).toISOString();
  const label = normalizeLabel(input.label);
  const bytesTotal = chunks.reduce((sum, chunk) => sum + chunk.bytes, 0);
  const units = input.units ?? [];
  const hash = chunksHash(chunks);
  const origin = String(input.origin ?? '');
  const duplicateOf = Number.isInteger(input.duplicateOf) && input.duplicateOf > 0 ? input.duplicateOf : null;

  return store.withWrite(() => {
    const row = store.raw
      .prepare(`INSERT INTO sources(session_id, worktree, agent, kind, label, bytes_total, chunk_count, created_ts, created_at, accessed_ts, origin, access_count, content_hash, duplicate_of)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?) RETURNING id`)
      .get(input.sessionId, input.worktree, input.agent, input.kind, label, bytesTotal, chunks.length, createdTs, createdAt, createdTs, origin, hash, duplicateOf);
    const sourceId = Number(row.id);

    for (const chunk of chunks) {
      const info = store.raw
        .prepare('INSERT INTO chunks(source_id, session_id, worktree, agent, ord, body, title) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(sourceId, input.sessionId, input.worktree, input.agent, chunk.ord, chunk.text, chunk.title ?? '');
      const rid = Number(info.lastInsertRowid);
      store.raw.prepare('INSERT INTO chunks_tri(rowid, body, title) VALUES (?, ?, ?)').run(rid, chunk.text, chunk.title ?? '');
    }

    if (units.length > 0) {
      let lo = null;
      let hi = null;
      for (const unit of units) {
        const info = store.raw
          .prepare('INSERT INTO line_units(body, source_id, session_id, ord) VALUES (?, ?, ?, ?)')
          .run(unit.body, sourceId, input.sessionId, unit.ord);
        const rid = Number(info.lastInsertRowid);
        lo = lo === null ? rid : Math.min(lo, rid);
        hi = hi === null ? rid : Math.max(hi, rid);
      }
      store.raw.prepare('UPDATE sources SET unit_lo = ?, unit_hi = ? WHERE id = ?').run(lo, hi, sourceId);
    }
    return { sourceId, chunks: chunks.length };
  });
}

/** The stored text of one source, re-joined from its chunks. */
export function sourceText(store, sourceId) {
  const rows = store.raw
    .prepare('SELECT body FROM chunks WHERE source_id = ? ORDER BY ord ASC')
    .all(sourceId);
  let out = '';
  let prev = null;
  for (const row of rows) {
    const body = String(row.body ?? '');
    if (prev !== null) out += prev.endsWith('\n') || prev.length >= MAX_CHUNK_BYTES - 3 ? '' : '\n\n';
    out += body;
    prev = body;
  }
  return out;
}

/**
 * Record that a retrieval actually returned content from these sources. Bumps
 * `access_count` (so the report can tell an unread source from a read one) and
 * refreshes `accessed_ts` (so retention and the cap sweep are true LRU).
 * @param {import('./db.js').Store} store
 * @param {Iterable<number>} ids
 * @param {number} [now]
 * @returns {number} rows updated
 */
export function markSourcesAccessed(store, ids, now = Date.now()) {
  const unique = [...new Set([...(ids ?? [])].map(Number).filter((id) => Number.isInteger(id) && id > 0))];
  if (unique.length === 0) return 0;
  return store.withWrite(() => {
    const stmt = store.raw.prepare('UPDATE sources SET accessed_ts = ?, access_count = access_count + 1 WHERE id = ?');
    let changed = 0;
    for (const id of unique) changed += Number(stmt.run(now, id).changes ?? 0);
    return changed;
  });
}

/**
 * Newest unread source in the worktree holding the exact same stored content.
 * Used by the replace hook to notice that a tool re-produced something the
 * index already had (and the model had not read back).
 * @param {import('./db.js').Store} store
 * @param {string} hash from {@link chunksHash}
 * @param {string} worktree
 * @returns {{ id: number, sessionId: string } | null}
 */
export function findUnreadDuplicate(store, hash, worktree) {
  if (typeof hash !== 'string' || hash === '') return null;
  const row = store.raw
    .prepare('SELECT id, session_id FROM sources WHERE content_hash = ? AND worktree = ? AND access_count = 0 ORDER BY id DESC LIMIT 1')
    .get(hash, worktree);
  return row === undefined ? null : { id: Number(row.id), sessionId: String(row.session_id) };
}

/** Delete chunk rows (porter, trigram and units) for one source, one label or all. */
export function deleteChunkRows(store, scope) {
  if (scope.all === true) {
    store.raw.exec("INSERT INTO chunks_tri(chunks_tri) VALUES ('delete-all')");
    store.raw.exec('DELETE FROM line_units');
    store.raw.exec('UPDATE sources SET unit_lo = NULL, unit_hi = NULL WHERE unit_lo IS NOT NULL');
    store.raw.exec('DELETE FROM chunks');
    return;
  }
  const byLabel = typeof scope.label === 'string';
  const where = byLabel ? 'source_id IN (SELECT id FROM sources WHERE label = ?)' : 'source_id = ?';
  const value = byLabel ? scope.label : scope.sourceId;
  const own = byLabel ? 'label = ?' : 'id = ?';
  store.raw
    .prepare(`INSERT INTO chunks_tri(chunks_tri, rowid, body, title) SELECT 'delete', rowid, body, title FROM chunks WHERE ${where}`)
    .run(value);
  store.raw.prepare(`DELETE FROM line_units WHERE ${where}`).run(value);
  store.raw.prepare(`UPDATE sources SET unit_lo = NULL, unit_hi = NULL WHERE ${own}`).run(value);
  store.raw.prepare(`DELETE FROM chunks WHERE ${where}`).run(value);
}

/**
 * Resolve the source a label, handle or `label#suffix` names.
 * Order: exact label, forward-slash label, newest row with that label, handle,
 * then (when `suffix`) a label beginning with `<arg>#`.
 * @returns {{ id: number|null, label: string, via: string }}
 */
export function pickSource(store, given, suffix = true) {
  const arg = String(given ?? '');
  const label = normalizeLabel(arg);
  const exact = store.raw.prepare('SELECT id, label FROM sources WHERE label = ? ORDER BY id DESC LIMIT 1').get(label);
  if (exact !== undefined) return { id: Number(exact.id), label: String(exact.label), via: 'label' };
  const handle = parseSourceHandle(arg);
  if (handle !== null) {
    const row = store.raw.prepare('SELECT id, label FROM sources WHERE id = ?').get(handle);
    if (row !== undefined) return { id: Number(row.id), label: String(row.label), via: 'handle' };
  }
  if (suffix) {
    const row = store.raw
      .prepare('SELECT id, label FROM sources WHERE label LIKE ? ORDER BY id DESC LIMIT 1')
      .get(`${label}#%`);
    if (row !== undefined && String(row.label).lastIndexOf('#') === label.length) {
      return { id: Number(row.id), label: String(row.label), via: 'label-suffix' };
    }
  }
  return { id: null, label: arg, via: 'none' };
}

/** Newest label serial for `prefix` in one session (MAX, never COUNT, so a purged label is not reused). */
export function nextLabelSerial(store, sessionId, prefix) {
  const row = store.raw
    .prepare(`SELECT COALESCE(MAX(CAST(substr(label, length(?) + 1) AS INTEGER)), 0) + 1 AS n
              FROM sources WHERE session_id = ? AND substr(label, 1, length(?)) = ?`)
    .get(prefix, sessionId, prefix, prefix);
  return Number(row?.n ?? 1);
}

/** Stored-source rows, newest first, for a source-card or listing reply. */
export function listSources(store, { sessionId, worktree, limit = 20 } = {}) {
  if (typeof sessionId === 'string' && sessionId !== '') {
    return store.raw
      .prepare('SELECT id, label, bytes_total, chunk_count, kind, created_ts FROM sources WHERE session_id = ? ORDER BY id DESC LIMIT ?')
      .all(sessionId, limit);
  }
  if (typeof worktree === 'string' && worktree !== '') {
    return store.raw
      .prepare('SELECT id, label, bytes_total, chunk_count, kind, created_ts FROM sources WHERE worktree = ? ORDER BY id DESC LIMIT ?')
      .all(worktree, limit);
  }
  return store.raw.prepare('SELECT id, label, bytes_total, chunk_count, kind, created_ts FROM sources ORDER BY id DESC LIMIT ?').all(limit);
}

/** Delete sources and their chunks by label or id. Returns the deleted source count. */
export function deleteSources(store, { sourceId, label } = {}) {
  return store.withWrite(() => {
    if (typeof label === 'string') {
      const ids = store.raw.prepare('SELECT id FROM sources WHERE label = ?').all(label).map((row) => Number(row.id));
      for (const id of ids) {
        deleteChunkRows(store, { sourceId: id });
        store.raw.prepare('DELETE FROM sources WHERE id = ?').run(id);
      }
      return ids.length;
    }
    if (Number.isInteger(sourceId)) {
      deleteChunkRows(store, { sourceId });
      const info = store.raw.prepare('DELETE FROM sources WHERE id = ?').run(sourceId);
      return Number(info.changes ?? 0);
    }
    return 0;
  });
}

/** Delete every event row for one session. */
export function purgeSession(store, sessionId) {
  const info = store.raw.prepare('DELETE FROM events WHERE session_id = ?').run(sessionId);
  return Number(info.changes ?? 0);
}

/** Delete every chunk, source and event row. */
export function purgeProject(store) {
  return store.withWrite(() => {
    deleteChunkRows(store, { all: true });
    const sources = store.raw.prepare('DELETE FROM sources').run();
    const events = store.raw.prepare('DELETE FROM events').run();
    return Number(sources.changes ?? 0) + Number(events.changes ?? 0);
  });
}

/** Total stored content bytes (for the lazy retention cap). */
export function storedBytes(store) {
  const row = store.raw.prepare('SELECT COALESCE(SUM(bytes_total), 0) AS n FROM sources').get();
  return Number(row?.n ?? 0);
}

/** Delete sources older than `cutoffMs`, oldest first, until under `capBytes`. */
export function sweepRetention(store, { cutoffMs, capBytes }) {
  return store.withWrite(() => {
    let deleted = 0;
    const old = store.raw.prepare('SELECT id, bytes_total FROM sources WHERE accessed_ts < ? ORDER BY accessed_ts ASC').all(cutoffMs);
    for (const row of old) {
      deleteChunkRows(store, { sourceId: Number(row.id) });
      store.raw.prepare('DELETE FROM sources WHERE id = ?').run(Number(row.id));
      deleted += 1;
    }
    let total = storedBytes(store);
    if (capBytes > 0 && total > capBytes) {
      const rows = store.raw.prepare('SELECT id, bytes_total FROM sources ORDER BY accessed_ts ASC, id ASC').all();
      for (const row of rows) {
        if (total <= capBytes) break;
        deleteChunkRows(store, { sourceId: Number(row.id) });
        store.raw.prepare('DELETE FROM sources WHERE id = ?').run(Number(row.id));
        total -= Number(row.bytes_total ?? 0);
        deleted += 1;
      }
    }
    return deleted;
  });
}

/** Label for one tool result: `<tool>:<first line>#<callId|turn>`, at most 80 chars. */
export function toolSourceLabel(toolName, detail, suffix) {
  const chars = Array.from(`${toolName}:${String(detail ?? '')}`);
  const head = chars.slice(0, 80).join('');
  return `${head}#${suffix}`;
}

export { byteLen, normalizeLabel };
