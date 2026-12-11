import test from 'node:test';
import assert from 'node:assert/strict';
import { INSTRUCTIONS } from '../lib/prompt.js';

test('the prompt tells the agent when to batch and when to keep calls separate', () => {
  assert.match(INSTRUCTIONS, /ctx_batch/, 'the batching tool is named');
  assert.match(INSTRUCTIONS, /already know every command/i, 'the merge condition is stated');
  assert.match(INSTRUCTIONS, /decides the next command, keep the calls separate/i, 'the dependency escape hatch is stated');
});

test('the prompt keeps its existing entry points and stays small', () => {
  for (const tool of ['ctx_execute', 'ctx_search', 'ctx_index', 'ctx_resume']) {
    assert.ok(INSTRUCTIONS.includes(tool), tool + ' is still referenced');
  }
  // A static section costs tokens on every step; 1600 B is the ceiling this
  // guidance has to fit in, so a later edit cannot quietly double it.
  const bytes = Buffer.byteLength(INSTRUCTIONS, 'utf8');
  assert.ok(bytes > 600, 'the section did not collapse: ' + bytes + ' B');
  assert.ok(bytes < 1600, 'the section grew past its budget: ' + bytes + ' B');
  assert.doesNotMatch(INSTRUCTIONS, /undefined|NaN/, 'no interpolated runtime value leaked in');
});
