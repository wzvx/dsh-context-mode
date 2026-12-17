import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_HOST_CAPS, resolveHostCaps } from '../lib/host-caps.js';
import {
  DEFAULT_FL_BASH_MAX_OUTPUT_BYTES,
  DEFAULT_SHELL_MAX_OUTPUT_BYTES,
  SHELL_RESULT_FORMAT_HEADROOM_BYTES,
  shellResultCapBytes,
} from '../lib/usage.js';

// 64,000 and 30,000 per stream, doubled, plus the 64 KiB result-format headroom.
const DEFAULT_TOOLS = { pwsh: 193536, powershell: 193536, bash: 193536, fl_bash: 125536 };
const settingsCtx = (descriptors) => ({
  get(name) {
    return name === 'settings' ? { describe: () => descriptors } : undefined;
  },
});

test('resolveHostCaps defaults to per-stream DSH/fl-bash limits plus result-format headroom', () => {
  const caps = resolveHostCaps(null);
  assert.equal(DEFAULT_SHELL_MAX_OUTPUT_BYTES, 64000);
  assert.equal(DEFAULT_FL_BASH_MAX_OUTPUT_BYTES, 30000);
  assert.equal(SHELL_RESULT_FORMAT_HEADROOM_BYTES, 65536);
  assert.equal(shellResultCapBytes(64000), 193536);
  assert.equal(shellResultCapBytes(30000), 125536);
  assert.deepEqual(caps.tools, DEFAULT_TOOLS);
  assert.deepEqual(caps.shells, [
    { tool: 'pwsh', perStreamBytes: 64000, source: 'default' },
    { tool: 'bash', perStreamBytes: 64000, source: 'default' },
  ], 'fl_bash is advertised only when its plugin descriptor is present');
  assert.equal(caps.terminalBytes, 262144);
  assert.equal(caps.readBytes, 51200);
  assert.equal(caps.webChars, 200000);
  assert.equal(caps.searchBytes, 65536);
  assert.deepEqual(DEFAULT_HOST_CAPS, caps);
  assert.equal(DEFAULT_HOST_CAPS.tools.pwsh, 193536);
  assert.equal(DEFAULT_HOST_CAPS.tools.fl_bash, 125536);
});

test('resolveHostCaps reads pwsh-sandbox and bash-sandbox independently', () => {
  const caps = resolveHostCaps(settingsCtx([
    { ns: 'pwsh-sandbox', value: { maxOutputBytes: 100000 } },
    { ns: 'bash-sandbox', value: { maxOutputBytes: 40000 } },
    { ns: 'other', value: { maxOutputBytes: 1 } },
  ]));
  assert.equal(caps.tools.pwsh, 265536);
  assert.equal(caps.tools.powershell, 265536);
  assert.equal(caps.tools.bash, 145536);
  assert.equal(caps.tools.fl_bash, 125536, 'no fl-bash descriptor keeps the plugin default in the tool map');
  assert.deepEqual(caps.shells, [
    { tool: 'pwsh', perStreamBytes: 100000, source: 'settings' },
    { tool: 'bash', perStreamBytes: 40000, source: 'settings' },
  ]);
});

test('resolveHostCaps lists only mounted shell settings and keeps fallbacks for the rest', () => {
  const caps = resolveHostCaps(settingsCtx([{ ns: 'pwsh-sandbox', value: { maxOutputBytes: 1000 } }]));
  assert.deepEqual(caps.shells, [{ tool: 'pwsh', perStreamBytes: 1000, source: 'settings' }]);
  assert.equal(caps.tools.pwsh, 67536);
  assert.equal(caps.tools.powershell, 67536);
  assert.equal(caps.tools.bash, 193536, 'an unmounted shell still has the DSH default in the tool map');
  assert.equal(caps.tools.fl_bash, 125536);
});

test('resolveHostCaps falls back when the settings service is absent, empty or throws', () => {
  const contexts = [
    undefined,
    null,
    {},
    { get: () => undefined },
    { get: () => { throw new Error('settings unavailable'); } },
    { get: () => ({ describe: () => { throw new Error('describe failed'); } }) },
    { get: () => ({ describe: () => null }) },
    { get: () => ({ describe: () => [] }) },
  ];
  for (const ctx of contexts) assert.deepEqual(resolveHostCaps(ctx), DEFAULT_HOST_CAPS);
});

