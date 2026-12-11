/**
 * Shared pieces of every model-facing tool: output rendering, one-line errors,
 * session directory resolution and the store wrapper.
 */

import { asStoreError, withStore } from '../db.js';
import { resolveProject } from '../project.js';

/** The standard `{ text }` result and its text-only renderer. */
export function textOutput() {
  return {
    schema: { type: 'object', additionalProperties: true },
    render: (_args, value) => [{ type: 'text', text: String(value?.text ?? '') }],
  };
}

/** A model-facing failure: the Harness shows it as `Error: <line>`. */
export function fail(line) {
  throw new Error(String(line));
}

/** The session's committed working directory, never an fs probe. */
export function sessionCwd(ctx, exec) {
  const session = exec?.agent?.session;
  if (session !== undefined) {
    try {
      return String(ctx.workingDirectory.get(session));
    } catch {
      /* fall through */
    }
  }
  return process.cwd();
}

/** Agent identity stored in journal rows. */
export function agentName() {
  return String(process.env.DSH_PROFILE ?? 'dsh');
}

/** Session id stored in journal rows. */
export function sessionIdOf(exec) {
  const id = exec?.agent?.id;
  return typeof id === 'string' && id !== '' ? id : 'unknown';
}

/** Resolve the project database identity for this call. */
export function projectOf(ctx, exec, cfg) {
  return resolveProject(sessionCwd(ctx, exec), cfg.dataDir);
}

/** Open the project store, run a synchronous callback, close, and normalize errors. */
export async function withProjectStore(ctx, exec, cfg, fn) {
  const project = projectOf(ctx, exec, cfg);
  try {
    return await withStore(project, fn);
  } catch (error) {
    throw asStoreError(error);
  }
}