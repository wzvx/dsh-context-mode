import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CAPS,
  capOptions,
  capsFor,
  distribution,
  effectiveSaved,
  medianReduction,
  summarize,
  sumUsage,
  toolFamily,
} from '../lib/usage.js';

const call = (tool, produced, returned, extra = {}) => ({ tool, produced, returned, ...extra });

test('capsFor maps each tool family to the Host per-result cap', () => {
  // dsh-tool-terminal DEFAULT_MAX_RESULT_BYTES = 256 KiB.
  for (const tool of ['ctx_execute', 'terminal', 'shell']) {
    assert.equal(capsFor(tool), 262144, tool);
    assert.equal(toolFamily(tool), 'terminal', tool);
  }
  // fl_bash has its own dsh-flash-presets default: 30,000 B per stream,
  // doubled for both streams plus the final-result formatting headroom.
  assert.equal(capsFor('fl_bash'), 125536);
  assert.equal(toolFamily('fl_bash'), 'terminal');
  // DSH shell settings cap each stream at 64,000 B; a journal row combines both
  // streams and rendered status/truncation markers, hence the 64 KiB headroom.
  for (const tool of ['bash', 'pwsh', 'powershell']) {
    assert.equal(capsFor(tool), 193536, tool);
    assert.equal(toolFamily(tool), 'terminal', tool);
  }
  // dsh-tool-fs READ_MAX_BYTES = 50 KiB.
  assert.equal(capsFor('read'), 51200);
  assert.equal(toolFamily('read'), 'read');
  // dsh-tool-web DEFAULT_FETCH_MAX_OUTPUT_CHARS = 2e5.
  for (const tool of ['web_fetch', 'web_search']) {
    assert.equal(capsFor(tool), 200000, tool);
    assert.equal(toolFamily(tool), 'web', tool);
  }
  // dsh-tool-fs-search SEARCH_META_MAX_BYTES = 64 KiB.
  for (const tool of ['grep', 'glob']) {
    assert.equal(capsFor(tool), 65536, tool);
    assert.equal(toolFamily(tool), 'search', tool);
  }
  // Unknown tools fall back to the conservative default.
  assert.equal(capsFor('mystery_tool'), CAPS.default);
  assert.equal(capsFor('fs_read_v2'), CAPS.default);
  assert.equal(capsFor(null), CAPS.default);
});

test('capsFor honours injectionCapBytes and injectionCaps overrides', () => {
  assert.equal(capsFor('bash', { injectionCapBytes: 1024 }), 1024);
  assert.equal(capsFor('bash', { injectionCapBytes: null }), 193536, 'null means per-tool defaults');
  assert.equal(capsFor('bash', { injectionCapBytes: -5 }), 193536, 'invalid overrides are ignored');
  assert.equal(capsFor('bash', { injectionCaps: { terminal: 8192 } }), 8192, 'family override');
  assert.equal(capsFor('read', { injectionCaps: { read: 65536 } }), 65536, 'exact tool override');
  assert.equal(
    capsFor('bash', { injectionCaps: { bash: 4096, terminal: 8192 } }),
    4096,
    'an exact tool name outranks its family',
  );
  assert.equal(capsFor('ctx_execute', { injectionCaps: { ctx_execute: 1048576 } }), 1048576);
  // Config plumbing: the resolved plugin config passes the two fields through.
  assert.deepEqual(capOptions({}), { injectionCapBytes: null, injectionCaps: null });
  assert.deepEqual(capOptions({ injectionCapBytes: 2000, injectionCaps: { read: 4000 } }), {
    injectionCapBytes: 2000,
    injectionCaps: { read: 4000 },
  });
});

