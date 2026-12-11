import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { resolveConfig } from '../lib/config.js';
import { buildExecuteTool } from '../lib/tools/execute.js';
import { buildBatchTool } from '../lib/tools/batch.js';
import { buildSearchTool } from '../lib/tools/search.js';
import { byteLen } from '../lib/util.js';
import { withStore } from '../lib/db.js';
import { resolveProject } from '../lib/project.js';

/** A subprocess service over node:child_process, enough for the exec tests. */
function fakeSubprocess() {
  return {
    async resolveExecutable(command) {
      return command;
    },
    spawn(spec) {
      const child = spawn(spec.argv[0], spec.argv.slice(1), {
        cwd: spec.cwd,
        env: { ...process.env, ...(spec.env ?? {}) },
        windowsHide: true,
      });
      const out = [];
      const err = [];
      child.stdout.on('data', (chunk) => out.push(chunk));
      child.stderr.on('data', (chunk) => err.push(chunk));
      const done = new Promise((resolve) => {
        child.on('close', (code, signal) => resolve({ exitCode: code, signal }));
        child.on('error', () => resolve({ exitCode: null, signal: null }));
      });
      const reader = (buffers) => ({
        readFrom() {
          const text = Buffer.concat(buffers).toString('utf8');
          return { text, nextOffset: Buffer.byteLength(text), lossy: false };
        },
      });
      return {
        stdin: undefined,
        stdout: child.stdout,
        stderr: child.stderr,
        control: undefined,
        collected: { stdout: reader(out), stderr: reader(err) },
        done,
        terminate: () => child.kill(),
        waitForExit: () => done.then(() => true),
      };
    },
  };
}

/** A shell service over cmd.exe (Windows) or sh, enough for the exec tests. */
function fakeShell() {
  return {
    resolve(request) {
      return { ...request, workdir: request.workdir, timeoutMs: request.timeoutMs ?? 60000 };
    },
    async execute(spec) {
      const isWindows = process.platform === 'win32';
      const argv = isWindows ? ['cmd.exe', ['/d', '/s', '/c', spec.command]] : ['sh', ['-c', spec.command]];
      const run = spawnSync(argv[0], argv[1], {
        cwd: spec.workdir,
        encoding: 'utf8',
        timeout: spec.timeoutMs,
        windowsHide: true,
      });
      const timedOut = run.error !== undefined && run.error.code === 'ETIMEDOUT';
      return {
        async result() {
          return {
            exitCode: run.status,
            signal: null,
            timedOut,
            aborted: false,
            timeoutMs: spec.timeoutMs,
            stdout: { text: run.stdout ?? '', truncated: false },
            stderr: { text: run.stderr ?? '', truncated: false },
          };
        },
      };
    },
  };
}

function harness() {
  const dir = mkdtempSync(join(tmpdir(), 'ctx-mode-exec-'));
  const dataDir = mkdtempSync(join(tmpdir(), 'ctx-mode-execdata-'));
  const cfg = resolveConfig({ dataDir, execTimeoutMs: 30000, maxExecTimeoutMs: 60000 });
  const services = { subprocess: fakeSubprocess(), shell: fakeShell() };
  const ctx = {
    workingDirectory: { get: () => dir },
    get: (name) => services[name],
  };
  const controller = new AbortController();
  const exec = { agent: { id: 'sess-exec', session: {} }, callId: 'call-1', signal: controller.signal };
  return {
    dir,
    cfg,
    ctx,
    exec,
    execute: buildExecuteTool({ ctx, cfg }),
    batch: buildBatchTool({ ctx, cfg }),
    search: buildSearchTool({ ctx, cfg }),
    cleanup: () => {
      rmSync(dir, { recursive: true, force: true });
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

test('ctx_execute returns only what the script prints', async () => {
  const h = harness();
  try {
    const out = await h.execute.execute({ language: 'javascript', code: 'console.log("answer=42")' }, h.exec);
    assert.equal(out.text.trim(), 'answer=42');
  } finally {
    h.cleanup();
  }
});

test('ctx_execute indexes oversized output and returns a pointer', async () => {
  const h = harness();
  try {
    const code = 'const rows=[];for(let i=0;i<20000;i++)rows.push(`${i} ${"x".repeat(80)}`);console.log(rows.join("\\n"));';
    const out = await h.execute.execute({ language: 'javascript', code, intent: 'row 19999' }, h.exec);
    assert.ok(out.text.startsWith('exit 0 · '), out.text.slice(0, 80));
    assert.ok(byteLen(out.text) <= h.cfg.outputCap, `${byteLen(out.text)}`);
    assert.ok(out.text.includes('ctx_search({queries:'), out.text.slice(-200));
    const read = await h.search.execute({ queries: [''], source: 'ctx_execute:const rows=[];for(let i=0;i<20000;i++)rows.push(`${i} ${"x".repeat(80)}`);console.log(rows.join("\\n"));' }, h.exec);
    assert.ok(read.text.startsWith('Source ') || read.text.startsWith('No'), read.text.slice(0, 80));
  } finally {
    h.cleanup();
  }
});

test('ctx_execute reports a timeout as one line', async () => {
  const h = harness();
  try {
    await assert.rejects(
      () => h.execute.execute({ language: 'javascript', code: 'setTimeout(()=>{}, 5000)', timeoutMs: 1000 }, h.exec),
      /Timed out after 1000 ms/,
    );
  } finally {
    h.cleanup();
  }
});

test('ctx_execute reports a nonzero exit with the head line', async () => {
  const h = harness();
  try {
    const out = await h.execute.execute({ language: 'javascript', code: 'console.error("boom"); process.exit(3)' }, h.exec);
    assert.ok(out.text.startsWith('exit 3 · '), out.text.slice(0, 40));
    assert.ok(out.text.includes('boom'));
  } finally {
    h.cleanup();
  }
});

test('ctx_batch answers several queries over combined output', async () => {
  const h = harness();
  try {
    const out = await h.batch.execute(
      { commands: ['echo alpha one', 'echo beta two'], queries: ['alpha', 'beta'] },
      h.exec,
    );
    assert.ok(out.text.includes('## alpha'), out.text);
    assert.ok(out.text.includes('alpha one'));
    assert.ok(out.text.includes('## beta'));
    assert.ok(out.text.includes('ctx_search({'));

    const project = resolveProject(h.dir, h.cfg.dataDir);
    let row = null;
    await withStore(project, (store) => {
      row = store.raw
        .prepare("SELECT tool, batch_size FROM events WHERE tool = 'ctx_batch' ORDER BY seq DESC LIMIT 1")
        .get();
    });
    assert.equal(row?.tool, 'ctx_batch', 'the call is journaled');
    assert.equal(Number(row?.batch_size), 2, 'the journal records how many commands it merged');
  } finally {
    h.cleanup();
  }
});