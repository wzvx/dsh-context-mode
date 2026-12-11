import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveConfig } from '../lib/config.js';
import { withStore } from '../lib/db.js';
import { resolveProject } from '../lib/project.js';
import { appendEvent } from '../lib/journal.js';
import { renderRecall, renderStateBlock } from '../lib/state.js';

const DUP = 'decision: retry the upload with exponential backoff and a jitter cap that we keep tuning in production runs';
const DISTINCT = 'decision: migration adds an index on sources accessed timestamp so the lookup stays under the p95 budget';

function harness(overrides = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'ctx-mmr-'));
  const dataDir = mkdtempSync(join(tmpdir(), 'ctx-mmr-data-'));
  const cfg = resolveConfig({ dataDir, ...overrides });
  const project = resolveProject(dir, dataDir);
  return {
    cfg,
    project,
    seed: (fn) => withStore(project, fn),
    cleanup: () => {
      rmSync(dir, { recursive: true, force: true });
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

function row(kind, body, seq = 0) {
  return { sessionId: 's1', worktree: '/w', agent: 'a', kind, body, turn: 1, at: 1000 + seq };
}

test('recall drops a near-duplicate line in favour of a distinct one', async () => {
  const h = harness({ recallBudget: 340 });
  try {
    h.seed((store) => {
      appendEvent(store, row('decision', DUP, 1));
      appendEvent(store, row('decision', DUP, 2));
      appendEvent(store, row('decision', DISTINCT, 3));
    });
    const out = await h.seed((store) => renderRecall(store, h.cfg, 's1', '/w', 'backoff migration index'));
    assert.ok(out.text !== '', 'the block is not empty');
    const duplicates = out.text.split('exponential backoff').length - 1;
    assert.ok(duplicates <= 1, `the repeated decision is kept at most once, saw ${duplicates}`);
  } finally {
    h.cleanup();
  }
});

test('a bounded state block prefers new decisions over copies of one', async () => {
  const h = harness({ stateBudget: 1024 });
  try {
    h.seed((store) => {
      appendEvent(store, row('prompt', 'keep going on the upload work', 1));
      appendEvent(store, row('decision', DISTINCT, 2));
      for (let i = 0; i < 12; i += 1) appendEvent(store, row('decision', DUP, 3 + i));
    });
    const block = await h.seed((store) => renderStateBlock(store, h.cfg, 's1'));
    assert.match(block, /migration adds an index/);
    const duplicates = block.split('exponential backoff').length - 1;
    assert.ok(duplicates < 12, `duplicate decision lines are capped, saw ${duplicates}`);
  } finally {
    h.cleanup();
  }
});
