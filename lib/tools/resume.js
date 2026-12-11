/**
 * `ctx_resume`: read the bounded state block, or one full journal row by seq.
 */

import { readEventBySeq } from '../journal.js';
import { renderStateBlock } from '../state.js';
import { candidateLine } from '../journal.js';
import { byteLen } from '../util.js';
import { fail, sessionIdOf, textOutput, withProjectStore } from './common.js';

/**
 * Build the `ctx_resume` tool definition.
 * @param {{ ctx: object, cfg: object, log: object }} deps
 */
export function buildResumeTool({ ctx, cfg }) {
  return {
    name: 'ctx_resume',
    description:
      'Return a bounded summary (at most the configured state budget) of this session\'s journal: the last request, open errors, files changed, '
      + 'indexed sources and search terms. Use it after a compaction or a resume, before repeating earlier work. A row too large to show is a '
      + 'pointer line; call ctx_resume with that `seq` to read the whole row.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        session: { type: 'string', description: 'Session id. Defaults to this session.' },
        seq: { type: 'integer', description: 'Read one journal row whole by its seq.' },
      },
    },
    output: textOutput(),
    timeoutMs: Math.min(cfg.toolTimeoutMs, 60000),
    isConcurrencySafe: true,
    execute(args, exec) {
      const given = typeof args?.session === 'string' && args.session.trim() !== '' ? args.session.trim() : undefined;
      const sessionId = given ?? sessionIdOf(exec);
      return withProjectStore(ctx, exec, cfg, (store) => {
        if (Number.isInteger(args?.seq) && args.seq > 0) {
          const row = readEventBySeq(store, args.seq);
          if (row === undefined || String(row.session_id) !== sessionId) {
            fail(`ctx_resume: no row at seq ${args.seq} for this session.`);
          }
          const text = row.body !== null && row.body !== undefined && String(row.body) !== ''
            ? String(row.body)
            : candidateLine(row);
          return { text };
        }
        const block = renderStateBlock(store, cfg, sessionId, { extras: true });
        if (block === '') return { text: 'ctx_resume: no journal rows for this session yet.' };
        if (byteLen(block) > cfg.stateBudget) {
          fail(`ctx_resume: state block is ${byteLen(block)} B, over the ${cfg.stateBudget} B budget. Fix: lower stateBudget or report this.`);
        }
        return { text: block };
      });
    },
  };
}