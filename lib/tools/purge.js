/**
 * `ctx_purge`: delete one session's journal, one source, or the whole project
 * index. Destructive and irreversible, so exactly one scope per call.
 */

import { deleteSources, pickSource, purgeProject, purgeSession } from '../store.js';
import { fail, sessionIdOf, textOutput, withProjectStore } from './common.js';

/**
 * Build the `ctx_purge` tool definition.
 * @param {{ ctx: object, cfg: object, log: object }} deps
 */
export function buildPurgeTool({ ctx, cfg }) {
  return {
    name: 'ctx_purge',
    description:
      'Delete stored data for this project: one session\'s journal (`session`), one indexed source (`source`, a label or s<id> handle), '
      + 'or everything (`project: true`). This cannot be undone; use it only when the user asks to forget or reset data.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        session: { type: 'string', description: 'Session id whose journal rows are deleted. An empty string means this session.' },
        source: { type: 'string', description: 'Stored source label or s<id> handle to delete.' },
        project: { type: 'boolean', description: 'Delete every source, chunk and journal row for this project.' },
      },
    },
    output: textOutput(),
    timeoutMs: Math.min(cfg.toolTimeoutMs, 60000),
    isConcurrencySafe: false,
    execute(args, exec) {
      const scopes = [];
      if (typeof args?.session === 'string') scopes.push('session');
      if (typeof args?.source === 'string') scopes.push('source');
      if (args?.project === true) scopes.push('project');
      if (scopes.length === 0) fail('ctx_purge: pick one scope — session, source, or project.');
      if (scopes.length > 1) fail('ctx_purge: pick only one scope — session, source, or project.');
      const scope = scopes[0];
      return withProjectStore(ctx, exec, cfg, (store) => {
        let deleted = 0;
        if (scope === 'session') {
          const given = String(args.session ?? '').trim();
          const sessionId = given === '' ? sessionIdOf(exec) : given;
          deleted = purgeSession(store, sessionId);
        } else if (scope === 'source') {
          const pick = pickSource(store, String(args.source), false);
          if (pick.id === null) fail(`ctx_purge: no stored source named ${JSON.stringify(args.source)}.`);
          deleted = deleteSources(store, { label: pick.label });
        } else {
          deleted = purgeProject(store);
        }
        return { text: `ctx_purge: deleted ${deleted} rows (scope: ${scope}). This cannot be undone.` };
      });
    },
  };
}