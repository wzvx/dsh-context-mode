import test from 'node:test';
import assert from 'node:assert/strict';
import { isPreloadKey, scrubPreloadEnv } from '../lib/env.js';

test('preload-style variables are recognized, others are not', () => {
  for (const key of ['NODE_OPTIONS', 'NODE_REPL_EXTERNAL_MODULE', 'NODE_V8_COVERAGE', 'BUN_OPTIONS', 'DENO_OPTIONS', 'NODE_FOO_OPTIONS']) {
    assert.equal(isPreloadKey(key), true, key);
  }
  for (const key of ['NODE_PATH', 'NODE_ENV', 'PATH', 'ELECTRON_RUN_AS_NODE', 'OPTIONS', '']) {
    assert.equal(isPreloadKey(key), false, key);
  }
});

test('an inherited preload variable is neutralized in the child env', () => {
  const inherited = { NODE_OPTIONS: '--require /tmp/evil.js', NODE_PATH: '/usr/lib', PATH: '/bin' };
  const env = scrubPreloadEnv({ NO_COLOR: '1' }, inherited);
  assert.equal(env.NODE_OPTIONS, '');
  assert.equal(env.NODE_PATH, undefined);
  assert.equal(env.PATH, undefined);
  assert.equal(env.NO_COLOR, '1');
});

test('a preload variable we set ourselves is neutralized too', () => {
  const env = scrubPreloadEnv({ BUN_OPTIONS: '--preload ./x.js', NODE_FOO_OPTIONS: '--require ./y.js' }, {});
  assert.equal(env.BUN_OPTIONS, '');
  assert.equal(env.NODE_FOO_OPTIONS, '');
});