test('resolveHostCaps rejects non-positive and non-integer maxOutputBytes values', () => {
  for (const invalid of [0, -1, NaN, Infinity, 1.5, '64000', null, undefined]) {
    const caps = resolveHostCaps(settingsCtx([{ ns: 'pwsh-sandbox', value: { maxOutputBytes: invalid } }]));
    assert.equal(caps.tools.pwsh, 193536, `value ${String(invalid)} uses the default`);
    assert.deepEqual(caps.shells, [{ tool: 'pwsh', perStreamBytes: 64000, source: 'default' }]);
  }
  const caps = resolveHostCaps(settingsCtx([{ ns: 'bash-sandbox', value: null }]));
  assert.equal(caps.tools.bash, 193536, 'a missing value object uses the default');
});

test('resolveHostCaps reads fl-bash maxOutputBytes as an independent plugin cap', () => {
  const caps = resolveHostCaps(settingsCtx([
    { ns: 'pwsh-sandbox', value: { maxOutputBytes: 64000 } },
    { ns: 'fl-bash', value: { maxOutputBytes: 50000 } },
  ]));
  assert.equal(caps.tools.pwsh, 193536);
  assert.equal(caps.tools.fl_bash, 165536, 'two 50,000-byte streams plus formatting headroom');
  assert.deepEqual(caps.shells, [
    { tool: 'pwsh', perStreamBytes: 64000, source: 'settings' },
    { tool: 'fl_bash', perStreamBytes: 50000, source: 'plugin-settings' },
  ]);
});

test('resolveHostCaps marks a present fl-bash descriptor with an invalid or missing cap as plugin-default', () => {
  for (const invalid of [0, -1, NaN, Infinity, 1.5, '30000', null, undefined]) {
    const caps = resolveHostCaps(settingsCtx([
      { ns: 'bash-sandbox', value: { maxOutputBytes: 64000 } },
      { ns: 'fl-bash', value: invalid === undefined ? undefined : { maxOutputBytes: invalid } },
    ]));
    assert.equal(caps.tools.fl_bash, 125536, `value ${String(invalid)} uses the fl-bash default`);
    assert.deepEqual(caps.shells, [
      { tool: 'bash', perStreamBytes: 64000, source: 'settings' },
      { tool: 'fl_bash', perStreamBytes: 30000, source: 'plugin-default' },
    ]);
  }
});

test('resolveHostCaps re-reads the DSH setting on every call (no process cache)', () => {
  let maxOutputBytes = 1000;
  const ctx = {
    get(name) {
      return name === 'settings' ? { describe: () => [{ ns: 'pwsh-sandbox', value: { maxOutputBytes } }] } : undefined;
    },
  };
  assert.equal(resolveHostCaps(ctx).tools.pwsh, 67536);
  maxOutputBytes = 80000;
  assert.equal(resolveHostCaps(ctx).tools.pwsh, 225536);
  assert.deepEqual(resolveHostCaps(ctx).shells, [{ tool: 'pwsh', perStreamBytes: 80000, source: 'settings' }]);
});

test('resolveHostCaps re-reads fl-bash and keeps the two settings independent', () => {
  let dshMax = 64000;
  let flBashMax = 30000;
  const ctx = {
    get(name) {
      return name === 'settings' ? {
        describe: () => [
          { ns: 'pwsh-sandbox', value: { maxOutputBytes: dshMax } },
          { ns: 'fl-bash', value: { maxOutputBytes: flBashMax } },
        ],
      } : undefined;
    },
  };
  const first = resolveHostCaps(ctx);
  assert.equal(first.tools.pwsh, 193536);
  assert.equal(first.tools.fl_bash, 125536);
  dshMax = 100000;
  const afterDsh = resolveHostCaps(ctx);
  assert.equal(afterDsh.tools.pwsh, 265536, 'the DSH terminal setting changes pwsh');
  assert.equal(afterDsh.tools.fl_bash, 125536, 'the DSH terminal setting does not change fl_bash');
  assert.equal(afterDsh.shells.find((s) => s.tool === 'fl_bash').source, 'plugin-settings');
  flBashMax = 300000;
  const afterFl = resolveHostCaps(ctx);
  assert.equal(afterFl.tools.pwsh, 265536, 'the fl-bash setting does not change pwsh');
  assert.equal(afterFl.tools.fl_bash, 665536, 'the fl-bash setting changes fl_bash');
  assert.deepEqual(afterFl.shells, [
    { tool: 'pwsh', perStreamBytes: 100000, source: 'settings' },
    { tool: 'fl_bash', perStreamBytes: 300000, source: 'plugin-settings' },
  ]);
});
