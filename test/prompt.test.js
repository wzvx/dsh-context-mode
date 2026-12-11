import test from 'node:test';
import assert from 'node:assert/strict';
import { INSTRUCTIONS, instructions } from '../lib/prompt.js';

test('the prompt tells the agent when to batch and when to keep calls separate', () => {
  assert.match(INSTRUCTIONS, /write one ctx_execute script instead of many shell calls/i, 'the merge advice names the tool agents actually reach for');
  assert.match(INSTRUCTIONS, /ctx_batch takes the commands plus the queries/i, 'ctx_batch keeps its real use case: raw output plus retrieval');
  assert.match(INSTRUCTIONS, /decides the next command, keep the calls separate/i, 'the dependency escape hatch is stated');
});

test('batchingGuidance: false removes only the ctx_batch paragraph', () => {
  const off = instructions({ batchingGuidance: false });
  assert.ok(!off.includes('ctx_batch'), 'the merge guidance is gone');
  assert.ok(!off.includes('keep the calls separate'), 'the escape hatch went with it');
  assert.ok(!off.includes('write one ctx_execute script'), 'the script advice went with it');
  // Everything else must be byte-identical, or an A/B run measures two changes.
  const removed = INSTRUCTIONS.length - off.length;
  assert.ok(removed > 250 && removed < 600, 'only that one paragraph was removed: ' + removed + ' B');
  for (const kept of ['ctx_execute', 'ctx_search', 'ctx_index', 'ctx_resume', 'read limit is denied']) {
    assert.ok(off.includes(kept), kept + ' survives');
  }
  assert.equal(instructions({ batchingGuidance: true }), INSTRUCTIONS);
  assert.equal(instructions(), INSTRUCTIONS, 'default keeps the guidance on');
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
