import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveConfig } from '../lib/config.js';
import { buildIndexTool } from '../lib/tools/index-source.js';
import { buildSearchTool } from '../lib/tools/search.js';
import { withStore } from '../lib/db.js';
import { resolveProject } from '../lib/project.js';

function harness() {
  const dir = mkdtempSync(join(tmpdir(), 'ctx-mode-tool-'));
  const dataDir = mkdtempSync(join(tmpdir(), 'ctx-mode-data-'));
  const cfg = resolveConfig({ dataDir });
  const ctx = { workingDirectory: { get: () => dir } };
  const exec = { agent: { id: 'sess-1', session: {} } };
  return {
    dir,
    dataDir,
    cfg,
    ctx,
    exec,
    index: buildIndexTool({ ctx, cfg }),
    search: buildSearchTool({ ctx, cfg }),
    cleanup: () => {
      rmSync(dir, { recursive: true, force: true });
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

test('ctx_index(text) then ctx_search finds the hit', async () => {
  const h = harness();
  try {
    const indexed = await h.index.execute({ text: 'the compaction state block is bounded', source: 'notes.md' }, h.exec);
    assert.match(indexed.text, /^Indexed 1 source\(s\), 1 chunk\(s\) from notes\.md\.$/);
    const found = await h.search.execute({ queries: ['state block'] }, h.exec);
    assert.ok(found.text.includes('notes.md #0:'), found.text);
    assert.ok(found.text.includes('compaction'));

    // The search itself is journaled, so pointer use is measurable later.
    const project = resolveProject(h.dir, h.cfg.dataDir);
    let row = null;
    await withStore(project, (store) => {
      row = store.raw
        .prepare("SELECT tool, kind, returned_bytes FROM events WHERE tool = 'ctx_search' ORDER BY seq DESC LIMIT 1")
        .get();
    });
    assert.equal(row?.tool, 'ctx_search', 'the call is journaled');
    assert.equal(row?.kind, 'decision');
    assert.ok(Number(row?.returned_bytes) > 0, 'the reply size is recorded');
  } finally {
    h.cleanup();
  }
});

test('ctx_index(path) labels by relative path and a source card resolves it', async () => {
  const h = harness();
  try {
    mkdirSync(join(h.dir, 'docs'));
    writeFileSync(join(h.dir, 'docs', 'api.md'), '# API\n\nThe endpoint returns JSON.\n', 'utf8');
    const indexed = await h.index.execute({ path: 'docs/api.md' }, h.exec);
    assert.match(indexed.text, /from docs\/api\.md\./);
    const card = await h.search.execute({ queries: [], source: 'docs/api.md' }, h.exec);
    assert.ok(card.text.startsWith('Source s'), card.text);
    assert.ok(card.text.includes('Label:\ndocs/api.md'), card.text);
    const hits = await h.search.execute({ queries: ['endpoint JSON'] }, h.exec);
    assert.ok(hits.text.includes('docs/api.md #0:'), hits.text);
  } finally {
    h.cleanup();
  }
});

test('ctx_index(folder) walks files and skips dependency folders', async () => {
  const h = harness();
  try {
    mkdirSync(join(h.dir, 'src'));
    mkdirSync(join(h.dir, 'node_modules', 'dep'), { recursive: true });
    writeFileSync(join(h.dir, 'src', 'a.js'), 'export const alpha = 1;\n', 'utf8');
    writeFileSync(join(h.dir, 'src', 'b.js'), 'export const beta = 2;\n', 'utf8');
    writeFileSync(join(h.dir, 'node_modules', 'dep', 'index.js'), 'export const skippedDependency = 3;\n', 'utf8');
    const indexed = await h.index.execute({ folder: '.' }, h.exec);
    assert.match(indexed.text, /^Indexed 2 source\(s\), 2 chunk\(s\)/);
    const skipped = await h.search.execute({ queries: ['skippedDependency'] }, h.exec);
    assert.ok(skipped.text.startsWith('No hits'), skipped.text);
  } finally {
    h.cleanup();
  }
});

test('ctx_index rejects zero or multiple modes and missing paths', async () => {
  const h = harness();
  try {
    await assert.rejects(() => h.index.execute({}, h.exec), /exactly one of path/);
    await assert.rejects(() => h.index.execute({ text: 'a', path: 'b' }, h.exec), /exactly one of path/);
    await assert.rejects(() => h.index.execute({ path: 'nope.md' }, h.exec), /does not exist/);
  } finally {
    h.cleanup();
  }
});

test('ctx_search reports the scope and source count when nothing matches', async () => {
  const h = harness();
  try {
    await h.index.execute({ text: 'alpha beta gamma', source: 'a' }, h.exec);
    const reply = await h.search.execute({ queries: ['zzzznothing'] }, h.exec);
    assert.match(reply.text, /^No hits in scope "worktree" across 1 source\(s\)\./);
  } finally {
    h.cleanup();
  }
});