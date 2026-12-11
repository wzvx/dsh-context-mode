import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { openStore } from '../lib/db.js';
import { appendEvent } from '../lib/journal.js';
import { resolveProject } from '../lib/project.js';

function harness() {
  const dir = mkdtempSync(join(tmpdir(), 'ctx-heal-'));
  const dataDir = mkdtempSync(join(tmpdir(), 'ctx-heal-data-'));
  return {
    project: resolveProject(dir, dataDir),
    cleanup: () => {
      rmSync(dir, { recursive: true, force: true });
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

test('a corrupt database is quarantined and rebuilt instead of failing the plugin', async () => {
  const h = harness();
  try {
    // A file that is not a SQLite database: every statement fails with NOTADB.
    mkdirSync(dirname(h.project.dbPath), { recursive: true });
    writeFileSync(h.project.dbPath, 'this is not a database\n'.repeat(64));
    const store = await openStore(h.project);
    try {
      assert.equal(store.healed?.reason, 'corrupt');
      assert.equal(store.getMeta('healed-at') !== undefined, true);
      const seq = appendEvent(store, { sessionId: 's1', worktree: '/w', agent: 'a', kind: 'prompt', body: 'hello', turn: 1 });
      assert.ok(seq > 0, 'the rebuilt database accepts rows');
    } finally {
      store.close();
    }
    const files = readdirSync(h.project.projectDir);
    assert.ok(files.some((name) => name.startsWith('context.db.corrupt-')), 'the old file is kept for post-mortem');
    assert.ok(files.includes('context.db'), 'a fresh database exists');
  } finally {
    h.cleanup();
  }
});

test('a healthy database opens without a heal marker', async () => {
  const h = harness();
  try {
    const store = await openStore(h.project);
    try {
      assert.equal(store.healed, undefined);
      assert.equal(store.getMeta('healed-at'), undefined);
    } finally {
      store.close();
    }
  } finally {
    h.cleanup();
  }
});
