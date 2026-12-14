import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveConfig } from '../lib/config.js';
import { withStore } from '../lib/db.js';
import { appendEvent } from '../lib/journal.js';
import { resolveProject } from '../lib/project.js';
import { buildStatsRoute } from '../lib/route.js';

function projectCount(dataDir) {
  try {
    return readdirSync(join(dataDir, 'projects')).length;
  } catch {
    return 0;
  }
}

function fakeRes() {
  return {
    statusCode: 0,
    headers: {},
    body: '',
    setHeader(name, value) {
      this.headers[String(name).toLowerCase()] = value;
    },
    end(body) {
      this.body = String(body ?? '');
    },
  };
}

function harness() {
  const dir = mkdtempSync(join(tmpdir(), 'ctx-mode-route-'));
  const dataDir = mkdtempSync(join(tmpdir(), 'ctx-mode-routedata-'));
  const cfg = resolveConfig({ dataDir });
  const project = resolveProject(dir, dataDir);
  const log = { warn() {}, info() {}, error() {} };
  return {
    dir,
    dataDir,
    cfg,
    project,
    log,
    seed: (fn) => withStore(project, fn),
    route(connection) {
      const ctx = { get: (name) => (name === 'connection' ? connection : undefined) };
      return buildStatsRoute({ ctx, cfg, log });
    },
    cleanup: () => {
      rmSync(dir, { recursive: true, force: true });
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

test('the stats route returns the report for a known session', async () => {
  const h = harness();
  try {
    await h.seed((store) => {
      appendEvent(store, {
        sessionId: 'sess-route', worktree: h.project.worktree, agent: 'a', kind: 'index', tool: 'fl_bash',
        key: 'log', ok: true, sandboxBytes: 100000, returnedBytes: 100, turn: 1,
      });
    });
    const route = h.route(undefined);
    const res = fakeRes();
    await route.handler({ method: 'GET', url: '/api/dsh-context-mode/stats?session=sess-route' }, res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.headers['cache-control'], 'no-store');
    const body = JSON.parse(res.body);
    assert.equal(body.ok, true);
    assert.equal(body.calls, 1);
    assert.equal(body.saved, 99900);
    assert.match(body.text.split('\n')[0], /^ctx_stats: 99\.9% kept out all-time, 99\.9% this session\.$/);
  } finally {
    h.cleanup();
  }
});

test('the route rejects a missing session and an unknown session', async () => {
  const h = harness();
  try {
    const route = h.route(undefined);
    const missing = fakeRes();
    await route.handler({ method: 'GET', url: '/api/dsh-context-mode/stats' }, missing);
    assert.equal(missing.statusCode, 400);
    const unknown = fakeRes();
    await route.handler({ method: 'GET', url: '/api/dsh-context-mode/stats?session=nobody' }, unknown);
    assert.equal(unknown.statusCode, 404);
    const projectsBefore = projectCount(h.dataDir);
    await route.handler({ method: 'GET', url: `/api/dsh-context-mode/stats?session=nobody&cwd=${encodeURIComponent(h.dir)}` }, fakeRes());
    assert.equal(projectCount(h.dataDir), projectsBefore, 'the route must not create a database');
  } finally {
    h.cleanup();
  }
});

test('the route is GET-only and honours the connection rejection', async () => {
  const h = harness();
  try {
    const post = fakeRes();
    await h.route(undefined).handler({ method: 'POST', url: '/api/dsh-context-mode/stats?session=x' }, post);
    assert.equal(post.statusCode, 405);
    const denied = fakeRes();
    await h.route({ requestRejection: () => 401 }).handler({ method: 'GET', url: '/api/dsh-context-mode/stats?session=x' }, denied);
    assert.equal(denied.statusCode, 401);
  } finally {
    h.cleanup();
  }
});

test('the route matches a session id with or without the session- prefix', async () => {
  const h = harness();
  try {
    await h.seed((store) => {
      appendEvent(store, {
        sessionId: 'session-uuid-only', worktree: h.project.worktree, agent: 'a', kind: 'index', tool: 'read',
        key: 'lib/a.js', ok: true, sandboxBytes: 4000, returnedBytes: 400, turn: 1,
      });
    });
    const route = h.route(undefined);

    const bare = fakeRes();
    await route.handler({ method: 'GET', url: '/api/dsh-context-mode/stats?session=uuid-only' }, bare);
    assert.equal(bare.statusCode, 200, 'a bare uuid resolves a prefixed journal row');
    const bareBody = JSON.parse(bare.body);
    assert.equal(bareBody.ok, true);
    assert.equal(bareBody.session, 'session-uuid-only');

    const prefixed = fakeRes();
    await route.handler({ method: 'GET', url: '/api/dsh-context-mode/stats?session=session-uuid-only' }, prefixed);
    assert.equal(prefixed.statusCode, 200);
    assert.equal(JSON.parse(prefixed.body).calls, 1);
  } finally {
    h.cleanup();
  }
});

test('the route returns the per-call rows behind the chip', async () => {
  const h = harness();
  try {
    await h.seed((store) => {
      for (const [tool, produced, returned] of [['fl_bash', 9000, 1000], ['fl_bash', 3000, 500], ['grep', 5000, 500]]) {
        appendEvent(store, {
          sessionId: 'sess-rows', worktree: h.project.worktree, agent: 'a', kind: 'index', tool,
          key: tool, ok: true, sandboxBytes: produced, returnedBytes: returned, turn: 1,
        });
      }
    });
    const res = fakeRes();
    await h.route(undefined).handler({ method: 'GET', url: '/api/dsh-context-mode/stats?session=sess-rows' }, res);
    assert.equal(res.statusCode, 200);
    const body = JSON.parse(res.body);
    assert.ok(Array.isArray(body.byTool), 'the response carries a row list');
    assert.equal(body.byTool.length, 2, 'one row per tool, not per call');
    assert.deepEqual(body.byTool.map((row) => row.tool).sort(), ['fl_bash', 'grep']);
    const flBash = body.byTool.find((row) => row.tool === 'fl_bash');
    assert.equal(flBash.bytes, 12000, 'repeated calls are summed');
    assert.equal(flBash.returned, 1500);
    for (const row of body.byTool) {
      assert.equal(typeof row.bytes, 'number');
      assert.equal(typeof row.returned, 'number');
      assert.equal(typeof row.share, 'number', 'each tool row carries its share of produced bytes');
    }
    assert.equal(flBash.share, 70.6, '12000 of 17000 produced bytes');
    // Net account and distribution ride along with the legacy fields.
    assert.equal(typeof body.effectiveSaved, 'number');
    assert.equal(typeof body.cappedProduced, 'number');
    assert.equal(typeof body.topShare, 'number');
    assert.equal(typeof body.topBytes, 'number');
    assert.equal(typeof body.medianPct, 'number');
    assert.equal(typeof body.reducedCalls, 'number');
    assert.equal(typeof body.over1MB, 'number');
    assert.ok(Array.isArray(body.perCall));
    assert.equal(body.perCall[0].tool, 'fl_bash', 'per-call rows are largest first');
    assert.equal(body.pct, 88.2, 'the legacy compression percentage is unchanged');
  } finally {
    h.cleanup();
  }
});
