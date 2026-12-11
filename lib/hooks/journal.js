/**
 * Journal observers: prompts, edits and command outcomes become durable rows.
 *
 * `tools/result` arrives after `tools/post-execute`, so a result this plugin
 * already indexed is skipped here (the replace hook wrote its own row with the
 * real produced size).
 */

import { appendEvent, canonicalKey } from '../journal.js';
import { wasReplaced, forgetReplaced } from './replace.js';
import { byteLen, capBytes } from '../util.js';
import { agentName, sessionIdOf, withProjectStore } from '../tools/common.js';
import { projectOf } from '../tools/common.js';

const EDIT_TOOLS = new Set(['write', 'edit', 'str_replace_editor', 'apply_patch']);
const SHELL_TOOLS = new Set(['bash', 'fl_bash', 'pwsh', 'powershell']);
const PROMPT_BODY_CAP = 8192;

function contentText(blocks) {
  if (!Array.isArray(blocks)) return null;
  const parts = [];
  for (const block of blocks) {
    if (block?.type !== 'text') return null;
    parts.push(String(block.text ?? ''));
  }
  return parts.join('');
}

function argsText(args) {
  try {
    return JSON.stringify(args ?? {}).slice(0, 200);
  } catch {
    return '';
  }
}

/**
 * Build the journal listeners and the per-session turn map.
 * @param {{ ctx: object, cfg: object, log: object }} deps
 */
export function buildJournalHooks({ ctx, cfg, log }) {
  const turns = new Map();

  async function onClaimed(payload) {
    try {
      const agent = payload?.agent;
      if (agent === undefined) return;
      const sessionId = sessionIdOf({ agent });
      turns.set(sessionId, Number(payload.turn ?? turns.get(sessionId) ?? 0));
      const message = payload.message;
      if (message?.source?.kind !== 'user') return;
      const text = contentText(message.content);
      if (text === null || text === '') return;
      const project = projectOf(ctx, { agent, signal: undefined }, cfg);
      await withProjectStore(ctx, { agent }, cfg, (store) => {
        appendEvent(store, {
          sessionId,
          worktree: project.worktree,
          agent: agentName(),
          kind: 'prompt',
          body: capBytes(text, PROMPT_BODY_CAP),
          turn: Number(payload.turn ?? 0),
          bytes: byteLen(text),
          sandboxBytes: 0,
          returnedBytes: 0,
        });
      });
    } catch (error) {
      log.warn(`prompt journal failed: ${error?.message ?? error}`);
    }
  }

  async function onResult(exec, result) {
    try {
      const name = String(exec?.name ?? '');
      if (name === '' || name.startsWith('ctx_')) return;
      const callId = typeof exec.callId === 'string' ? exec.callId : '';
      if (callId !== '' && wasReplaced(callId)) {
        forgetReplaced(callId);
        return;
      }
      const text = contentText(result?.content);
      if (text === null) return;
      const args = exec.arguments ?? {};
      const isError = result?.isError === true;
      let kind = null;
      let key = null;
      let path = null;
      if (EDIT_TOOLS.has(name)) {
        kind = 'edit';
        path = String(args.file_path ?? args.path ?? '') || null;
        key = path;
      } else if (SHELL_TOOLS.has(name)) {
        kind = isError ? 'toolerr' : 'cmd';
        key = canonicalKey(name, String(args.command ?? ''));
      } else if (isError) {
        kind = 'toolerr';
        key = `${name}:${argsText(args)}`;
      } else {
        return;
      }
      const sessionId = sessionIdOf(exec);
      const project = projectOf(ctx, exec, cfg);
      const bytes = byteLen(text);
      await withProjectStore(ctx, exec, cfg, (store) => {
        appendEvent(store, {
          sessionId,
          worktree: project.worktree,
          agent: agentName(),
          kind,
          tool: name,
          key,
          path,
          ok: !isError,
          exitCode: isError ? 1 : 0,
          bytes,
          sandboxBytes: bytes,
          returnedBytes: bytes,
          turn: turns.get(sessionId) ?? 0,
          callId: callId === '' ? null : callId,
          body: null,
        });
      });
    } catch (error) {
      log.warn(`result journal failed: ${error?.message ?? error}`);
    }
  }

  return { onClaimed, onResult, turns };
}