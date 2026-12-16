/**
 * `ctx_execute`: code mode.
 *
 * The model writes a short script; only what it prints comes back. Output that
 * does not fit the cap is indexed whole and reduced to whole chunks selected by
 * the stated intent, plus one ctx_search pointer for the rest.
 */

import { resolve } from 'node:path';
import { chunkText } from '../chunk.js';
import { buildUnits } from '../units.js';
import { insertSource, sourceHandle } from '../store.js';
import { appendEvent, canonicalKey } from '../journal.js';
import { moreLine, selectChunks } from '../select.js';
import { spawnFailureLine, runScript } from '../exec.js';
import { byteLen, capBytes, firstLine } from '../util.js';
import { agentName, fail, projectOf, sessionIdOf, textOutput, withProjectStore } from './common.js';

const SOURCE_LABEL_MAX_CHARS = 80;

function sourceLabel(code) {
  const chars = Array.from(`ctx_execute:${firstLine(code)}`);
  return chars.slice(0, SOURCE_LABEL_MAX_CHARS).join('');
}

/**
 * Build the `ctx_execute` tool definition.
 * @param {{ ctx: object, cfg: object, log: object }} deps
 */
export function buildExecuteTool({ ctx, cfg }) {
  return {
    name: 'ctx_execute',
    description:
      'Run a short script in a subprocess in the project directory and return only what it prints. Use it instead of reading or dumping '
      + 'large data: write code that counts, filters, sums or finds and print only the answer. Languages: shell, javascript, typescript, '
      + 'python, powershell (must exist on PATH). `file` puts an absolute path in the CTX_FILE environment variable for a large local file. '
      + '`intent` makes oversized output come back as the matching parts plus a ctx_search pointer (the full output is indexed). '
      + '`timeoutMs` defaults to and is capped by the plugin configuration; the whole process tree is killed on timeout.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        language: { type: 'string', description: 'shell | javascript | typescript | python | powershell.' },
        code: { type: 'string', description: 'The program to run. Print only the answer.' },
        file: { type: 'string', description: 'Optional local file path exposed to the script as CTX_FILE.' },
        intent: { type: 'string', description: 'What you need from a large output; drives which whole chunks come back.' },
        timeoutMs: { type: 'integer', description: 'Per-call timeout in milliseconds.' },
      },
      required: ['language', 'code'],
    },
    output: textOutput(),
    timeoutMs: cfg.toolTimeoutMs,
    isConcurrencySafe: false,
    async execute(args, exec) {
      if (typeof args?.language !== 'string' || args.language.trim() === '') fail('language must be a non-empty string.');
      if (typeof args?.code !== 'string' || args.code.trim() === '') fail('code must be a non-empty string.');
      const project = projectOf(ctx, exec, cfg);
      const sessionId = sessionIdOf(exec);
      const agent = agentName();
      const requested = Number.isFinite(args.timeoutMs) ? Math.floor(args.timeoutMs) : cfg.execTimeoutMs;
      const timeoutMs = Math.min(cfg.maxExecTimeoutMs, Math.max(1000, requested));
      let env;
      let filePath = null;
      if (typeof args.file === 'string' && args.file.trim() !== '') {
        filePath = resolve(project.cwd, args.file);
        env = { CTX_FILE: filePath };
      }

      let result;
      try {
        result = await runScript(ctx, {
          language: args.language,
          code: args.code,
          cwd: project.cwd,
          timeoutMs,
          signal: exec.signal,
          env,
          session: exec.agent?.session,
        });
      } catch (error) {
        fail(`${error?.message ?? error}`);
      }

      const journalBase = {
        sessionId,
        worktree: project.worktree,
        agent,
        tool: 'ctx_execute',
        key: canonicalKey('ctx_execute', args.code),
        path: filePath,
        callId: typeof exec.callId === 'string' ? exec.callId : null,
        ok: result.exitCode === 0,
        exitCode: result.exitCode,
      };

      if (result.timedOut) {
        const line = `Timed out after ${timeoutMs} ms. Fix: pass a longer timeoutMs, or narrow the work.`;
        await recordFailure(ctx, exec, cfg, journalBase, args.code, line);
        fail(line);
      }
      if (result.aborted) {
        await recordFailure(ctx, exec, cfg, journalBase, args.code, 'Cancelled.');
        fail('Cancelled.');
      }
      if (result.exitCode === null) {
        const line = spawnFailureLine(project.cwd);
        await recordFailure(ctx, exec, cfg, journalBase, args.code, line);
        fail(line);
      }

      const soft = languageSoft(result.exitCode, result.stderr, args.language);
      const isError = result.exitCode !== 0 && !soft;
      const combined = result.stdout + (result.exitCode !== 0 ? result.stderr : '');
      const fullBytes = byteLen(combined);
      const head = `exit ${result.exitCode} · ${fullBytes} B`;
      const intent = typeof args.intent === 'string' ? args.intent : '';
      const bare = result.exitCode === 0 && intent === '' && combined !== '';
      const direct = `${bare ? '' : `${head}\n`}${combined}`;
      const fits = byteLen(`${head}\n${combined}`) <= cfg.outputCap;

      return withProjectStore(ctx, exec, cfg, (store) => {
        let reply;
        if (intent === '' && fits) {
          reply = direct;
        } else {
          const label = sourceLabel(args.code);
          const chunks = chunkText(combined, 'text', cfg.maxChunkBytes);
          const inserted = insertSource(store, {
            sessionId,
            worktree: project.worktree,
            agent,
            kind: 'content',
            label,
            chunks,
            units: buildUnits(combined).slice(0, 20000),
            origin: 'exec',
          });
          const more = moreLine(intent, inserted.sourceId === 0 ? label : sourceHandle(inserted.sourceId));
          const budget = (fits ? cfg.outputCap : cfg.execPreviewBytes) - byteLen(head) - 2 - byteLen(more);
          const selected = inserted.sourceId === 0
            ? { text: capBytes(combined, Math.max(0, budget)), more: false }
            : selectChunks(store, chunks, { intent, budget: Math.max(0, budget) });
          reply = capBytes(`${head}\n${selected.text}${selected.more ? `\n${more}` : ''}`, cfg.outputCap);
        }
        appendEvent(store, {
          ...journalBase,
          kind: isError ? 'toolerr' : 'cmd',
          bytes: fullBytes,
          sandboxBytes: fullBytes,
          returnedBytes: byteLen(reply),
          body: null,
        });
        return { text: reply };
      });
    },
  };
}

function languageSoft(exitCode, stderr, language) {
  const family = String(language ?? '').toLowerCase();
  return (family === 'shell' || family === 'bash' || family === 'sh') && exitCode === 1 && stderr.trim() === '';
}

async function recordFailure(ctx, exec, cfg, base, code, line) {
  try {
    await withProjectStore(ctx, exec, cfg, (store) => {
      appendEvent(store, {
        ...base,
        kind: 'toolerr',
        bytes: byteLen(code),
        sandboxBytes: byteLen(code),
        returnedBytes: byteLen(line),
      });
    });
  } catch {
    /* journaling a failure must never replace it */
  }
}
