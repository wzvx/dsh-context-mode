import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { openStore, withStore } from '../lib/db.js';
import { appendEvent, drainSpool } from '../lib/journal.js';
import { resolveProject } from '../lib/project.js';

function harness() {
  const dir = mkdtempSync(join(tmpdir(), 'ctx-spool-'));
  const dataDir = mkdtempSync(join(tmpdir(), 'ctx-spool-data-'));
  return {
    project: resolveProject(dir, dataDir),
    cleanup: () => {
      rmSync(dir, { recursive: true, force: true });
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

function spoolFile(project) {
  return join(dirname(project.dbPath), 'pending', 'events.jsonl');
}

test('a failed write lands in the spool instead of being lost', async () => {
  const h = harness();
  try {
    const broken = {
      path: h.project.dbPath,
      raw: { prepare() { throw Object.assign(new Error('database is locked'), { errcode: 5 }); } },
    };
    const seq = appendEvent(broken, { sessionId: 's1', worktree: '/w', agent: 'a', kind: 'decision', body: 'keep the index', turn: 2 });
    assert.equal(seq, 0);
    assert.equal(existsSync(spoolFile(h.project)), true);
    const lines = readFileSync(spoolFile(h.project), 'utf8').trim().split('\n');
    assert.equal(lines.length, 1);
    assert.equal(JSON.parse(lines[0]).body, 'keep the index');
  } finally {
    h.cleanup();
  }
});

test('opening the store replays the spool', async () => {
  const h = harness();
  try {
    const file = spoolFile(h.project);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ sessionId: 's1', worktree: '/w', agent: 'a', kind: 'prompt', body: 'replayed', turn: 1, at: 1000 }) + '\n');
    const counts = await withStore(h.project, (store) => ({
      drained: drainSpool(store),
      rows: store.raw.prepare("SELECT COUNT(*) AS n FROM events WHERE body = 'replayed'").get().n,
    }));
    assert.equal(counts.rows, 1);
    assert.equal(existsSync(file), false, 'the spool file is consumed');
  } finally {
    h.cleanup();
  }
});

test('a claim left behind by a killed process is recovered after 30 s', async () => {
  const h = harness();
  try {
    const file = spoolFile(h.project);
    mkdirSync(dirname(file), { recursive: true });
    const claim = file + '.claim-999-1';
    writeFileSync(claim, JSON.stringify({ sessionId: 's1', worktree: '/w', agent: 'a', kind: 'decision', body: 'recovered', turn: 3, at: 1000 }) + '\n');
    const old = new Date(Date.now() - 120000);
    utimesSync(claim, old, old);
    const store = await openStore(h.project);
    try {
      const row = store.raw.prepare("SELECT COUNT(*) AS n FROM events WHERE body = 'recovered'").get();
      assert.equal(row.n, 1);
    } finally {
      store.close();
    }
  } finally {
    h.cleanup();
  }
});
