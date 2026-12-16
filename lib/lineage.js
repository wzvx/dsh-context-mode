/**
 * Conversation lineage: which earlier sessions belong to this session's chip.
 *
 * DSH creates a new session id when a conversation is continued/compacted, and an
 * ordinary fork's header does not persist `parentSession` (only side/rewind forks
 * carry one). The child log still inherits the whole event prefix, including the
 * parent's `tool/call` / `tool/result` events. Those events carry the same call ids
 * the context-mode journal stored in `events.call_id` for the parent session, so
 * matching the inherited prefix's call ids against the project database recovers
 * the exact parent session ids without a schema change or an educated guess.
 *
 * The route uses this to sum every session in the current conversation, not the
 * whole project. When the evidence is unavailable it degrades to the current
 * session only; it never falls back to project totals.
 */

const CACHE_LIMIT = 100;
export const LINEAGE_TTL_MS = 5 * 60 * 1000;
export const LINEAGE_MISS_TTL_MS = 30 * 1000;
const CALL_ID_CHUNK = 400;

const SESSION_PREFIX = 'session-';

/** Both spellings peers use for the same session id (`session-<uuid>` / bare uuid). */
export function sessionIdCandidates(sessionId) {
  const id = String(sessionId ?? '').trim();
  if (id === '') return [];
  return id.startsWith(SESSION_PREFIX)
    ? [id, id.slice(SESSION_PREFIX.length)]
    : [id, SESSION_PREFIX + id];
}

/** A bounded cache for resolved lineage; keys are chosen by the route. */
export function createLineageCache() {
  return new Map();
}

function readCache(cache, key, now) {
  if (!(cache instanceof Map) || key === undefined || key === null) return null;
  const hit = cache.get(key);
  if (hit === undefined) return null;
  if (now - hit.at > hit.ttl) {
    cache.delete(key);
    return null;
  }
  return hit.ids;
}

function remember(cache, key, ids, ttl, now) {
  if (!(cache instanceof Map) || key === undefined || key === null) return;
  if (cache.size >= CACHE_LIMIT && !cache.has(key)) {
    const first = cache.keys().next();
    if (!first.done) cache.delete(first.value);
  }
  cache.set(key, { ids, at: now, ttl });
}

/**
 * Call ids that are structural evidence of a tool call in an event range.
 * Tool output text is deliberately not searched: only the event payload fields
 * DSH itself fills for calls/results count.
 * @param {readonly object[]} events
 * @returns {Set<string>}
 */
export function callIdsFromEvents(events) {
  const ids = new Set();
  if (!Array.isArray(events)) return ids;
  const add = (value) => {
    if (typeof value === 'string' && value !== '') ids.add(value);
  };
  for (const event of events) {
    if (event === null || typeof event !== 'object') continue;
    const data = event.data !== null && typeof event.data === 'object' ? event.data : null;
    if (data === null) continue;
    switch (event.type) {
      case 'tool/call':
        add(data.callId);
        break;
      case 'tool/ptc-dispatch-start':
      case 'tool/ptc-dispatch':
        add(data.subCallId);
        add(data.rootCallId);
        break;
      case 'tool/result': {
        const message = data.message !== null && typeof data.message === 'object' ? data.message : null;
        add(data.toolCallId);
        add(message?.toolCallId);
        add(message?.source?.callId);
        break;
      }
      default:
        break;
    }
  }
  return ids;
}

/** Open a stored session snapshot through the optional `sessionData` service. */
export async function openReadonlySession(sessionData, requestedSessionId) {
  if (sessionData === undefined || sessionData === null || typeof sessionData.open !== 'function') return null;
  for (const candidate of sessionIdCandidates(requestedSessionId)) {
    try {
      const data = await sessionData.open(candidate, { mode: 'read' });
      if (data !== null && typeof data === 'object' && data.header !== undefined) {
        const id = String(data.header.id ?? candidate);
        return { data, id };
      }
    } catch {
      /* try the other id spelling, then give up and stay current-only */
    }
  }
  return null;
}

