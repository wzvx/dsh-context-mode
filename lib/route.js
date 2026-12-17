/**
 * Read-only Web route for the session savings chip.
 *
 * `GET /api/dsh-context-mode/stats?session=<id>[&cwd=<path>]` returns the same
 * report `ctx_stats` produces, plus the numbers the chip renders. The route
 * never creates a database and never writes: it opens an existing project
 * database read-only, or scans the project directory for the session.
 *
 * The chip is conversation-scoped: the current session plus the earlier
 * sessions it was continued from (see lib/lineage.js). It never falls back to
 * project-wide totals, because unrelated sessions in the same project must not
 * leak into this conversation's numbers.
 */

import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { resolveProject } from './project.js';
import { buildStats } from './report.js';
import { resolveHostCaps } from './host-caps.js';
import {
  createLineageCache,
  openReadonlySession,
  resolveLineageSessionIds,
  sessionIdCandidates,
} from './lineage.js';

const ROUTE_PATH = '/api/dsh-context-mode/stats';
const CACHE_TTL_MS = 30000;
const CACHE_LIMIT = 100;
const BY_TOOL_LIMIT = 12;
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
  const lineageCache = createLineageCache();

  function remember(sessionId, found) {
    if (cache.size >= CACHE_LIMIT) {
      const first = cache.keys().next();
      if (!first.done) cache.delete(first.value);
    }
    cache.set(sessionId, { ...found, at: Date.now() });
  }

  /** The project database for a working directory, but only if it already exists. */
  function dbForCwd(cwd) {
    if (cwd === '' || !existsSync(cwd)) return null;
    try {
      const project = resolveProject(cwd, cfg.dataDir);
      if (existsSync(project.dbPath)) return project.dbPath;
    } catch {
      /* not a path the project resolver accepts */
    }
    return null;
  }

  function resolveDb(cwd, sessionId) {
    const direct = dbForCwd(cwd);
    if (direct !== null) return { dbPath: direct, sessionId };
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

  /** Optional DSH service; absent in compositions without a session store. */
  function getSessionData() {
    try {
      return typeof ctx.get === 'function' ? ctx.get('sessionData') : undefined;
    } catch {
      return undefined;
    }
  }

  /** One read-only handle for the lineage lookup and the stats report. */
  async function readSession(dbPath, sessionId, lineageRequest, hostCaps) {
    let db;
    try {
      db = new DatabaseSync(dbPath, { readOnly: true });
      let lineageIds = [sessionId];
      try {
        lineageIds = await resolveLineageSessionIds({
          sessionData: lineageRequest.sessionData,
          raw: db,
          currentSessionId: sessionId,
          requestedSessionId: lineageRequest.requestedSessionId,
          currentData: lineageRequest.currentData,
          cache: lineageCache,
          cacheKey: lineageRequest.cacheKey,
        });
      } catch (error) {
        log.warn(`lineage resolution failed: ${error?.message ?? error}`);
      }
      const stats = buildStats({ raw: db }, sessionId, cfg, { scopeSessionIds: lineageIds, hostCaps });
      return { stats, lineageIds };
    } finally {
      try {
        db?.close();
      } catch {
        /* ignore */
      }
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

        const sessionData = getSessionData();
        let found = resolveDb(cwd, sessionId);
        let currentData;
        if (found === null) {
          // A brand-new continuation has no journal rows yet. Its DSH header still
          // names the working directory, whose existing database holds the parent.
          const opened = await openReadonlySession(sessionData, sessionId);
          if (opened !== null) {
            currentData = opened;
            const dbPath = dbForCwd(String(opened.data?.header?.cwd ?? ''));
            if (dbPath !== null) found = { dbPath, sessionId: opened.id };
          }
        }
        if (found === null) {
          if (!MISS_LOGGED.has(sessionId)) {
            MISS_LOGGED.add(sessionId);
            log.warn(`stats route: no journaled rows for session '${sessionId}'`);
          }
          return sendJson(res, 404, { ok: false, error: 'no stats for this session' });
        }

        const cacheKey = `${found.dbPath}\0${sessionId}\0${found.sessionId}`;
        const hostCaps = resolveHostCaps(ctx);
        const { stats, lineageIds } = await readSession(found.dbPath, found.sessionId, {
          sessionData,
          requestedSessionId: sessionId,
          currentData,
          cacheKey,
        }, hostCaps);
        const scope = stats.scope ?? stats.session;
        const current = stats.session;
        const contributing = new Set();
        const lineageSet = new Set(lineageIds.map((id) => String(id)));
        for (const row of stats.rows ?? []) {
          const id = String(row.sessionId ?? '');
          if (lineageSet.has(id)) contributing.add(id);
        }
        const currentHasRows = contributing.has(String(found.sessionId));
        const sessionCount = contributing.size;
        const oldSessions = Math.max(0, sessionCount - (currentHasRows ? 1 : 0));
        const byTool = (stats.scopeByTool ?? []).slice(0, BY_TOOL_LIMIT).map((row) => ({
          tool: String(row.tool ?? ''),
          bytes: Number(row.produced) || 0,
          returned: Number(row.returned) || 0,
          share: scope.produced > 0
            ? Math.round(((Number(row.produced) || 0) / scope.produced) * 1000) / 10
            : 0,
        }));
        return sendJson(res, 200, {
          ok: true,
          scope: 'conversation',
          session: found.sessionId,
          sessionCount,
          oldSessions,
          current: {
            calls: current.calls,
            produced: current.produced,
            returned: current.returned,
            saved: current.saved,
            pct: current.pct,
            effectiveSaved: current.effectiveSaved,
            cappedProduced: current.cappedProduced,
          },
          pct: scope.pct,
          calls: scope.calls,
          saved: scope.saved,
          produced: scope.produced,
          returned: scope.returned,
          // Net account: clipped at the Host's own per-result estimates (see lib/usage.js / lib/host-caps.js).
          effectiveSaved: scope.effectiveSaved,
          cappedProduced: scope.cappedProduced,
          // Distribution: how much of the volume one call owns.
          topShare: scope.topShare,
          topBytes: scope.topBytes,
          topTool: scope.topTool,
          medianPct: scope.medianPct,
          reducedCalls: scope.reducedCalls,
          over1MB: scope.over1MB,
          perCall: (scope.perCall ?? []).slice(0, 8),
          byTool,
          // Structured, live caps so the chip can explain the estimate without hard-coded numbers.
          caps: hostCaps,
          text: stats.text,
        });
      } catch (error) {
        log.warn(`stats route failed: ${error?.message ?? error}`);
        return sendJson(res, 500, { ok: false, error: 'stats unavailable' });
      }
    },
  };
}
