/**
 * Read-only Web route for the session savings chip.
 *
 * `GET /api/dsh-context-mode/stats?session=<id>[&cwd=<path>]` returns the same
 * report `ctx_stats` produces, plus the numbers the chip renders. The route
 * never creates a database and never writes: it opens an existing project
 * database read-only, or scans the project directory for the session.
 */

import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { resolveProject } from './project.js';
import { buildStats } from './report.js';

const ROUTE_PATH = '/api/dsh-context-mode/stats';
const CACHE_TTL_MS = 30000;
const CACHE_LIMIT = 100;
/** A chip polls every 15s; one warning per unknown session is enough. */
const MISS_LOGGED = new Set();

function sendJson(res, status, body) {
  try {
    res.statusCode = status;
    res.setHeader('content-type', 'application/json; charset=utf-8');
    res.setHeader('cache-control', 'no-store');
    res.end(JSON.stringify(body));
  } catch {
    /* the connection may already be gone */
  }
}

function projectDirs(dataDir) {
  const root = join(dataDir, 'projects');
  try {
    return readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => join(root, entry.name));
  } catch {
    return [];
  }
}

/**
 * The id shape differs by peer: agent-side hooks report `session-<uuid>` while
 * some Web surfaces only know the bare uuid. Both name the same session, and
 * the journal may have written either, so every lookup tries both.
 */
function sessionIdCandidates(sessionId) {
  const id = String(sessionId ?? '').trim();
  if (id === '') return [];
  const PREFIX = 'session-';
  return id.startsWith(PREFIX)
    ? [id, id.slice(PREFIX.length)]
    : [id, PREFIX + id];
}

/**
 * Find the project database that holds rows for this session.
 * @returns {{ dbPath: string, sessionId: string } | null}
 */
function findDbBySession(dataDir, sessionId) {
  const candidates = sessionIdCandidates(sessionId);
  for (const projectDir of projectDirs(dataDir)) {
    const dbPath = join(projectDir, 'context.db');
    if (!existsSync(dbPath)) continue;
    let db;
    try {
      db = new DatabaseSync(dbPath, { readOnly: true });
      for (const candidate of candidates) {
        const hit = db.prepare('SELECT 1 AS ok FROM events WHERE session_id = ? LIMIT 1').get(candidate)
          || db.prepare('SELECT 1 AS ok FROM sources WHERE session_id = ? LIMIT 1').get(candidate);
        if (hit !== undefined) return { dbPath, sessionId: candidate };
      }
    } catch {
      /* a database from another schema version is skipped */
    } finally {
      try {
        db?.close();
      } catch {
        /* ignore */
      }
    }
  }
  return null;
}

/**
 * Build the route descriptor.
 * @param {{ ctx: object, cfg: object, log: object }} deps
 */
export function buildStatsRoute({ ctx, cfg, log }) {
  const cache = new Map();

  function remember(sessionId, found) {
    if (cache.size >= CACHE_LIMIT) {
      const first = cache.keys().next();
      if (!first.done) cache.delete(first.value);
    }
    cache.set(sessionId, { ...found, at: Date.now() });
  }

  function resolveDb(cwd, sessionId) {
    if (cwd !== '' && existsSync(cwd)) {
      try {
        const project = resolveProject(cwd, cfg.dataDir);
        if (existsSync(project.dbPath)) return { dbPath: project.dbPath, sessionId };
      } catch {
        /* fall through to the scan */
      }
    }
    const cached = cache.get(sessionId);
    if (cached !== undefined) {
      if (Date.now() - cached.at <= CACHE_TTL_MS && existsSync(cached.dbPath)) {
        return { dbPath: cached.dbPath, sessionId: cached.sessionId };
      }
      cache.delete(sessionId);
    }
    const found = findDbBySession(cfg.dataDir, sessionId);
    if (found !== null) remember(sessionId, found);
    return found;
  }

  /** One read-only handle for both the summary and the per-call rows. */
  function readSession(dbPath, sessionId) {
    let db;
    try {
      db = new DatabaseSync(dbPath, { readOnly: true });
      const stats = buildStats({ raw: db }, sessionId, cfg);
      return { stats, byTool: readByTool(db, sessionId, 12, stats.session.produced) };
    } finally {
      try {
        db?.close();
      } catch {
        /* ignore */
      }
    }
  }

  /**
   * One row per tool, summed. A session makes dozens of `grep` calls; listing
   * them separately buries the one number the chip is about.
   */
  function readByTool(db, sessionId, limit = 12, totalProduced = 0) {
    try {
      const total = Number(totalProduced) || 0;
      return db.prepare(
        'SELECT tool, sum(sandbox_bytes) AS produced, sum(returned_bytes) AS returned FROM events '
        + 'WHERE session_id = ? AND tool IS NOT NULL GROUP BY tool ORDER BY produced DESC LIMIT ?',
      ).all(sessionId, limit).map((row) => ({
        tool: String(row.tool ?? ''),
        bytes: Number(row.produced) || 0,
        returned: Number(row.returned) || 0,
        share: total > 0 ? Math.round(((Number(row.produced) || 0) / total) * 1000) / 10 : 0,
      }));
    } catch {
      return [];
    }
  }

  return {
    kind: 'exact',
    path: ROUTE_PATH,
    async handler(req, res) {
      try {
        if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: 'Method Not Allowed' });
        const connection = typeof ctx.get === 'function' ? ctx.get('connection') : undefined;
        const rejection = connection?.requestRejection?.(req);
        if (rejection !== undefined) {
          return sendJson(res, rejection, { ok: false, error: rejection === 401 ? 'Unauthorized' : 'Forbidden' });
        }
        const url = new URL(String(req.url ?? ''), 'http://localhost');
        const sessionId = String(url.searchParams.get('session') ?? '').trim();
        if (sessionId === '') return sendJson(res, 400, { ok: false, error: 'session is required' });
        const cwd = String(url.searchParams.get('cwd') ?? '').trim();
        const found = resolveDb(cwd, sessionId);
        if (found === null) {
          if (!MISS_LOGGED.has(sessionId)) {
            MISS_LOGGED.add(sessionId);
            log.warn(`stats route: no journaled rows for session '${sessionId}'`);
          }
          return sendJson(res, 404, { ok: false, error: 'no stats for this session' });
        }
        const { stats, byTool } = readSession(found.dbPath, found.sessionId);
        const session = stats.session;
        return sendJson(res, 200, {
          ok: true,
          session: found.sessionId,
          pct: session.pct,
          calls: session.calls,
          saved: session.saved,
          produced: session.produced,
          returned: session.returned,
          // Net account: clipped at the Host's own per-result caps (see lib/usage.js).
          effectiveSaved: session.effectiveSaved,
          cappedProduced: session.cappedProduced,
          // Distribution: how much of the volume one call owns.
          topShare: session.topShare,
          topBytes: session.topBytes,
          topTool: session.topTool,
          medianPct: session.medianPct,
          reducedCalls: session.reducedCalls,
          over1MB: session.over1MB,
          perCall: session.perCall.slice(0, 8),
          byTool,
          text: stats.text,
        });
      } catch (error) {
        log.warn(`stats route failed: ${error?.message ?? error}`);
        return sendJson(res, 500, { ok: false, error: 'stats unavailable' });
      }
    },
  };
}