function sessionsByCallIds(raw, callIds, excluded) {
  const found = new Set();
  if (raw === undefined || raw === null || typeof raw.prepare !== 'function') return found;
  const ids = [...callIds].filter((id) => typeof id === 'string' && id !== '');
  for (let i = 0; i < ids.length; i += CALL_ID_CHUNK) {
    const chunk = ids.slice(i, i + CALL_ID_CHUNK);
    const marks = chunk.map(() => '?').join(',');
    let rows;
    try {
      rows = raw.prepare(`SELECT DISTINCT session_id FROM events WHERE call_id IN (${marks})`).all(...chunk);
    } catch {
      continue;
    }
    for (const row of rows) {
      const id = String(row.session_id ?? '');
      if (id !== '' && !excluded.has(id)) found.add(id);
    }
  }
  return found;
}

function sessionsByCandidateIds(raw, sessionId, excluded) {
  const found = new Set();
  const candidates = sessionIdCandidates(sessionId);
  if (candidates.length === 0 || raw === undefined || raw === null || typeof raw.prepare !== 'function') return found;
  const marks = candidates.map(() => '?').join(',');
  let rows;
  try {
    rows = raw.prepare(`SELECT DISTINCT session_id FROM events WHERE session_id IN (${marks})`).all(...candidates);
  } catch {
    return found;
  }
  for (const row of rows) {
    const id = String(row.session_id ?? '');
    if (id !== '' && !excluded.has(id)) found.add(id);
  }
  return found;
}

/**
 * Resolve the session ids that make up one conversation.
 *
 * The current session is always included. Ancestors come from:
 *   1. `header.parentSession`, when DSH persisted one;
 *   2. call ids in the inherited event prefix, matched against `events.call_id`.
 * Side/subagent conversations keep their own chip and do not inherit parent stats.
 *
 * @param {object} args
 * @param {object} [args.sessionData] optional DSH sessionData service
 * @param {{ prepare: Function }} [args.raw] open project database handle
 * @param {string} args.currentSessionId current session id as stored/queried in the DB
 * @param {string} [args.requestedSessionId] session id from the route query (may be bare uuid)
 * @param {{ data: object, id: string }} [args.currentData] already-opened current snapshot
 * @param {Map} [args.cache] lineage cache
 * @param {string} [args.cacheKey] key within the lineage cache
 * @param {number} [args.now] clock override for tests
 * @returns {Promise<string[]>}
 */
export async function resolveLineageSessionIds({
  sessionData,
  raw,
  currentSessionId,
  requestedSessionId,
  currentData,
  cache,
  cacheKey,
  now = Date.now(),
} = {}) {
  const currentId = String(currentSessionId || requestedSessionId || '').trim();
  if (currentId === '') return [];
  const key = cacheKey ?? currentId;
  const cached = readCache(cache, key, now);
  if (cached !== null) return [...cached];

  const excluded = new Set([currentId]);
  const ids = new Set([currentId]);
  let positive = false;

  if (sessionData === undefined || sessionData === null || typeof sessionData.open !== 'function') {
    remember(cache, key, [currentId], LINEAGE_TTL_MS, now);
    return [currentId];
  }

  let opened = currentData;
  if (opened === undefined) opened = await openReadonlySession(sessionData, requestedSessionId || currentId);
  if (opened === null || opened === undefined) {
    remember(cache, key, [currentId], LINEAGE_MISS_TTL_MS, now);
    return [currentId];
  }
  const data = opened.data;
  const header = data.header !== null && typeof data.header === 'object' ? data.header : null;
  if (header !== null) {
    const headerId = String(header.id ?? '');
    if (headerId !== '') excluded.add(headerId);
    const origin = String(header.origin ?? '');
    if (origin === 'side' || origin === 'subagent') {
      remember(cache, key, [currentId], LINEAGE_TTL_MS, now);
      return [currentId];
    }
    if (typeof header.parentSession === 'string' && header.parentSession !== '') {
      for (const id of sessionsByCandidateIds(raw, header.parentSession, excluded)) {
        ids.add(id);
        positive = true;
      }
    }
    const inherited = Number(data.inheritedEventCount) || 0;
    if (header.isSeeded === true && inherited > 0) {
      let events = null;
      try {
        if (typeof data.readEvents === 'function') events = await data.readEvents(0, inherited);
      } catch {
        events = null;
      }
      if (events !== null) {
        const callIds = callIdsFromEvents(events);
        for (const id of sessionsByCallIds(raw, callIds, excluded)) {
          ids.add(id);
          positive = true;
        }
      }
    }
  }

  const out = [...ids];
  remember(cache, key, out, positive || out.length > 1 ? LINEAGE_TTL_MS : LINEAGE_MISS_TTL_MS, now);
  return out;
}