test('hostCaps override shell defaults but never outrank explicit injection caps', () => {
  const hostCaps = { tools: { pwsh: 9000, bash: 8000 } };
  assert.equal(capsFor('pwsh', { hostCaps }), 9000);
  assert.equal(capsFor('powershell', { hostCaps }), 193536, 'an alias missing from the live map uses the default');
  assert.equal(capsFor('bash', { hostCaps }), 8000);
  assert.equal(capsFor('fl_bash', { hostCaps }), 125536, 'fl_bash without a live entry uses its own shell default');
  assert.equal(capsFor('read', { hostCaps }), 51200);
  assert.equal(capsFor('pwsh', { hostCaps, injectionCapBytes: 1000 }), 1000, 'global override wins');
  assert.equal(capsFor('pwsh', { hostCaps, injectionCaps: { terminal: 7000 } }), 7000, 'family override wins');
  assert.equal(capsFor('pwsh', { hostCaps, injectionCaps: { pwsh: 6000 } }), 6000, 'exact override wins');
  assert.equal(capsFor('pwsh', { hostCaps: { pwsh: 3000 } }), 3000, 'a plain per-tool map is accepted');
  assert.equal(capsFor('pwsh', { hostCaps: { tools: { pwsh: 0 } } }), 193536, 'invalid live values are ignored');
});

test('effectiveSaved clips every call at its cap and sums the rest', () => {
  const rows = [
    call('ctx_execute', 6_058_460, 2_000), // one runaway dump, capped at 256 KiB
    call('fl_bash', 4_000, 500), // under the cap, so its own produced bytes count
    call('read', 80_000, 1_000), // overshoots the 50 KiB read cap
    call('grep', 300, 300), // nothing reduced
  ];
  const net = effectiveSaved(rows);
  const expected = (262144 - 2000) + (4000 - 500) + (51200 - 1000) + 0;
  assert.equal(net.effectiveSaved, expected);
  assert.equal(net.cappedProduced, 262144 + 4000 + 51200 + 300);
  assert.equal(net.produced, 6_058_460 + 4000 + 80_000 + 300, 'raw produced is reported unchanged');
  assert.equal(net.returned, 2000 + 500 + 1000 + 300);
  assert.equal(net.calls, 4);
  // No call may contribute more than min(produced, cap).
  const ceiling = rows.reduce((sum, row) => sum + Math.min(row.produced, capsFor(row.tool)), 0);
  assert.ok(net.effectiveSaved <= ceiling);
  // Monotonic: adding a call never lowers the total.
  const withMore = effectiveSaved([...rows, call('pwsh', 99_999, 10)]);
  assert.ok(withMore.effectiveSaved > net.effectiveSaved);
  const withZero = effectiveSaved([...rows, call('bash', 1_000, 1_000)]);
  assert.equal(withZero.effectiveSaved, net.effectiveSaved);
});

test('effectiveSaved uses the live fl_bash cap without clipping at 256 KiB', () => {
  assert.equal(effectiveSaved([call('fl_bash', 60_000, 1_000)]).effectiveSaved, 59_000);
  assert.equal(
    effectiveSaved([call('fl_bash', 60_050, 1_000)]).effectiveSaved,
    59_050,
    'format markers above twice the per-stream value do not clip the estimate',
  );
  const raised = { tools: { fl_bash: 300_000 * 2 + 65_536 } };
  const net = effectiveSaved([call('fl_bash', 600_000, 1_000)], { hostCaps: raised });
  assert.equal(net.effectiveSaved, 599_000, 'fl_bash is not clipped at the old 256 KiB terminal cap');
  assert.equal(net.cappedProduced, 600_000);
  assert.equal(capsFor('ctx_execute'), 262144, 'persistent-terminal/plugin estimate fallback is unchanged');
});

test('effectiveSaved respects a global cap override', () => {
  const rows = [call('ctx_execute', 6_000_000, 0), call('read', 2_000, 0)];
  assert.equal(effectiveSaved(rows).effectiveSaved, 262144 + 2000);
  assert.equal(effectiveSaved(rows, { injectionCapBytes: 1024 }).effectiveSaved, 1024 + 1024);
});

