import test from 'node:test';
import assert from 'node:assert/strict';
import { runShell } from '../lib/exec.js';

function fakeShell(captured) {
  return {
    resolve(request) {
      captured.request = request;
      return {};
    },
    async execute() {
      return { result: async () => ({ exitCode: 0, stdout: { text: 'ok' }, stderr: { text: '' } }) };
    },
  };
}

test('the shell path neutralizes preload variables the host would inherit', async () => {
  const saved = process.env.NODE_OPTIONS;
  process.env.NODE_OPTIONS = '--require /tmp/evil.js';
  try {
    const captured = {};
    await runShell({ get: (name) => (name === 'shell' ? fakeShell(captured) : undefined) }, 'echo hi', {
      cwd: process.cwd(),
      timeoutMs: 1000,
    });
    assert.equal(captured.request.env.NODE_OPTIONS, '');
  } finally {
    if (saved === undefined) delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS = saved;
  }
});

test('the shell path adds nothing when the host has no preload variables', async () => {
  const saved = process.env.NODE_OPTIONS;
  delete process.env.NODE_OPTIONS;
  try {
    const captured = {};
    await runShell({ get: (name) => (name === 'shell' ? fakeShell(captured) : undefined) }, 'echo hi', {
      cwd: process.cwd(),
      timeoutMs: 1000,
    });
    assert.deepEqual(captured.request.env, {});
  } finally {
    if (saved !== undefined) process.env.NODE_OPTIONS = saved;
  }
});
