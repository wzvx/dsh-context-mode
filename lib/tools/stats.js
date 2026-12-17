/**
 * `ctx_stats`: bytes produced by tools versus bytes that reached the model.
 */

import { buildStats } from '../report.js';
import { resolveHostCaps } from '../host-caps.js';
import { sessionIdOf, textOutput, withProjectStore } from './common.js';

/**
 * Build the `ctx_stats` tool definition.
 * @param {{ ctx: object, cfg: object, log: object }} deps
 */
export function buildStatsTool({ ctx, cfg }) {
  return {
    name: 'ctx_stats',
    description:
      'Report how many bytes tools produced versus how many reached this conversation, per session and all-time, with a per-tool breakdown. '
      + 'Use it when the user asks what was saved.',
    parameters: { type: 'object', additionalProperties: false, properties: {} },
    output: textOutput(),
    timeoutMs: Math.min(cfg.toolTimeoutMs, 60000),
    isConcurrencySafe: true,
    execute(_args, exec) {
      const hostCaps = resolveHostCaps(ctx);
      return withProjectStore(ctx, exec, cfg, (store) => ({
        text: buildStats(store, sessionIdOf(exec), cfg, { hostCaps }).text,
      }));
    },
  };
}
