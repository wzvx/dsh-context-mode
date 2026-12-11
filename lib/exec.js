/**
 * Script execution for code mode.
 *
 * `shell` goes through the Harness shell service when it is mounted, so the
 * profile's sandbox policy, environment scrub and process-tree kill apply.
 * Every other language is spawned as an argv list (never through a shell) with
 * `ctx.subprocess`, in a temporary script directory that is removed afterwards.
 * Only what the script prints is returned; the caller decides how much of it
 * reaches the model.
 */

import { accessSync, constants, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { delimiter, isAbsolute, join } from 'node:path';
import { tmpdir } from 'node:os';
import { scrubPreloadEnv } from './env.js';

const MAX_SPILL_READ = 16777216;
const COLLECT_BYTES = 1048576;
const SPILL_BYTES = 8388608;
const SCRIPT_EXT = { javascript: '.js', typescript: '.ts', python: '.py', powershell: '.ps1' };
const PLAIN_ENV = { NO_COLOR: '1', FORCE_COLOR: '0' };

/** Normalize a language name to a runtime family. */
export function languageFamily(language) {
  const lang = String(language ?? '').trim().toLowerCase();
  if (['shell', 'bash', 'sh', 'zsh'].includes(lang)) return 'shell';
  if (['javascript', 'js', 'node', 'mjs'].includes(lang)) return 'javascript';
  if (['typescript', 'ts'].includes(lang)) return 'typescript';
  if (['python', 'python3', 'py'].includes(lang)) return 'python';
  if (['powershell', 'pwsh', 'ps1'].includes(lang)) return 'powershell';
  return '';
}

function which(command) {
  const exts = process.platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : [''];
  const path = String(process.env.PATH ?? '');
  for (const dir of path.split(delimiter)) {
    if (dir === '') continue;
    for (const ext of exts) {
      const candidate = join(dir, command + ext);
      try {
        accessSync(candidate, constants.X_OK);
        return candidate;
      } catch {
        /* keep looking */
      }
    }
  }
  return null;
}

/**
 * Resolve the executable for one language.
 * @returns {Promise<{ family: string, path: string, env?: Record<string,string> } | null>}
 */
async function resolveRuntime(ctx, language) {
  const family = languageFamily(language);
  if (family === '') return null;
  if (family === 'shell') {
    return ctx.get?.('shell') !== undefined ? { family, path: 'shell' } : null;
  }
  const candidates = family === 'python' ? ['python3', 'python'] : family === 'powershell' ? ['pwsh', 'powershell'] : ['node'];
  const subprocess = ctx.get?.('subprocess');
  for (const command of candidates) {
    if (subprocess?.resolveExecutable !== undefined) {
      try {
        const found = await subprocess.resolveExecutable(command);
        if (typeof found === 'string' && found !== '') return { family, path: found };
      } catch {
        /* try the next candidate */
      }
    }
    const found = which(command);
    if (found !== null) return { family, path: found };
  }
  if (family === 'javascript' || family === 'typescript') {
    const electron = String(process.env.DSH_NODE_EXECUTABLE ?? '');
    if (electron !== '' && isAbsolute(electron)) {
      return { family, path: electron, env: { ELECTRON_RUN_AS_NODE: '1' } };
    }
  }
  return null;
}

function readSpill(path) {
  if (typeof path !== 'string' || path === '') return '';
  try {
    const text = readFileSync(path, 'utf8');
    return text.length > MAX_SPILL_READ ? text.slice(0, MAX_SPILL_READ) : text;
  } catch {
    return '';
  }
}

function collect(handle, streamName) {
  const reader = handle.collected?.[streamName];
  if (reader === undefined) return { text: '', spillPath: undefined, lossy: false };
  try {
    const part = reader.readFrom(0);
    const text = part.lossy && part.spillPath ? readSpill(part.spillPath) : part.text;
    return { text, spillPath: part.spillPath, lossy: part.lossy };
  } catch {
    return { text: '', spillPath: undefined, lossy: false };
  }
}

/**
 * Run one command through the mounted shell service.
 * @returns {Promise<{ exitCode: number|null, stdout: string, stderr: string, timedOut: boolean, aborted: boolean }>}
 */
export async function runShell(ctx, command, { cwd, timeoutMs, signal, session }) {
  const shell = ctx.get?.('shell');
  if (shell === undefined) throw new Error('shell runtime unavailable: no shell executor is mounted.');
  let sandboxPolicy;
  try {
    sandboxPolicy = ctx.get?.('sandboxPolicy')?.resolve(session === undefined ? {} : { session });
  } catch {
    sandboxPolicy = undefined;
  }
  const request = {
    command,
    workdir: cwd,
    timeoutMs,
    signal,
    // DSH's child environment is the ambient one minus credential-shaped names
    // and DSH_* only (dsh-subprocess SENSITIVE_ENV_PATTERN), so a preload
    // variable would otherwise reach every runtime this shell starts. The
    // shell spec merges explicit entries after that scrub.
    env: scrubPreloadEnv({}, process.env),
    ...sandboxPolicy !== undefined ? { sandboxPolicy } : {},
  };
  const spec = shell.resolve(request);
  const execution = await shell.execute(spec);
  const result = await execution.result();
  const stdout = result.stdout?.spillPath ? readSpill(result.stdout.spillPath) || result.stdout.text : String(result.stdout?.text ?? '');
  const stderr = result.stderr?.spillPath ? readSpill(result.stderr.spillPath) || result.stderr.text : String(result.stderr?.text ?? '');
  return {
    exitCode: result.exitCode,
    stdout,
    stderr,
    timedOut: result.timedOut === true,
    aborted: result.aborted === true,
  };
}

/**
 * Run one script (or shell command) and return its captured output.
 * @param {object} ctx plugin context.
 * @param {{ language: string, code: string, cwd: string, timeoutMs: number, signal: AbortSignal, env?: Record<string,string>, session?: object }} options
 */
export async function runScript(ctx, options) {
  const runtime = await resolveRuntime(ctx, options.language);
  if (runtime === null) {
    throw new Error(`No ${String(options.language)} runtime on PATH. Fix: install it or pick another language.`);
  }
  if (runtime.family === 'shell') {
    return runShell(ctx, options.code, {
      cwd: options.cwd,
      timeoutMs: options.timeoutMs,
      signal: options.signal,
      session: options.session,
    });
  }

  const subprocess = ctx.get?.('subprocess');
  if (subprocess === undefined) throw new Error('subprocess service unavailable: cannot run code.');

  const controller = new AbortController();
  let cause = '';
  const onCancel = () => {
    cause = 'cancel';
    controller.abort();
  };
  if (options.signal?.aborted) onCancel();
  else options.signal?.addEventListener('abort', onCancel, { once: true });
  const timer = setTimeout(() => {
    cause = 'timeout';
    controller.abort();
  }, options.timeoutMs);
  const merged = { ...PLAIN_ENV, ...(runtime.env ?? {}) };
  if (options.env !== undefined) Object.assign(merged, options.env);
  const env = scrubPreloadEnv(merged, process.env);

  let dir = null;
  try {
    let argv;
    if (runtime.family === 'shell') {
      argv = [runtime.path, '-c', options.code];
    } else {
      dir = mkdtempSync(join(tmpdir(), 'ctx-exec-'));
      const file = join(dir, `code${SCRIPT_EXT[runtime.family] ?? '.js'}`);
      const body = runtime.family === 'powershell'
        ? `\uFEFF[Console]::OutputEncoding = [System.Text.Encoding]::UTF8\n${options.code}`
        : options.code;
      writeFileSync(file, body, 'utf8');
      if (runtime.family === 'powershell') {
        argv = [runtime.path, '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file];
      } else {
        argv = [runtime.path, '--', file];
      }
    }
    const handle = subprocess.spawn({
      argv,
      cwd: options.cwd,
      stdio: {
        stdin: 'ignore',
        stdout: { maxBytes: COLLECT_BYTES, spill: { maxBytes: SPILL_BYTES } },
        stderr: { maxBytes: COLLECT_BYTES, spill: { maxBytes: SPILL_BYTES } },
      },
      graceMs: 1000,
      signal: controller.signal,
      env,
    });
    const outcome = await handle.done;
    if (!controller.signal.aborted && options.signal?.aborted) cause = 'cancel';
    const stdout = collect(handle, 'stdout');
    const stderr = collect(handle, 'stderr');
    return {
      exitCode: outcome.exitCode,
      stdout: stdout.text,
      stderr: stderr.text,
      timedOut: cause === 'timeout',
      aborted: cause === 'cancel' || (outcome.exitCode === null && cause === ''),
    };
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', onCancel);
    if (dir !== null) {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        /* best effort */
      }
    }
  }
}

/** Last-resort message when a runtime dies without an exit code. */
export function spawnFailureLine(cwd) {
  return `Failed to start the process in ${cwd}. Fix: check the command and PATH.`;
}
