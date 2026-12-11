/**
 * A fake Host for exercising index.js without DSH.
 *
 * It records tool registrations, prompt sections and event listeners, and it
 * provides the services the plugin reads: workingDirectory, shell, subprocess,
 * agents and logger.
 */

import { spawn, spawnSync } from 'node:child_process';
import { apply } from '../index.js';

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

function fakeShell() {
  return {
    resolve(request) {
      return { ...request, workdir: request.workdir, timeoutMs: request.timeoutMs ?? 60000 };
    },
    async execute(spec) {
      const isWindows = process.platform === 'win32';
      const argv = isWindows ? ['cmd.exe', ['/d', '/s', '/c', spec.command]] : ['sh', ['-c', spec.command]];
      const run = spawnSync(argv[0], argv[1], { cwd: spec.workdir, encoding: 'utf8', timeout: spec.timeoutMs, windowsHide: true });
      return {
        async result() {
          return {
            exitCode: run.status,
            signal: null,
            timedOut: run.error !== undefined && run.error.code === 'ETIMEDOUT',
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

/**
 * @param {{ dir: string, dataDir: string, config?: object }} options
 */
export function makeHost({ dir, dataDir, config = {} }) {
  const services = { shell: fakeShell(), subprocess: fakeSubprocess() };
  const agents = new Map();
  const registrations = { tools: [], sections: [], listeners: new Map(), effects: [] };
  const logs = [];

  const agent = {
    id: 'sess-plugin',
    session: { id: 'sess-plugin' },
    injected: [],
    status: 'idle',
    inject(message) {
      this.injected.push(message);
    },
  };
  agents.set(agent.id, agent);

  const ctx = {
    tools: {
      register(definition) {
        registrations.tools.push(definition);
        return () => {};
      },
    },
    systemPrompt: {
      section(section) {
        registrations.sections.push(section);
        return () => {};
      },
      getSectionOrder() {
        return 1000;
      },
    },
    workingDirectory: {
      get() {
        return dir;
      },
    },
    on(name, listener) {
      const list = registrations.listeners.get(name) ?? [];
      list.push(listener);
      registrations.listeners.set(name, list);
      return () => {};
    },
    effect(callback) {
      registrations.effects.push(callback);
      return () => {};
    },
    get(name) {
      if (name === 'agents') {
        return { get: (id) => agents.get(id), list: () => [...agents.values()] };
      }
      return services[name];
    },
    logger: {
      info: (message) => logs.push(String(message)),
      warn: (message) => logs.push(`WARN ${message}`),
      error: (message) => logs.push(`ERROR ${message}`),
    },
  };

  apply(ctx, { dataDir, ...config });

  return {
    ctx,
    agent,
    logs,
    registrations,
    tool(name) {
      return registrations.tools.find((definition) => definition.name === name);
    },
    async emit(name, ...args) {
      const listeners = registrations.listeners.get(name) ?? [];
      for (const listener of listeners) await listener(...args);
    },
    listener(name) {
      const list = registrations.listeners.get(name) ?? [];
      return list[list.length - 1];
    },
  };
}