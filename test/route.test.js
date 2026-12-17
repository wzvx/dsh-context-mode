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

function fakeSessionData({ id, header = {}, inheritedEventCount = 0, events = [] } = {}) {
  const data = {
    header: { id, ...header },
    inheritedEventCount,
    async readEvents(from, to) {
      return events.slice(from, to);
    },
  };
  const opened = [];
  return {
    data,
    opened,
    service: {
      async open(requested, options) {
        opened.push({ id: requested, options });
        const bare = String(id).replace(/^session-/, '');
        if (requested !== id && requested !== bare) throw new Error('unknown session');
        return data;
      },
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
    route(connection, sessionData, services = {}) {
      const ctx = {
        get: (name) => (name === 'connection' ? connection : name === 'sessionData' ? sessionData : services[name]),
      };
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
    assert.equal(body.caps.tools.pwsh, 193536);
    assert.equal(body.caps.tools.fl_bash, 125536, 'the fl-bash default is present even without a descriptor');
    assert.deepEqual(body.caps.shells, [
      { tool: 'pwsh', perStreamBytes: 64000, source: 'default' },
      { tool: 'bash', perStreamBytes: 64000, source: 'default' },
    ]);
    assert.match(body.text.split('\n')[0], /^ctx_stats: 99\.9% kept out all-time, 99\.9% this session\.$/);
  } finally {
    h.cleanup();
  }
});

test('the stats route reports live shell caps and applies them to the net-saved estimate', async () => {
  const h = harness();
  try {
    await h.seed((store) => {
      appendEvent(store, {
        sessionId: 'sess-caps', worktree: h.project.worktree, agent: 'a', kind: 'index', tool: 'pwsh',
        key: 'build', ok: true, sandboxBytes: 500000, returnedBytes: 1000, turn: 1,
      });
    });
    const settings = { describe: () => [{ ns: 'pwsh-sandbox', value: { maxOutputBytes: 1000 } }] };
    const res = fakeRes();
    await h.route(undefined, undefined, { settings }).handler(
      { method: 'GET', url: '/api/dsh-context-mode/stats?session=sess-caps' },
      res,
    );
    assert.equal(res.statusCode, 200);
    const body = JSON.parse(res.body);
    assert.equal(body.ok, true);
    assert.deepEqual(body.caps.tools, { pwsh: 67536, powershell: 67536, bash: 193536, fl_bash: 125536 });
    assert.deepEqual(body.caps.shells, [{ tool: 'pwsh', perStreamBytes: 1000, source: 'settings' }]);
    assert.equal(body.caps.terminalBytes, 262144);
    assert.equal(body.effectiveSaved, 66536, 'min(500000, 2 * 1000 + formatting headroom) - 1000 returned');
    assert.equal(body.cappedProduced, 67536);
    assert.match(body.text, /host caps: pwsh 1000 B\/stream \(DSH setting\)/);
  } finally {
    h.cleanup();
  }
});

test('the stats route reports the fl-bash plugin cap independently of the DSH terminal setting', async () => {
  const h = harness();
  try {
    await h.seed((store) => {
      appendEvent(store, {
        sessionId: 'sess-fl', worktree: h.project.worktree, agent: 'a', kind: 'index', tool: 'fl_bash',
        key: 'big-log', ok: true, sandboxBytes: 600000, returnedBytes: 1000, turn: 1,
      });
    });
    const settings = {
      describe: () => [
        { ns: 'pwsh-sandbox', value: { maxOutputBytes: 64000 } },
        { ns: 'fl-bash', value: { maxOutputBytes: 300000 } },
      ],
    };
    const res = fakeRes();
    await h.route(undefined, undefined, { settings }).handler(
      { method: 'GET', url: '/api/dsh-context-mode/stats?session=sess-fl' },
      res,
    );
    assert.equal(res.statusCode, 200);
    const body = JSON.parse(res.body);
    assert.equal(body.ok, true);
    assert.equal(body.caps.tools.pwsh, 193536);
    assert.equal(body.caps.tools.fl_bash, 665536, 'two 300,000-byte streams plus formatting headroom');
    assert.deepEqual(body.caps.shells, [
      { tool: 'pwsh', perStreamBytes: 64000, source: 'settings' },
      { tool: 'fl_bash', perStreamBytes: 300000, source: 'plugin-settings' },
    ]);
    assert.equal(body.effectiveSaved, 599000, 'fl_bash is not clipped at the old 256 KiB terminal cap');
    assert.equal(body.cappedProduced, 600000);
    assert.match(body.text, /host caps: pwsh 64000 B\/stream \(DSH setting\) \/ fl_bash 300000 B\/stream \(fl-bash plugin setting\)/);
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

test('the route aggregates a continued conversation via inherited call ids', async () => {
  const h = harness();
  try {
    await h.seed((store) => {
      const add = (sessionId, tool, produced, returned, callId) => appendEvent(store, {
        sessionId, worktree: h.project.worktree, agent: 'a', kind: 'cmd', tool,
        key: tool, ok: true, sandboxBytes: produced, returnedBytes: returned, turn: 1, callId,
      });
      add('session-old', 'fl_bash', 1000, 100, 'call_old_1');
      add('session-old', 'grep', 500, 50, 'call_old_2');
      add('session-new', 'read', 2000, 200, 'call_new_1');
      add('session-unrelated', 'web_fetch', 7000, 700, 'call_unrelated');
    });
    const session = fakeSessionData({
      id: 'session-new',
      header: { cwd: h.dir, isSeeded: true },
      inheritedEventCount: 3,
      events: [
        { type: 'tool/call', data: { callId: 'call_old_1' } },
        { type: 'tool/call', data: { callId: 'call_old_2' } },
        { type: 'session/end-seed', data: { inherited: true } },
      ],
    });
    const route = h.route(undefined, session.service);
    const res = fakeRes();
    await route.handler({ method: 'GET', url: '/api/dsh-context-mode/stats?session=session-new' }, res);
    assert.equal(res.statusCode, 200);
    const body = JSON.parse(res.body);
    assert.equal(body.scope, 'conversation');
    assert.equal(body.session, 'session-new');
    assert.equal(body.sessionCount, 2);
    assert.equal(body.oldSessions, 1);
    assert.equal(body.calls, 3, 'old + current calls, not the unrelated project session');
    assert.equal(body.produced, 3500);
    assert.equal(body.returned, 350);
    assert.equal(body.saved, 3150);
    assert.equal(body.pct, 90);
    assert.equal(body.current.calls, 1, 'the current-session line stays separate');
    assert.equal(body.current.produced, 2000);
    assert.equal(body.current.returned, 200);
    assert.equal(body.current.pct, 90);
    assert.deepEqual(body.byTool.map((row) => row.tool), ['read', 'fl_bash', 'grep']);
    assert.equal(body.byTool[0].bytes, 2000);
    assert.equal(body.byTool[0].share, 57.1);
    assert.equal(body.byTool[1].share, 28.6);
    assert.equal(body.byTool[2].share, 14.3);
    assert.equal(body.perCall.length, 3);
    assert.equal(body.perCall[0].tool, 'read', 'per-call rows are scoped to the conversation');
    assert.equal(session.opened.length, 1);

    // A second poll reuses the resolved lineage instead of opening the session again.
    const again = fakeRes();
    await route.handler({ method: 'GET', url: '/api/dsh-context-mode/stats?session=session-new' }, again);
    assert.equal(again.statusCode, 200);
    assert.equal(session.opened.length, 1, 'the lineage cache avoids reopening on the next poll');
  } finally {
    h.cleanup();
  }
});

test('the route returns parent stats before the new session has any rows', async () => {
  const h = harness();
  try {
    await h.seed((store) => {
      appendEvent(store, {
        sessionId: 'session-before-compact', worktree: h.project.worktree, agent: 'a', kind: 'cmd',
        tool: 'fl_bash', key: 'fl_bash', ok: true, sandboxBytes: 4000, returnedBytes: 400, turn: 1,
        callId: 'call_before',
      });
    });
    const session = fakeSessionData({
      id: 'session-after-compact',
      header: { cwd: h.dir, isSeeded: true },
      inheritedEventCount: 1,
      events: [{ type: 'tool/call', data: { callId: 'call_before' } }],
    });
    const res = fakeRes();
    await h.route(undefined, session.service).handler({
      method: 'GET', url: '/api/dsh-context-mode/stats?session=session-after-compact',
    }, res);
    assert.equal(res.statusCode, 200, 'the header cwd resolves the existing project database');
    const body = JSON.parse(res.body);
    assert.equal(body.session, 'session-after-compact');
    assert.equal(body.calls, 1);
    assert.equal(body.produced, 4000);
    assert.equal(body.current.calls, 0, 'the new session itself has no calls yet');
    assert.equal(body.current.pct, 0);
    assert.equal(body.sessionCount, 1);
    assert.equal(body.oldSessions, 1);
    assert.deepEqual(body.byTool.map((row) => row.tool), ['fl_bash']);
  } finally {
    h.cleanup();
  }
});

test('the route folds a multi-generation continuation into one conversation', async () => {
  const h = harness();
  try {
    await h.seed((store) => {
      const add = (sessionId, tool, produced, returned, callId) => appendEvent(store, {
        sessionId, worktree: h.project.worktree, agent: 'a', kind: 'cmd', tool,
        key: tool, ok: true, sandboxBytes: produced, returnedBytes: returned, turn: 1, callId,
      });
      add('session-gp', 'fl_bash', 1000, 100, 'call_gp');
      add('session-parent', 'grep', 2000, 200, 'call_parent');
      add('session-child', 'read', 3000, 300, 'call_child');
    });
    const session = fakeSessionData({
      id: 'session-child',
      header: { cwd: h.dir, isSeeded: true },
      inheritedEventCount: 2,
      events: [
        { type: 'tool/call', data: { callId: 'call_gp' } },
        { type: 'tool/result', data: { message: { toolCallId: 'call_parent' } } },
      ],
    });
    const res = fakeRes();
    await h.route(undefined, session.service).handler({
      method: 'GET', url: '/api/dsh-context-mode/stats?session=session-child',
    }, res);
    assert.equal(res.statusCode, 200);
    const body = JSON.parse(res.body);
    assert.equal(body.calls, 3);
    assert.equal(body.produced, 6000);
    assert.equal(body.sessionCount, 3);
    assert.equal(body.oldSessions, 2);
    assert.equal(body.current.calls, 1);
  } finally {
    h.cleanup();
  }
});

test('the route keeps a non-seeded session scoped to itself, not the project', async () => {
  const h = harness();
  try {
    await h.seed((store) => {
      const add = (sessionId, produced, returned) => appendEvent(store, {
        sessionId, worktree: h.project.worktree, agent: 'a', kind: 'cmd', tool: 'fl_bash',
        key: 'fl_bash', ok: true, sandboxBytes: produced, returnedBytes: returned, turn: 1,
      });
      add('session-solo', 1000, 100);
      add('session-other', 9000, 900);
    });
    const session = fakeSessionData({
      id: 'session-solo',
      header: { cwd: h.dir, isSeeded: false },
      inheritedEventCount: 0,
    });
    const res = fakeRes();
    await h.route(undefined, session.service).handler({
      method: 'GET', url: '/api/dsh-context-mode/stats?session=session-solo',
    }, res);
    assert.equal(res.statusCode, 200);
    const body = JSON.parse(res.body);
    assert.equal(body.calls, 1);
    assert.equal(body.produced, 1000);
    assert.equal(body.sessionCount, 1);
    assert.equal(body.oldSessions, 0);
    assert.equal(body.current.calls, 1);
    assert.deepEqual(body.byTool.map((row) => row.tool), ['fl_bash']);
  } finally {
    h.cleanup();
  }
});
