/**
 * Journal: one row per prompt, edit, command, tool error, indexed source,
 * decision or cost event. The journal is what survives a context compaction,
 * so every row is a durable fact about the session, never a summary.
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { canonicalText, firstLine } from './util.js';

/**
 * Durable spool for a journal row that could not be written.
 *
 * Ported from context-mode v2 (HOOK_SPOOL_DIR / SPOOL_CLAIM_STALE_MS): a busy
 * or momentarily broken database must never cost the session a fact, so the row
 * goes to `<project>/pending/events.jsonl` and is replayed on a later open. A
 * claim file left behind by a killed process is taken back after 30 s.
 */
const SPOOL_DIR = 'pending';
const SPOOL_FILE = 'events.jsonl';
const SPOOL_CLAIM_STALE_MS = 30000;

function spoolPath(store) {
  return join(dirname(store.path), SPOOL_DIR, SPOOL_FILE);
}

const INSERT_EVENT = `INSERT INTO events(session_id, worktree, agent, kind, tool, key, path, ok, exit_code, bytes,
                                           body, turn, sandbox_bytes, returned_bytes, batch_size, created_at, accessed_at, call_id)
                      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

const INSERT_COST = `INSERT OR IGNORE INTO events(session_id, worktree, agent, kind, tool, key, path, ok, exit_code, bytes,
                                                  body, turn, sandbox_bytes, returned_bytes, created_at, accessed_at, call_id)
                     VALUES (?, ?, ?, 'cost', NULL, NULL, NULL, NULL, NULL, 0, NULL, ?, 0, 0, ?, ?, NULL)`;

/**
 * Append one journal row.
 * @param {import('./db.js').Store} store
 * @param {{
 *   sessionId: string, worktree: string, agent: string, kind: string,
 *   tool?: string|null, key?: string|null, path?: string|null,
 *   ok?: boolean|null, exitCode?: number|null, bytes?: number,
 *   body?: string|null, turn?: number, sandboxBytes?: number, returnedBytes?: number,
 *   batchSize?: number, callId?: string|null, at?: number,
 * }} row
 * @returns {number} the row's seq (0 when a cost row was deduplicated)
 */
export function appendEvent(store, row) {
  const now = Number.isFinite(row.at) ? row.at : Date.now();
  try {
    return insertEvent(store, row, now);
  } catch (error) {
    spoolAppend(store, { ...row, at: now });
    return 0;
  }
}

/** Write one row into the events table (no error handling: appendEvent wraps it). */
function insertEvent(store, row, now) {
  if (row.kind === 'cost') {
    store.raw
      .prepare(INSERT_COST)
      .run(row.sessionId, row.worktree, row.agent, row.turn ?? 0, now, now);
    const kept = store.raw
      .prepare("SELECT seq FROM events WHERE kind = 'cost' AND session_id = ? AND turn = ?")
      .get(row.sessionId, row.turn ?? 0);
    return Number(kept?.seq ?? 0);
  }
  const info = store.raw.prepare(INSERT_EVENT).run(
    row.sessionId,
    row.worktree,
    row.agent,
    row.kind,
    row.tool ?? null,
    row.key ?? null,
    row.path ?? null,
    row.ok === undefined || row.ok === null ? null : row.ok ? 1 : 0,
    row.exitCode ?? null,
    row.bytes ?? 0,
    row.body ?? null,
    row.turn ?? 0,
    row.sandboxBytes ?? 0,
    row.returnedBytes ?? 0,
    row.batchSize ?? 0,
    now,
    now,
    row.callId ?? null,
  );
  return Number(info.lastInsertRowid);
}

/** Append one row to the spool file; never throws. */
function spoolAppend(store, row) {
  try {
    const file = spoolPath(store);
    mkdirSync(dirname(file), { recursive: true });
    appendFileSync(file, JSON.stringify(row) + '\n');
  } catch {
    /* the spool is the last resort: if it fails too, the fact is lost */
  }
}

/**
 * Replay spooled rows into the store. Best effort: rows that still fail stay in
 * the spool for the next attempt.
 * @returns {number} how many rows were written.
 */
export function drainSpool(store, { now = Date.now() } = {}) {
  const file = spoolPath(store);
  const dir = dirname(file);
  if (!existsSync(dir)) return 0;
  let names;
  try {
    names = readdirSync(dir);
  } catch {
    return 0;
  }
  for (const name of names) {
    if (!name.startsWith(SPOOL_FILE + '.claim-')) continue;
    const claim = join(dir, name);
    try {
      if (now - statSync(claim).mtimeMs < SPOOL_CLAIM_STALE_MS) continue;
      renameSync(claim, file);
    } catch {
      /* another process already recovered it */
    }
  }
  if (!existsSync(file)) return 0;
  const claim = `${file}.claim-${process.pid}-${now}`;
  try {
    renameSync(file, claim);
  } catch {
    return 0;
  }
  let lines = [];
  try {
    lines = readFileSync(claim, 'utf8').split('\n').filter((line) => line.trim() !== '');
  } catch {
    lines = [];
  }
  let drained = 0;
  const failed = [];
  for (const line of lines) {
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    try {
      insertEvent(store, row, Number.isFinite(row.at) ? row.at : now);
      drained += 1;
    } catch {
      failed.push(line);
    }
  }
  try {
    if (failed.length > 0) appendFileSync(file, failed.join('\n') + '\n');
    rmSync(claim, { force: true });
  } catch {
    /* keep the claim: the next drain retries it */
  }
  return drained;
}

/** Deterministic dedup key for a shell command. */
export function canonicalKey(tool, command) {
  return `${tool}:${canonicalText(command)}`;
}

/** One journal row by primary key. */
export function readEventBySeq(store, seq) {
  return store.raw.prepare('SELECT * FROM events WHERE seq = ?').get(seq);
}

/** Rows of one session in seq order, optionally one kind. */
export function readSessionEvents(store, sessionId, kind) {
  if (typeof sessionId !== 'string' || sessionId === '') return [];
  if (typeof kind === 'string') {
    return store.raw.prepare('SELECT * FROM events WHERE session_id = ? AND kind = ? ORDER BY seq ASC').all(sessionId, kind);
  }
  return store.raw.prepare('SELECT * FROM events WHERE session_id = ? ORDER BY seq ASC').all(sessionId);
}

/**
 * Rows the state block can use: whole rows, with `body` read only where the
 * block shows text (prompt and decision rows).
 */
export function readStateRows(store, sessionId) {
  if (typeof sessionId !== 'string' || sessionId === '') return [];
  return store.raw
    .prepare(`SELECT seq, session_id, kind, tool, key, path, ok, turn, created_at,
                     CASE WHEN kind IN ('prompt','decision') THEN body ELSE NULL END AS body
              FROM events WHERE session_id = ? AND kind <> 'cost' ORDER BY seq ASC`)
    .all(sessionId);
}

/** Newest prompt body of one session. */
export function readLastPrompt(store, sessionId) {
  const row = store.raw
    .prepare("SELECT body FROM events WHERE session_id = ? AND kind = 'prompt' ORDER BY seq DESC LIMIT 1")
    .get(sessionId);
  return row === undefined ? '' : String(row.body ?? '');
}

/** Rows for prompt-match recall: this session up to a boundary, plus the worktree. */
export function readRecallRows(store, sessionId, worktree, limit, maxSeq) {
  return store.raw
    .prepare(`SELECT seq, session_id, kind, tool, key, path, ok, body, created_at
              FROM events
              WHERE kind <> 'cost' AND ((session_id = ? AND seq <= ?) OR (worktree = ? AND session_id <> ?))
              ORDER BY seq DESC LIMIT ?`)
    .all(sessionId, maxSeq, worktree, sessionId, limit);
}

/** Highest seq of one session, or 0. */
export function lastSessionSeq(store, sessionId) {
  const row = store.raw.prepare('SELECT COALESCE(MAX(seq), 0) AS n FROM events WHERE session_id = ?').get(sessionId);
  return Number(row?.n ?? 0);
}

/** Highest source id in the database, or 0. */
export function maxSourceId(store) {
  const row = store.raw.prepare('SELECT COALESCE(MAX(id), 0) AS n FROM sources').get();
  return Number(row?.n ?? 0);
}

/** Whether this session has any journal row. */
export function hasSessionRows(store, sessionId) {
  if (typeof sessionId !== 'string' || sessionId === '') return false;
  return store.raw.prepare('SELECT 1 AS hit FROM events WHERE session_id = ? LIMIT 1').get(sessionId) !== undefined;
}

/** Short text of a row, for report lines. */
export function rowLine(row) {
  return firstLine(row.body ?? row.key ?? row.path ?? '');
}

/** One line of the compacted state block, without its `#seq` prefix. */
export function candidateLine(row) {
  switch (row.kind) {
    case 'prompt':
      return `now: ${firstLine(row.body ?? '')}`;
    case 'toolerr':
      return `error #${row.seq} ${row.tool ?? 'tool'}: ${row.key ?? ''}`;
    case 'edit':
      return `edited ${row.path ?? ''}`;
    case 'decision':
      return `decided #${row.seq}: ${firstLine(row.body ?? '')}`;
    case 'index':
      return `indexed ${row.key ?? row.path ?? ''}`;
    default:
      return `${row.kind} #${row.seq}: ${rowLine(row)}`;
  }
}