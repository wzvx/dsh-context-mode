import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isOwnFile } from '../lib/own-file.js';

function root() {
  const dir = mkdtempSync(join(tmpdir(), 'ctx-own-'));
  const dataDir = join(dir, 'dsh', 'context-mode');
  mkdirSync(dataDir, { recursive: true });
  return { dir, dataDir };
}

test('instruction basenames pass regardless of location', () => {
  const { dir, dataDir } = root();
  for (const name of ['SKILL.md', 'AGENTS.md', 'CLAUDE.md', 'dsh.md']) {
    const file = join(dir, 'somewhere', name);
    mkdirSync(join(dir, 'somewhere'), { recursive: true });
    writeFileSync(file, '# rules');
    assert.equal(isOwnFile(file, dataDir), true, name);
  }
});

test('any file in the skills tree passes', () => {
  const { dir, dataDir } = root();
  const file = join(dir, 'dsh', 'skills', 'my-skill', 'reference.md');
  mkdirSync(join(dir, 'dsh', 'skills', 'my-skill'), { recursive: true });
  writeFileSync(file, 'body');
  assert.equal(isOwnFile(file, dataDir), true);
});

test('ordinary data files do not pass', () => {
  const { dir, dataDir } = root();
  const file = join(dir, 'src', 'big.log');
  mkdirSync(join(dir, 'src'), { recursive: true });
  writeFileSync(file, 'x');
  assert.equal(isOwnFile(file, dataDir), false);
  assert.equal(isOwnFile(join(dir, 'src', 'notes.md'), dataDir), false);
});
