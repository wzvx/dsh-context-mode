import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveConfig } from '../lib/config.js';
import { withStore } from '../lib/db.js';
import { resolveProject } from '../lib/project.js';
import { appendEvent } from '../lib/journal.js';
import { insertSource, markSourcesAccessed } from '../lib/store.js';
import { chunkText } from '../lib/chunk.js';
import { renderStateBlock } from '../lib/state.js';
import { buildResumeTool } from '../lib/tools/resume.js';
import { buildStatsTool } from '../lib/tools/stats.js';
import { buildPurgeTool } from '../lib/tools/purge.js';
import { byteLen } from '../lib/util.js';

function harness(budget = 2048) {
  const dir = mkdtempSync(join(tmpdir(), 'ctx-mode-state-'));
  const dataDir = mkdtempSync(join(tmpdir(), 'ctx-mode-statedata-'));
  const cfg = resolveConfig({ dataDir, stateBudget: budget, recallBudget: budget });
  const project = resolveProject(dir, dataDir);
  const ctx = { workingDirectory: { get: () => dir }, get: () => undefined };
  const exec = { agent: { id: 'sess-state', session: {} }, signal: new AbortController().signal, callId: 'c1' };
  return {
    dir,
    cfg,
    project,
    ctx,
    exec,
    seed: async (fn) => withStore(project, fn),
    resume: buildResumeTool({ ctx, cfg }),
    stats: buildStatsTool({ ctx, cfg }),
    purge: buildPurgeTool({ ctx, cfg }),
    cleanup: () => {
      rmSync(dir, { recursive: true, force: true });
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

function rows(store, sessionId) {
  return store.raw
    .prepare(`SELECT seq, session_id, kind, tool, key, path, ok, turn, body FROM events WHERE session_id = ? ORDER BY seq ASC`)
    .all(sessionId);
}

test('state block is bounded, deterministic and carries the pinned request', async () => {
  const h = harness();
  try {
    await h.seed((store) => {
      appendEvent(store, { sessionId: 'sess-state', worktree: h.project.worktree, agent: 'a', kind: 'prompt', body: 'fix the flaky login test', turn: 1 });
      appendEvent(store, { sessionId: 'sess-state', worktree: h.project.worktree, agent: 'a', kind: 'toolerr', tool: 'bash', key: 'npm test', ok: false, turn: 2 });
      appendEvent(store, { sessionId: 'sess-state', worktree: h.project.worktree, agent: 'a', kind: 'edit', path: 'src/auth.ts', ok: true, turn: 3 });
      appendEvent(store, { sessionId: 'sess-state', worktree: h.project.worktree, agent: 'a', kind: 'index', key: 'docs/api.md', turn: 3 });
    });
    const first = await h.seed((store) => renderStateBlock(store, h.cfg, 'sess-state', { extras: true }));
    const second = await h.seed((store) => renderStateBlock(store, h.cfg, 'sess-state', { extras: true }));
    assert.equal(first, second);
    assert.ok(first.startsWith('<context_mode_state session="sess-state"'));
    assert.ok(first.endsWith('</context_mode_state>'));
    assert.ok(first.includes('now: fix the flaky login test'));
    assert.ok(first.includes('error #'));
    assert.ok(first.includes('edited src/auth.ts'));
    assert.ok(first.includes('indexed docs/api.md'));
    assert.ok(byteLen(first) <= h.cfg.stateBudget, `${byteLen(first)} <= ${h.cfg.stateBudget}`);
  } finally {
    h.cleanup();
  }
});

test('a long row becomes a ctx_resume pointer, never a cut line', async () => {
  const h = harness(2048);
  try {
    const long = `start ${'z'.repeat(1200)}`;
    await h.seed((store) => {
      appendEvent(store, { sessionId: 'sess-state', worktree: h.project.worktree, agent: 'a', kind: 'prompt', body: long, turn: 1 });
    });
    const block = await h.seed((store) => renderStateBlock(store, h.cfg, 'sess-state'));
    assert.ok(block.includes('ctx_resume(seq:'), block);
    assert.ok(!block.includes('z'.repeat(700)), 'the long row is not shown whole');
  } finally {
    h.cleanup();
  }
});

test('open errors outrank an older request at the same turn', async () => {
  const h = harness(4096);
  try {
    await h.seed((store) => {
      appendEvent(store, { sessionId: 'sess-state', worktree: h.project.worktree, agent: 'a', kind: 'prompt', body: 'old ask', turn: 1 });
      appendEvent(store, { sessionId: 'sess-state', worktree: h.project.worktree, agent: 'a', kind: 'prompt', body: 'new ask', turn: 4 });
      appendEvent(store, { sessionId: 'sess-state', worktree: h.project.worktree, agent: 'a', kind: 'toolerr', tool: 'bash', key: 'build', ok: false, turn: 5 });
    });
    const block = await h.seed((store) => renderStateBlock(store, h.cfg, 'sess-state'));
    assert.ok(block.includes('now: new ask'));
    assert.ok(block.indexOf('error #') < block.indexOf('asked #'), block);
  } finally {
    h.cleanup();
  }
});

test('ctx_resume returns the block, the no-rows line and one whole row', async () => {
  const h = harness();
  try {
    const empty = await h.resume.execute({}, h.exec);
    assert.equal(empty.text, 'ctx_resume: no journal rows for this session yet.');
    let seq = 0;
    await h.seed((store) => {
      seq = appendEvent(store, { sessionId: 'sess-state', worktree: h.project.worktree, agent: 'a', kind: 'prompt', body: 'hello world', turn: 1 });
    });
    const block = await h.resume.execute({}, h.exec);
    assert.ok(block.text.includes('<context_mode_state'));
    const row = await h.resume.execute({ seq }, h.exec);
    assert.equal(row.text, 'hello world');
    await assert.rejects(() => h.resume.execute({ seq: 9999 }, h.exec), /no row at seq 9999/);
  } finally {
    h.cleanup();
  }
});

test('ctx_stats reports produced versus returned bytes', async () => {
  const h = harness();
  try {
    await h.seed((store) => {
      appendEvent(store, {
        sessionId: 'sess-state', worktree: h.project.worktree, agent: 'a', kind: 'cmd', tool: 'ctx_execute',
        sandboxBytes: 100000, returnedBytes: 1000,
      });
      appendEvent(store, {
        sessionId: 'sess-state', worktree: h.project.worktree, agent: 'a', kind: 'cmd', tool: 'bash',
        sandboxBytes: 5000, returnedBytes: 5000,
      });
    });
    const out = await h.stats.execute({}, h.exec);
    assert.match(out.text.split('\n')[0], /^ctx_stats: 94\.3% kept out all-time, 94\.3% this session\.$/);
    assert.ok(out.text.includes('| session |'));
    assert.ok(out.text.includes('| ctx_execute |'));
    assert.ok(out.text.includes('| total |'));
  } finally {
    h.cleanup();
  }
});

test('ctx_stats uses the live DSH shell setting for its net-saved estimate', async () => {
  const h = harness();
  try {
    await h.seed((store) => {
      appendEvent(store, {
        sessionId: 'sess-state', worktree: h.project.worktree, agent: 'a', kind: 'cmd', tool: 'pwsh',
        sandboxBytes: 500000, returnedBytes: 1000,
      });
    });
    h.ctx.get = (name) => (name === 'settings'
      ? { describe: () => [{ ns: 'pwsh-sandbox', value: { maxOutputBytes: 1000 } }] }
      : undefined);
    const out = await h.stats.execute({}, h.exec);
    assert.ok(out.text.includes('host caps: pwsh 1000 B/stream (DSH setting)'), out.text);
    assert.ok(out.text.includes('Net saved this session: 65.0 KB — raw 66.0 KB → 1000 B visible'), out.text);
  } finally {
    h.cleanup();
  }
});

test('ctx_stats prints retrieval counts and a health verdict', async () => {
  const h = harness();
  try {
    await h.seed((store) => {
      appendEvent(store, {
        sessionId: 'sess-state', worktree: h.project.worktree, agent: 'a', kind: 'index', tool: 'fl_bash',
        key: 'log', ok: true, sandboxBytes: 100000, returnedBytes: 1000, turn: 1,
      });
      const inserted = insertSource(store, {
        sessionId: 'sess-state', worktree: h.project.worktree, agent: 'a', kind: 'content',
        label: 'log', chunks: chunkText('one line\n', 'text', 4096), units: [], origin: 'replace',
      });
      markSourcesAccessed(store, [inserted.sourceId]);
      appendEvent(store, {
        sessionId: 'sess-state', worktree: h.project.worktree, agent: 'a', kind: 'decision', tool: 'ctx_search',
        key: 'log', ok: true, returnedBytes: 400, turn: 1,
      });
    });
    const out = await h.stats.execute({}, h.exec);
    assert.match(out.text, /Retrieval: 1 ctx_search call for 1 replaced result \(1 per pointer\); 1 of 1 replaced source read back; 0 re-produced while an unread indexed copy existed\./);
    assert.match(out.text, /Retrieval health: high read-back \(1 search per pointer\)/);
  } finally {
    h.cleanup();
  }
});
test('state block carries one savings footer that matches ctx_stats', async () => {
  const h = harness();
  try {
    await h.seed((store) => {
      appendEvent(store, {
        sessionId: 'sess-state', worktree: h.project.worktree, agent: 'a', kind: 'index', tool: 'fl_bash',
        key: 'log', ok: true, sandboxBytes: 100000, returnedBytes: 1000, turn: 1,
      });
      appendEvent(store, {
        sessionId: 'sess-state', worktree: h.project.worktree, agent: 'a', kind: 'cmd', tool: 'bash',
        key: 'echo', ok: true, sandboxBytes: 5000, returnedBytes: 5000, turn: 1,
      });
      appendEvent(store, { sessionId: 'sess-state', worktree: h.project.worktree, agent: 'a', kind: 'prompt', body: 'go', turn: 1 });
    });
    const block = await h.seed((store) => renderStateBlock(store, h.cfg, 'sess-state'));
    assert.ok(block.includes('saved: net 96.7 KB kept out (raw 102.5 KB → 5.9 KB visible, 2 calls · 94.3% compression)'), block);
    assert.equal(block.split('\n').filter((line) => line.startsWith('saved:')).length, 1);
    const stats = await h.stats.execute({}, h.exec);
    assert.ok(stats.text.includes('94.3% this session'), stats.text.split('\n')[0]);
  } finally {
    h.cleanup();
  }
});

test('the savings footer stays out when nothing was reduced', async () => {
  const h = harness();
  try {
    await h.seed((store) => {
      appendEvent(store, { sessionId: 'sess-state', worktree: h.project.worktree, agent: 'a', kind: 'prompt', body: 'only a prompt', turn: 1 });
    });
    const block = await h.seed((store) => renderStateBlock(store, h.cfg, 'sess-state'));
    assert.ok(!block.includes('saved:'), block);
  } finally {
    h.cleanup();
  }
});

test('a tiny stateBudget still bounds the block with the savings footer', async () => {
  const h = harness(256);
  try {
    await h.seed((store) => {
      appendEvent(store, {
        sessionId: 'sess-state', worktree: h.project.worktree, agent: 'a', kind: 'index', tool: 'fl_bash',
        key: 'log', ok: true, sandboxBytes: 100000, returnedBytes: 1000, turn: 1,
      });
      appendEvent(store, { sessionId: 'sess-state', worktree: h.project.worktree, agent: 'a', kind: 'prompt', body: `fix ${'z'.repeat(900)}`, turn: 1 });
    });
    const block = await h.seed((store) => renderStateBlock(store, h.cfg, 'sess-state'));
    assert.ok(byteLen(block) <= 256, `${byteLen(block)}`);
    assert.ok(block.includes('saved:'), block);
    assert.ok(block.includes(', 1 call ·'), block);
  } finally {
    h.cleanup();
  }
});

test('ctx_purge deletes exactly one scope', async () => {
  const h = harness();
  try {
    let sourceId = 0;
    await h.seed((store) => {
      const inserted = insertSource(store, {
        sessionId: 'sess-state', worktree: h.project.worktree, agent: 'a', kind: 'content', label: 'doc',
        chunks: chunkText('alpha beta', 'text'), units: [],
      });
      sourceId = inserted.sourceId;
      appendEvent(store, { sessionId: 'sess-state', worktree: h.project.worktree, agent: 'a', kind: 'prompt', body: 'hi', turn: 1 });
    });
    assert.throws(() => h.purge.execute({}, h.exec), /pick one scope/);
    const bySource = await h.purge.execute({ source: 'doc' }, h.exec);
    assert.match(bySource.text, /^ctx_purge: deleted 1 rows \(scope: source\)/);
    const projectPurge = await h.purge.execute({ project: true }, h.exec);
    assert.match(projectPurge.text, /scope: project/);
    const left = await h.seed((store) => rows(store, 'sess-state'));
    assert.equal(left.length, 0);
    void sourceId;
  } finally {
    h.cleanup();
  }
});
