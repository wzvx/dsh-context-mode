/**
 * Child-process environment hardening for `ctx_execute` / `ctx_batch`.
 *
 * Ported from context-mode v2 `src/core/sandbox/env.ts`: a preload-style
 * variable (NODE_OPTIONS, NODE_REPL_EXTERNAL_MODULE, NODE_V8_COVERAGE,
 * BUN_OPTIONS, DENO_OPTIONS, or any NODE_*_OPTIONS) would make the runtime the
 * model started load code that the sandbox policy never saw, so it is
 * neutralized before the child starts.
 *
 * DSH's `subprocess` service may merge the env we pass over the inherited one,
 * so the scrub has to name the inherited keys (an omitted key would still be
 * inherited). Each one is set to an empty string, which Node/Bun/Deno read as
 * "no options" — a value the host cannot turn back into a preload.
 */

const NAMED_KEYS = Object.freeze([
  'NODE_OPTIONS',
  'NODE_REPL_EXTERNAL_MODULE',
  'NODE_V8_COVERAGE',
  'BUN_OPTIONS',
  'DENO_OPTIONS',
]);

export const PRELOAD_ENV_KEYS = NAMED_KEYS;

/** True for a variable that can inject code into a runtime at startup. */
export function isPreloadKey(key) {
  const name = String(key ?? '');
  if (name === '') return false;
  return NAMED_KEYS.includes(name) || (name.startsWith('NODE_') && name.endsWith('_OPTIONS'));
}

/**
 * Return `env` with every preload-style variable neutralized.
 * @param {Record<string,string>} env the env passed to the child.
 * @param {Record<string,string|undefined>} inherited the parent env (defaults to process.env).
 */
export function scrubPreloadEnv(env = {}, inherited = process.env) {
  const out = { ...env };
  const names = new Set([...Object.keys(inherited ?? {}), ...Object.keys(out)]);
  for (const name of names) {
    if (isPreloadKey(name)) out[name] = '';
  }
  return out;
}
