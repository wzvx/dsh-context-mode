/**
 * `tools/post-execute`: index an oversized tool result and replace the part the
 * model sees with whole matching chunks plus one search pointer.
 *
 * Nothing is dropped from the index: the full text (including a full bash spill
 * file, so DSH's tail truncation is recovered) is stored, chunked and
 * searchable. The hook fails open: on any error the original result stands.
 */

import { readFileSync } from 'node:fs';
import { chunkText, chunksHash } from '../chunk.js';
import { buildUnits } from '../units.js';
import { appendEvent } from '../journal.js';
import { handleLine, moreLine, replaceBudget, selectChunks } from '../select.js';
import { findUnreadDuplicate, insertSource, sourceHandle, toolSourceLabel } from '../store.js';
import { byteLen, firstLine } from '../util.js';
import { agentName, projectOf, sessionIdOf, withProjectStore } from '../tools/common.js';
import { readLastPrompt } from '../journal.js';

const MAX_SPILL_READ = 16777216;

/** Call ids whose result was replaced here; the result observer skips them. */
const replaced = new Map();

export function wasReplaced(callId) {
  return replaced.has(callId);
}

export function forgetReplaced(callId) {
  replaced.delete(callId);
}

function rememberReplaced(callId) {
  replaced.set(callId, true);
  if (replaced.size > 512) {
    const first = replaced.keys().next();
    if (!first.done) replaced.delete(first.value);
  }
}

/** Concatenate text blocks; null when any block is not text. */
function contentText(blocks) {
  if (!Array.isArray(blocks)) return null;
  const parts = [];
  for (const block of blocks) {
    if (block?.type !== 'text') return null;
    parts.push(String(block.text ?? ''));
  }
  return parts.join('');
}

function readWhole(path) {
  try {
    const text = readFileSync(path, 'utf8');
    return text.length > MAX_SPILL_READ ? text.slice(0, MAX_SPILL_READ) : text;
  } catch {
    return '';
  }
}

/** Full output from a bash/pwsh result's spill files, when present. */
function spillText(value) {
  if (!value || typeof value !== 'object') return '';
  const parts = [];
  const out = value.stdout?.spillPath;
  const err = value.stderr?.spillPath;
  if (typeof out === 'string' && out !== '') parts.push(readWhole(out));
  if (typeof err === 'string' && err !== '') parts.push(readWhole(err));
  return parts.filter((part) => part !== '').join('\n');
}

function firstString(args, keys) {
  for (const key of keys) {
    const value = args?.[key];
    if (typeof value === 'string' && value.trim() !== '') return value;
  }
  return '';
}

function intentOf(name, args) {
  const a = args ?? {};
  switch (name) {
    case 'read':
      return String(a.file_path ?? a.path ?? '');
    case 'bash':
    case 'fl_bash':
    case 'pwsh':
      return String(a.command ?? a.description ?? '');
    case 'grep':
      return `${String(a.pattern ?? '')} ${String(a.path ?? '')}`.trim();
    case 'glob':
      return String(a.pattern ?? '');
    case 'web_fetch':
      return String(a.url ?? '');
    case 'web_search':
      return Array.isArray(a.queries) ? a.queries.join(' ') : String(a.query ?? '');
    default:
      return firstString(a, ['description', 'command', 'query', 'prompt', 'pattern', 'url', 'path', 'file_path', 'source', 'text']) || name;
  }
}

function pathOf(name, args) {
  const a = args ?? {};
  const value = a.file_path ?? a.path;
  return name === 'read' || name === 'write' || name === 'edit' ? String(value ?? '') || null : null;
}