test('a single 6 MB outlier does not drag the median compression', () => {
  const rows = [];
  for (let i = 0; i < 20; i += 1) rows.push(call('grep', 1_000, 100)); // 90% each
  for (let i = 0; i < 30; i += 1) rows.push(call('read', 500, 500)); // no reduction: excluded
  rows.push(call('ctx_execute', 6_000_000, 3_000)); // 99.95%, one call
  const med = medianReduction(rows);
  assert.equal(med.reducedCalls, 21, 'only calls that reduced something count');
  assert.equal(med.medianPct, 90, 'the 6 MB call must not move the typical value');
  // Had the zero-reduction calls been counted, the median would be 0%.
  assert.equal(medianReduction(rows.slice(20)).reducedCalls, 1);
  // Even count: average the two middle ratios.
  assert.equal(medianReduction([call('bash', 100, 10), call('bash', 100, 30)]).medianPct, 80);
  assert.deepEqual(medianReduction([]), { medianPct: 0, reducedCalls: 0 });
  assert.deepEqual(medianReduction([call('bash', 10, 10)]), { medianPct: 0, reducedCalls: 0 });
});

test('distribution reports concentration and over-1MB dumps', () => {
  const rows = [
    call('ctx_execute', 6_058_460, 2_000),
    call('grep', 1_200_000, 100),
    call('grep', 500, 100),
  ];
  const dist = distribution(rows);
  assert.equal(dist.topBytes, 6_058_460);
  assert.equal(dist.topTool, 'ctx_execute');
  assert.equal(dist.over1MB, 2, 'both the 6 MB dump and the 1.2 MB grep count');
  assert.equal(dist.topShare, Math.round((6_058_460 / (6_058_460 + 1_200_000 + 500)) * 1000) / 1000);
  assert.deepEqual(distribution([]), { topShare: 0, topBytes: 0, topTool: '', over1MB: 0 });
});

test('summarize keeps the legacy keys exactly as sumUsage defines them', () => {
  const rows = [
    call('fl_bash', 100_000, 1_000),
    call('bash', 5_000, 5_000),
    call('grep', 2_000, 500),
  ];
  const sum = summarize(rows);
  // The same totals, stated the old way (aggregated rows per tool).
  const aggregated = [
    { sessionId: 's', tool: 'fl_bash', calls: 1, produced: 100_000, returned: 1_000 },
    { sessionId: 's', tool: 'bash', calls: 1, produced: 5_000, returned: 5_000 },
    { sessionId: 's', tool: 'grep', calls: 1, produced: 2_000, returned: 500 },
  ];
  const legacy = sumUsage(aggregated, 's');
  assert.deepEqual(
    { calls: sum.calls, produced: sum.produced, returned: sum.returned, saved: sum.saved, pct: sum.pct },
    legacy,
    'old keys must keep their old meaning',
  );
  // Additive net/distribution keys are present alongside them.
  assert.equal(sum.effectiveSaved, (100_000 - 1_000) + (2_000 - 500));
  assert.equal(sum.cappedProduced, 100_000 + 5_000 + 2_000);
  assert.equal(typeof sum.topShare, 'number');
  assert.equal(typeof sum.topBytes, 'number');
  assert.equal(typeof sum.medianPct, 'number');
  assert.equal(sum.over1MB, 0);
});

test('summarize returns per-call rows largest first, within the optional limit', () => {
  const rows = [call('grep', 10, 1, { callId: 'a' }), call('ctx_execute', 900_000, 2, { callId: 'b' }), call('bash', 300, 3, { callId: 'c' })];
  const sum = summarize(rows);
  assert.deepEqual(sum.perCall.map((row) => row.callId), ['b', 'c', 'a']);
  assert.deepEqual(sum.perCall[0], { tool: 'ctx_execute', produced: 900_000, returned: 2, createdAt: 0, callId: 'b' });
  assert.equal(summarize(rows, { perCallLimit: 2 }).perCall.length, 2);
  assert.equal(summarize(rows).calls, 3, 'the limit never changes the aggregate');
});
