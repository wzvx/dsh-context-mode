import test from 'node:test';
import assert from 'node:assert/strict';
import {
  LINEAGE_TTL_MS,
  callIdsFromEvents,
  createLineageCache,
  resolveLineageSessionIds,
  sessionIdCandidates,
} from '../lib/lineage.js';

function fakeRaw({ calls = [], sessions = [] } = {}) {
  return {
    prepare(sql) {
      return {
        all(...args) {
          if (/call_id IN/.test(sql)) {
            return calls
              .filter((row) => args.includes(row.callId))
              .map((row) => ({ session_id: row.sessionId }));
          }
          if (/session_id IN/.test(sql)) {
            return sessions
              .filter((row) => args.includes(row.sessionId))
              .map((row) => ({ session_id: row.sessionId }));
          }
          return [];
        },
      };
    },
  };
}

function fakeSessionData(data, opened = []) {
  return {
    async open(id, options) {
      opened.push({ id, options });
      if (id !== data.header.id) throw new Error('unknown session');
      return data;
    },
  };
}

test('callIdsFromEvents reads structural call ids and ignores output text', () => {
  const ids = callIdsFromEvents([
    { type: 'tool/call', data: { callId: 'call_top' } },
    { type: 'tool/ptc-dispatch-start', data: { rootCallId: 'call_top', subCallId: 'call_top:ptc:1' } },
    { type: 'tool/ptc-dispatch', data: { subCallId: 'call_top:ptc:2' } },
    { type: 'tool/result', data: { message: { toolCallId: 'call_result', source: { callId: 'call_source' } } } },
    { type: 'tool/result', data: { message: { content: [{ type: 'text', text: 'call_inside_text' }] } } },
    { type: 'assistant/message', data: { content: 'call_not_structural' } },
  ]);
  assert.deepEqual([...ids].sort(), [
    'call_result',
    'call_source',
    'call_top',
    'call_top:ptc:1',
    'call_top:ptc:2',
  ]);
  assert.deepEqual(sessionIdCandidates('session-abc'), ['session-abc', 'abc']);
  assert.deepEqual(sessionIdCandidates('abc'), ['abc', 'session-abc']);
});

test('lineage matches inherited tool-call ids to parent sessions and handles chains', async () => {
  const parent = { header: { id: 'session-parent', isSeeded: false }, inheritedEventCount: 0 };
  const current = {
    header: { id: 'session-current', isSeeded: true, cwd: '/project' },
    inheritedEventCount: 4,
    async readEvents(from, to) {
      assert.deepEqual([from, to], [0, 4]);
      return [
        { type: 'tool/call', data: { callId: 'call-grandparent' } },
        { type: 'tool/ptc-dispatch', data: { subCallId: 'call-parent:ptc:1' } },
        { type: 'session/end-seed', data: { inherited: true } },
        { type: 'turn/end', data: { reason: { kind: 'forked' } } },
      ];
    },
  };
  const opened = [];
  const ids = await resolveLineageSessionIds({
    sessionData: fakeSessionData(current, opened),
    raw: fakeRaw({
      calls: [
        { callId: 'call-grandparent', sessionId: 'session-grandparent' },
        { callId: 'call-parent:ptc:1', sessionId: 'session-parent' },
      ],
    }),
    currentSessionId: 'session-current',
    requestedSessionId: 'session-current',
  });
  assert.deepEqual(ids, ['session-current', 'session-grandparent', 'session-parent']);
  assert.deepEqual(opened, [{ id: 'session-current', options: { mode: 'read' } }]);
});

test('lineage honours parentSession and keeps side/subagent chats separate', async () => {
  const parent = await resolveLineageSessionIds({
    sessionData: fakeSessionData({ header: { id: 'session-rewind', parentSession: 'session-before', isSeeded: false }, inheritedEventCount: 0 }),
    raw: fakeRaw({ sessions: [{ sessionId: 'session-before' }] }),
    currentSessionId: 'session-rewind',
    requestedSessionId: 'session-rewind',
  });
  assert.deepEqual(parent, ['session-rewind', 'session-before']);

  let read = 0;
  const side = await resolveLineageSessionIds({
    sessionData: fakeSessionData({
      header: { id: 'session-side', origin: 'side', parentSession: 'session-before', isSeeded: true },
      inheritedEventCount: 2,
      async readEvents() { read += 1; return []; },
    }),
    raw: fakeRaw({ sessions: [{ sessionId: 'session-before' }] }),
    currentSessionId: 'session-side',
    requestedSessionId: 'session-side',
  });
  assert.deepEqual(side, ['session-side']);
  assert.equal(read, 0, 'a side chat does not scan inherited calls for parent stats');
});

test('lineage caches positive and miss results and degrades without sessionData', async () => {
  const current = {
    header: { id: 'session-new', isSeeded: true },
    inheritedEventCount: 1,
    async readEvents() { return [{ type: 'tool/call', data: { callId: 'call-old' } }]; },
  };
  const opened = [];
  const cache = createLineageCache();
  const args = {
    sessionData: fakeSessionData(current, opened),
    raw: fakeRaw({ calls: [{ callId: 'call-old', sessionId: 'session-old' }] }),
    currentSessionId: 'session-new',
    requestedSessionId: 'session-new',
    cache,
    cacheKey: 'db/session-new',
  };
  const first = await resolveLineageSessionIds({ ...args, now: 1_000 });
  assert.deepEqual(first, ['session-new', 'session-old']);
  const second = await resolveLineageSessionIds({ ...args, now: 1_001 });
  assert.deepEqual(second, first);
  assert.equal(opened.length, 1, 'a positive lineage is cached across polls');
  await resolveLineageSessionIds({ ...args, now: 1_001 + LINEAGE_TTL_MS + 1 });
  assert.equal(opened.length, 2, 'the cache expires after its TTL');

  const degraded = await resolveLineageSessionIds({
    currentSessionId: 'session-orphan',
    requestedSessionId: 'session-orphan',
  });
  assert.deepEqual(degraded, ['session-orphan']);
});