/** Words of the last prompt that the output holds but the intent does not name. */
function askedWords(intent, prompt, text) {
  if (prompt === '') return '';
  const intentWords = new Set(String(intent).toLowerCase().split(/\W+/).filter(Boolean));
  const lower = String(text).toLowerCase();
  const counts = new Map();
  for (const raw of String(prompt).split(/\s+/)) {
    const word = raw.replace(/[^\p{L}\p{N}_-]/gu, '').toLowerCase();
    if (word.length < 4 || intentWords.has(word)) continue;
    if (!lower.includes(word)) continue;
    counts.set(word, (counts.get(word) ?? 0) + 1);
  }
  return [...counts.entries()]
    .sort((a, b) => a[1] - b[1] || a[0].localeCompare(b[0]))
    .slice(0, 3)
    .map(([word]) => word)
    .join(' ');
}

/**
 * Build the post-execute listener.
 * @param {{ ctx: object, cfg: object, log: object }} deps
 */
export function buildReplaceHook({ ctx, cfg, log }) {
  return async function replace(exec, result, next) {
    try {
      if (cfg.replace !== true) return next();
      const name = String(exec?.name ?? '');
      if (name === '' || name.startsWith('ctx_') || cfg.exemptTools.includes(name)) return next();
      if (result?.isError === true) return next();
      if (exec.arguments && (exec.arguments.offset !== undefined || exec.arguments.limit !== undefined) && name === 'read') return next();
      const text = contentText(result?.content);
      if (text === null) return next();
      const full = spillText(result?.value);
      const body = byteLen(full) > byteLen(text) ? full : text;
      const fullBytes = byteLen(body);
      if (fullBytes <= cfg.replaceTriggerBytes) return next();
      if (fullBytes > cfg.replaceMaxIndexBytes) {
        log.debug(`replace skipped: ${name} output ${fullBytes} B over replaceMaxIndexBytes`);
        return next();
      }

      const intent = intentOf(name, exec.arguments);
      const callId = typeof exec.callId === 'string' ? exec.callId : '';
      const project = projectOf(ctx, exec, cfg);
      const sessionId = sessionIdOf(exec);
      const agent = agentName();

      const outcome = withProjectStore(ctx, exec, cfg, (store) => {
        const prompt = readLastPrompt(store, sessionId);
        const asked = askedWords(intent, prompt, body);
        const label = toolSourceLabel(name, firstLine(intent) || name, callId || '0');
        const chunks = chunkText(body, 'text', cfg.replaceChunkBytes);
        const unread = findUnreadDuplicate(store, chunksHash(chunks), project.worktree);
        const inserted = insertSource(store, {
          sessionId,
          worktree: project.worktree,
          agent,
          kind: 'content',
          label,
          chunks,
          units: buildUnits(body).slice(0, 20000),
          origin: 'replace',
          duplicateOf: unread?.id ?? null,
        });
        if (inserted.sourceId === 0) return null;
        const handle = sourceHandle(inserted.sourceId);
        const hline = handleLine(fullBytes, intent, handle, asked);
        const more = moreLine(intent, handle);
        const budget = replaceBudget(cfg.replaceReturnBytes, hline, more);
        const selected = selectChunks(store, chunks, {
          intent,
          budget,
          rankQuery: asked === '' ? undefined : asked,
        });
        let replacement = selected.more ? `${selected.text}\n${hline}` : selected.text;
        if (replacement === '') replacement = hline;
        appendEvent(store, {
          sessionId,
          worktree: project.worktree,
          agent,
          kind: 'index',
          tool: name,
          key: label,
          path: pathOf(name, exec.arguments),
          ok: true,
          bytes: fullBytes,
          sandboxBytes: fullBytes,
          returnedBytes: byteLen(replacement),
          callId: callId === '' ? null : callId,
        });
        return replacement;
      });

      const replacement = await outcome;
      if (replacement === null) return next();
      if (callId !== '') rememberReplaced(callId);
      return { kind: 'accept', content: [{ type: 'text', text: replacement }] };
    } catch (error) {
      log.warn(`replace failed open for ${exec?.name ?? 'tool'}: ${error?.message ?? error}`);
      return next();
    }
  };
}
