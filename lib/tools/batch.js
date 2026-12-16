/**
 * `ctx_batch`: run several shell commands, index their combined output, and
 * answer several queries over it in one call.
 */

import { chunkText } from '../chunk.js';
import { rankTexts } from '../fts.js';
import { insertSource, nextLabelSerial } from '../store.js';
import { appendEvent, canonicalKey } from '../journal.js';
import { runShell } from '../exec.js';
import { byteLen, capBytes } from '../util.js';
import { agentName, fail, projectOf, sessionIdOf, textOutput, withProjectStore } from './common.js';

const BLOCK_SEP = '\n\n';

function querySection(store, chunks, query, share, seen) {
  const scores = rankTexts(store, chunks.map((chunk) => chunk.text), query, 'any');
  const order = chunks.map((_, index) => index).sort((a, b) => (scores[b] - scores[a]) || (chunks[b].ord - chunks[a].ord));
  const picked = [];
  let used = 0;
  let skipped = false;
  for (const index of order) {
    if (scores[index] <= 0) continue;
    if (seen.has(chunks[index].ord)) continue;
    const cost = chunks[index].bytes + (picked.length > 0 ? 1 : 0);
    if (used + cost > share) {
      skipped = true;
      continue;
    }
    seen.add(chunks[index].ord);
    picked.push(index);
    used += cost;
  }
  picked.sort((a, b) => chunks[a].ord - chunks[b].ord);
  return {
    text: picked.length === 0 ? 'No hits.' : picked.map((index) => chunks[index].text).join('\n'),
    skipped,
  };
}

/**
 * Build the `ctx_batch` tool definition.
 * @param {{ ctx: object, cfg: object, log: object }} deps
 */
export function buildBatchTool({ ctx, cfg }) {
  return {
    name: 'ctx_batch',
    description:
      'Run several shell commands in order, index their combined output, and answer several search queries over it in one call. Use it to '
      + 'collect facts from more than one command at once (for example test results plus recent commits) when you need specific answers rather '
      + 'than the full text. Returns one section per query, deduplicated, plus a ctx_search footer for anything left out.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        commands: { type: 'array', items: { type: 'string' }, description: 'Shell commands, run in order in the session directory.' },
        queries: { type: 'array', items: { type: 'string' }, description: 'Search queries over the combined output.' },
      },
      required: ['commands', 'queries'],
    },
    output: textOutput(),
    timeoutMs: cfg.toolTimeoutMs,
    isConcurrencySafe: false,
    async execute(args, exec) {
      const commands = Array.isArray(args?.commands) ? args.commands.map((c) => String(c)) : [];
      const queries = Array.isArray(args?.queries) ? args.queries.map((q) => String(q)) : [];
      if (commands.length === 0) fail('commands must not be empty.');
      if (queries.length === 0) fail('queries must not be empty.');
      const project = projectOf(ctx, exec, cfg);
      const sessionId = sessionIdOf(exec);
      const agent = agentName();

      const blocks = [];
      let sandboxBytes = 0;
      let lastExit = 0;
      let cause = '';
      for (const command of commands) {
        let result;
        try {
          result = await runShell(ctx, command, {
            cwd: project.cwd,
            timeoutMs: cfg.execTimeoutMs,
            signal: exec.signal,
            session: exec.agent?.session,
          });
        } catch (error) {
          cause = `could not run ${JSON.stringify(command)}: ${error?.message ?? error}`;
          break;
        }
        if (result.timedOut) {
          cause = `timed out after ${cfg.execTimeoutMs} ms on ${JSON.stringify(command)}`;
          blocks.push(`$ ${command}\n${result.stdout}${result.stderr}`);
          sandboxBytes += byteLen(result.stdout) + byteLen(result.stderr);
          break;
        }
        if (result.aborted) {
          cause = 'Cancelled.';
          break;
        }
        lastExit = result.exitCode ?? 1;
        const body = result.stdout + (result.exitCode === 0 ? '' : result.stderr);
        blocks.push(`$ ${command}\n${body}`);
        sandboxBytes += byteLen(result.stdout) + byteLen(result.stderr);
      }

      const combined = blocks.join(BLOCK_SEP);
      const fullBytes = byteLen(combined);
      const reply = withProjectStore(ctx, exec, cfg, (store) => {
        const chunks = chunkText(combined, 'text', cfg.maxChunkBytes);
        const label = `ctx_batch:0:${nextLabelSerial(store, sessionId, 'ctx_batch:0:')}`;
        const inserted = insertSource(store, {
          sessionId,
          worktree: project.worktree,
          agent,
          kind: 'content',
          label,
          chunks,
          units: [],
          origin: 'batch',
        });
        const footer = `more: ctx_search({queries:${JSON.stringify(queries)}, source:${JSON.stringify(label)}})`;
        const fixed = (cause === '' ? 0 : byteLen(cause) + 1) + (lastExit === 0 ? 0 : 12) + byteLen(footer) + 2;
        const share = Math.max(200, Math.floor((cfg.outputCap - fixed) / queries.length));
        const seen = new Set();
        const sections = [];
        let skipped = false;
        for (const query of queries) {
          const section = inserted.sourceId === 0
            ? { text: 'No hits.', skipped: false }
            : querySection(store, chunks, query, share, seen);
          skipped = skipped || section.skipped;
          sections.push(`## ${query}\n${section.text}`);
        }
        const head = [];
        if (lastExit !== 0) head.push(`exit ${lastExit}`);
        if (cause !== '') head.push(cause);
        const lines = [...head, ...sections];
        if (skipped || inserted.sourceId !== 0) lines.push(footer);
        const text = capBytes(lines.join('\n'), cfg.outputCap);
        appendEvent(store, {
          sessionId,
          worktree: project.worktree,
          agent,
          kind: cause === '' ? 'cmd' : 'toolerr',
          tool: 'ctx_batch',
          key: canonicalKey('ctx_batch', commands.join('\n')),
          path: null,
          ok: cause === '' && lastExit === 0,
          exitCode: lastExit,
          bytes: fullBytes,
          sandboxBytes,
          returnedBytes: byteLen(text),
          batchSize: commands.length,
          callId: typeof exec.callId === 'string' ? exec.callId : null,
        });
        return { text };
      });
      return reply;
    },
  };
}
