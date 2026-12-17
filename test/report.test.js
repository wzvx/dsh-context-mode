import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveConfig } from '../lib/config.js';
import { withStore } from '../lib/db.js';
import { appendEvent } from '../lib/journal.js';
import { resolveProject } from '../lib/project.js';
import { NO_DATA, buildStats, byToolForScope, byToolForSession, capsNote } from '../lib/report.js';
import { insertSource, markSourcesAccessed } from '../lib/store.js';
import { chunkText } from '../lib/chunk.js';
import { buildStatsTool } from '../lib/tools/stats.js';

function harness() {
  const dir = mkdtempSync(join(tmpdir(), 'ctx-mode-report-'));
  const dataDir = mkdtempSync(join(tmpdir(), 'ctx-mode-reportdata-'));
  const cfg = resolveConfig({ dataDir });
  const project = resolveProject(dir, dataDir);
  const ctx = { workingDirectory: { get: () => dir }, get: () => undefined };
  const exec = { agent: { id: 'sess-report', session: {} }, signal: new AbortController().signal, callId: 'r1' };
  return {
    dir,
    cfg,
    project,
    ctx,
    exec,
    seed: (fn) => withStore(project, fn),
    cleanup: () => {
      rmSync(dir, { recursive: true, force: true });
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

test('the report counts merged commands and the round trips they saved', async () => {
  const h = harness();
  try {
    await h.seed((store) => {
      const row = (extra) => appendEvent(store, {
        sessionId: 'sess-batch', worktree: h.project.worktree, agent: 'a', kind: 'cmd',
        tool: 'ctx_batch', ok: true, sandboxBytes: 2048, returnedBytes: 256, turn: 1, ...extra,
      });
      row({ batchSize: 3 });
      row({ batchSize: 2 });
      row({ batchSize: 1 }); // a one-command batch saves nothing, so it is not counted
      appendEvent(store, {
        sessionId: 'sess-batch', worktree: h.project.worktree, agent: 'a', kind: 'cmd',
        tool: 'fl_bash', ok: true, sandboxBytes: 4096, returnedBytes: 4096, turn: 1,
      });
    });
    let result = null;
    await h.seed((store) => {
      result = buildStats(store, 'sess-batch', h.cfg);
    });
    assert.equal(result.batching.calls, 2, 'only multi-command batches count');
    assert.equal(result.batching.commands, 5, 'their command counts are summed');
    assert.equal(result.batching.roundTripsSaved, 3, 'commands minus calls');
    assert.match(result.text, /Batching: 2 ctx_batch calls covered 5 commands \(≈3 round trips saved\)\./);
  } finally {
    h.cleanup();
  }
});

test('the report counts retrieval against replaced results', async () => {
  const h = harness();
  try {
    await h.seed((store) => {
      appendEvent(store, {
        sessionId: 'sess-ptr', worktree: h.project.worktree, agent: 'a', kind: 'index',
        tool: 'fl_bash', ok: true, sandboxBytes: 20_000, returnedBytes: 900, turn: 1,
      });
      for (let i = 0; i < 2; i += 1) {
        appendEvent(store, {
          sessionId: 'sess-ptr', worktree: h.project.worktree, agent: 'a', kind: 'decision',
          tool: 'ctx_search', key: 'q', ok: true, returnedBytes: 400, turn: 1,
        });
      }
    });
    let result = null;
    await h.seed((store) => {
      result = buildStats(store, 'sess-ptr', h.cfg);
    });
    assert.deepEqual(result.pointers, { searches: 2, replaced: 1, perPointer: 2, readBack: 0, rederived: 0 });
    assert.match(result.text, /Retrieval: 2 ctx_search calls for 1 replaced result \(2 per pointer\); 0 of 1 replaced source read back; 0 re-produced while an unread indexed copy existed\./);
    assert.match(result.text, /Retrieval health: high read-back \(2 searches per pointer\)/);
    // Search rows never pollute the byte tables.
    assert.ok(!result.text.includes('| ctx_search |'), 'search rows are excluded from the by-tool table');
  } finally {
    h.cleanup();
  }
});

test('retrieval health names read-back and re-produced unread content', async () => {
  const h = harness();
  try {
    await h.seed((store) => {
      const insert = (label, extra = {}) => insertSource(store, {
        sessionId: 'sess-health', worktree: h.project.worktree, agent: 'a', kind: 'content',
        label, chunks: chunkText(`body of ${label}`, 'text', 4096), units: [], origin: 'replace', ...extra,
      });
      for (const label of ['r1', 'r2', 'r3']) {
        appendEvent(store, {
          sessionId: 'sess-health', worktree: h.project.worktree, agent: 'a', kind: 'index',
          tool: 'fl_bash', key: label, ok: true, sandboxBytes: 20_000, returnedBytes: 900, turn: 1,
        });
      }
      // A ctx_index row is a stored source, not a replaced result.
      appendEvent(store, {
        sessionId: 'sess-health', worktree: h.project.worktree, agent: 'a', kind: 'index',
        tool: 'ctx_index', key: 'manual.md', ok: true, turn: 1,
      });
      const first = insert('r1');
      insert('r2');
      markSourcesAccessed(store, [first.sourceId]);
      insert('r3', { duplicateOf: first.sourceId });
    });
    let result = null;
    await h.seed((store) => { result = buildStats(store, 'sess-health', h.cfg); });
    assert.equal(result.pointers.replaced, 3, 'ctx_index rows are not replaced results');
    assert.equal(result.pointers.readBack, 1);
    assert.equal(result.pointers.rederived, 1);
    assert.match(result.text, /Retrieval: 0 ctx_search calls for 3 replaced results \(0 per pointer\); 1 of 3 replaced sources read back; 1 re-produced while an unread indexed copy existed\./);
    assert.match(result.text, /Retrieval health: bypassed \(1 of 3 replaced results re-produced while an unread copy was indexed\)/);
  } finally {
    h.cleanup();
  }
});

test('retrieval health stays OK when read-back and re-production are rare', async () => {
  const h = harness();
  try {
    await h.seed((store) => {
      for (let i = 0; i < 4; i += 1) {
        appendEvent(store, {
          sessionId: 'sess-ok', worktree: h.project.worktree, agent: 'a', kind: 'index',
          tool: 'fl_bash', key: `r${i}`, ok: true, sandboxBytes: 20_000, returnedBytes: 900, turn: 1,
        });
        insertSource(store, {
          sessionId: 'sess-ok', worktree: h.project.worktree, agent: 'a', kind: 'content',
          label: `r${i}`, chunks: chunkText(`ok body ${i}`, 'text', 4096), units: [], origin: 'replace',
        });
      }
      appendEvent(store, {
        sessionId: 'sess-ok', worktree: h.project.worktree, agent: 'a', kind: 'decision',
        tool: 'ctx_search', key: 'q', ok: true, returnedBytes: 400, turn: 1,
      });
    });
    let result = null;
    await h.seed((store) => { result = buildStats(store, 'sess-ok', h.cfg); });
    assert.equal(result.pointers.perPointer, 0.25);
    assert.match(result.text, /Retrieval health: OK — replacement is doing the saving; read-back stays low and re-production is rare\./);
  } finally {
    h.cleanup();
  }
});
test('the report omits the batching line when nothing was merged', async () => {
  const h = harness();
  try {
    await h.seed((store) => {
      appendEvent(store, {
        sessionId: 'sess-one', worktree: h.project.worktree, agent: 'a', kind: 'cmd',
        tool: 'fl_bash', ok: true, sandboxBytes: 100, returnedBytes: 100, turn: 1,
      });
    });
    let result = null;
    await h.seed((store) => {
      result = buildStats(store, 'sess-one', h.cfg);
    });
    assert.equal(result.batching.calls, 0);
    assert.doesNotMatch(result.text, /Batching:/);
    assert.match(result.text, /Prompt: batching guidance on\./, 'the report states which A/B arm is live');
    const offCfg = { ...h.cfg, batchingGuidance: false };
    let offText = '';
    await h.seed((store) => {
      offText = buildStats(store, 'sess-one', offCfg).text;
    });
    assert.match(offText, /Prompt: batching guidance off\./);
    assert.match(result.text, /tokens kept out this session/);
  } finally {
    h.cleanup();
  }
});

test('the shared report equals ctx_stats output', async () => {
  const h = harness();
  try {
    await h.seed((store) => {
      appendEvent(store, {
        sessionId: 'sess-report', worktree: h.project.worktree, agent: 'a', kind: 'index', tool: 'fl_bash',
        key: 'log', ok: true, sandboxBytes: 100000, returnedBytes: 1000, turn: 1,
      });
      appendEvent(store, {
        sessionId: 'sess-report', worktree: h.project.worktree, agent: 'a', kind: 'cmd', tool: 'bash',
        key: 'echo', ok: true, sandboxBytes: 5000, returnedBytes: 5000, turn: 1,
      });
    });
    const tool = buildStatsTool({ ctx: h.ctx, cfg: h.cfg });
    const out = await tool.execute({}, h.exec);
    const shared = await h.seed((store) => buildStats(store, 'sess-report', h.cfg));
    assert.equal(shared.text, out.text);
    assert.match(shared.text.split('\n')[0], /^ctx_stats: 94\.3% kept out all-time, 94\.3% this session\.$/);
    assert.equal(shared.session.calls, 2);
    assert.equal(shared.session.saved, 99000);
    assert.equal(shared.project.produced, 105000);

    assert.ok(shared.text.includes('| Scope | Calls | Produced | Returned | Saved | Reduction |'));
    assert.ok(shared.text.includes('| session | 2 | 102.5 KB | 5.9 KB | 96.7 KB | 94.3% |'), shared.text);
    assert.ok(shared.text.includes('| project | 2 | 102.5 KB | 5.9 KB | 96.7 KB | 94.3% |'));
    assert.ok(shared.text.includes('| fl_bash | 1 | 97.7 KB | 1000 B | 96.7 KB | 99% |'));
    assert.ok(shared.text.includes('| bash | 1 | 4.9 KB | 4.9 KB | 0 B | 0% |'));
    assert.ok(shared.text.includes('| total | 2 | 102.5 KB | 5.9 KB | 96.7 KB | 94.3% | 96.7 KB |'));
    assert.ok(shared.text.includes('Net saved this session: 96.7 KB — raw 102.5 KB → 5.9 KB visible'));
    assert.match(shared.text, /Distribution: top 95\.2% of produced in 1 call \(97\.7 KB\) · median reduction 99% over 1 reducing call\./);
    assert.equal(shared.session.effectiveSaved, 99000, 'net saved clips each call at the Host cap');
    assert.equal(shared.session.cappedProduced, 105000);
    assert.ok(shared.text.indexOf('| fl_bash |') < shared.text.indexOf('| bash |'));
    assert.ok(shared.text.indexOf('| bash |') < shared.text.indexOf('| total |'));
    assert.deepEqual(byToolForSession(shared.rows, 'sess-report').map((entry) => entry.tool), ['fl_bash', 'bash']);
  } finally {
    h.cleanup();
  }
});

test('an untouched project reports no data', async () => {
  const h = harness();
  try {
    const shared = await h.seed((store) => buildStats(store, 'sess-report', h.cfg));
    assert.equal(shared.text, NO_DATA);
    assert.equal(shared.session.pct, 0);
    assert.equal(shared.session.calls, 0);
    const scoped = await h.seed((store) => buildStats(store, 'sess-report', h.cfg, {
      scopeSessionIds: ['sess-report'],
    }));
    assert.equal(scoped.scope.calls, 0);
    assert.deepEqual(scoped.scopeByTool, []);
  } finally {
    h.cleanup();
  }
});

test('buildStats can aggregate a conversation scope without changing the report', async () => {
  const h = harness();
  try {
    await h.seed((store) => {
      const add = (sessionId, tool, produced, returned) => appendEvent(store, {
        sessionId, worktree: h.project.worktree, agent: 'a', kind: 'cmd', tool,
        key: tool, ok: true, sandboxBytes: produced, returnedBytes: returned, turn: 1,
      });
      add('sess-a', 'fl_bash', 1000, 100);
      add('sess-b', 'grep', 2000, 200);
      add('sess-other', 'read', 9000, 900);
    });
    const { plain, scoped } = await h.seed((store) => ({
      plain: buildStats(store, 'sess-b', h.cfg),
      scoped: buildStats(store, 'sess-b', h.cfg, { scopeSessionIds: ['sess-a', 'sess-b'] }),
    }));
    assert.equal(plain.scope, undefined, 'the default report stays session/project only');
    assert.equal(scoped.text, plain.text, 'ctx_stats text is unchanged by the extra scope');
    assert.equal(scoped.project.calls, 3);
    assert.equal(scoped.session.calls, 1);
    assert.equal(scoped.scope.calls, 2);
    assert.equal(scoped.scope.produced, 3000);
    assert.equal(scoped.scope.returned, 300);
    assert.equal(scoped.scope.saved, 2700);
    assert.equal(scoped.scope.pct, 90);
    assert.deepEqual(scoped.scopeByTool.map((entry) => entry.tool), ['grep', 'fl_bash']);
    assert.deepEqual(byToolForScope(scoped.rows, ['sess-a', 'sess-b']).map((entry) => entry.tool), ['grep', 'fl_bash']);
  } finally {
    h.cleanup();
  }
});

test('capsNote labels DSH and fl-bash plugin sources differently', () => {
  const dsh = capsNote({
    shells: [
      { tool: 'pwsh', perStreamBytes: 64000, source: 'settings' },
      { tool: 'bash', perStreamBytes: 64000, source: 'default' },
    ],
    terminalBytes: 262144, readBytes: 51200, webChars: 200000,
  });
  assert.equal(dsh, 'host caps: pwsh 64000 B/stream (DSH setting) / bash 64000 B/stream (DSH default); persistent terminal 256 KiB / read 50 KiB / web 200 K chars');
  const plugins = capsNote({
    shells: [
      { tool: 'fl_bash', perStreamBytes: 30000, source: 'plugin-default' },
      { tool: 'fl_bash', perStreamBytes: 50000, source: 'plugin-settings' },
    ],
    terminalBytes: 262144, readBytes: 51200, webChars: 200000,
  });
  assert.equal(plugins, 'host caps: fl_bash 30000 B/stream (fl-bash plugin default) / fl_bash 50000 B/stream (fl-bash plugin setting); persistent terminal 256 KiB / read 50 KiB / web 200 K chars');
});
