/**
 * `ctx_search`: retrieve the part of the index the caller needs.
 */

import { searchRequest } from '../search.js';
import { appendEvent, canonicalKey } from '../journal.js';
import { byteLen } from '../util.js';
import { agentName, projectOf, sessionIdOf, textOutput, withProjectStore } from './common.js';

/** A stable key for one search call: its queries, order preserved. */
function queriesOf(args) {
  const list = Array.isArray(args?.queries) ? args.queries : [];
  return list.map((query) => String(query ?? '')).join('\u0000');
}

/**
 * Build the `ctx_search` tool definition.
 * @param {{ ctx: object, cfg: object, log: object }} deps
 */
export function buildSearchTool({ ctx, cfg }) {
  return {
    name: 'ctx_search',
    description:
      'Search everything stored for this project: earlier oversized tool output, files, folders, URLs and texts indexed with ctx_index. '
      + 'Pass several queries in one call. Default scope is the current worktree; `project` covers every worktree, `session` only this session. '
      + 'Hits from the current session rank first, then by relevance (BM25 with a trigram pass and reciprocal rank fusion). Each hit names its '
      + 'source and chunk; snippets are bounded. Set `sort:"timeline"` for oldest-first order paged with `after`. Set `source` (a label or an '
      + 's<id> handle) with `queries:[""]` to read that source whole, in order, one page per call; its `More:` line gives the next offset.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        queries: {
          type: 'array',
          items: { type: 'string' },
          description: 'One or more search strings. Use [""] with `source` for an ordered read; [] with `source` for a source card.',
        },
        scope: {
          type: 'string',
          enum: ['session', 'worktree', 'project'],
          description: 'Search scope. Default "worktree".',
        },
        source: {
          type: 'string',
          description: 'Restrict to one source: its stored label, an s<id> handle from a pointer line, or a label prefix ending in "#".',
        },
        offset: { type: 'integer', description: '1-based hit offset for relevance order, or a byte offset for an ordered read.' },
        sort: { type: 'string', enum: ['relevance', 'timeline'], description: 'Default "relevance".' },
        after: { type: 'integer', description: 'Timeline cursor: epoch milliseconds; only rows after it are returned.' },
      },
      required: ['queries'],
    },
    output: textOutput(),
    timeoutMs: Math.min(cfg.toolTimeoutMs, 60000),
    isConcurrencySafe: true,
    execute(args, exec) {
      const project = projectOf(ctx, exec, cfg);
      const context = { sessionId: sessionIdOf(exec), worktree: project.worktree };
      return withProjectStore(ctx, exec, cfg, (store) => {
        const text = searchRequest(store, cfg, args ?? {}, context);
        // One row per search, kept out of the byte tables (lib/usage.js). It is
        // the only way to see whether replaced results were followed up.
        try {
          appendEvent(store, {
            sessionId: context.sessionId,
            worktree: project.worktree,
            agent: agentName(exec),
            kind: 'decision',
            tool: 'ctx_search',
            key: canonicalKey('ctx_search', queriesOf(args)),
            ok: true,
            bytes: byteLen(text),
            returnedBytes: byteLen(text),
            callId: typeof exec.callId === 'string' ? exec.callId : null,
          });
        } catch {
          /* a search must never fail because the journal did */
        }
        return { text };
      });
    },
  };
}