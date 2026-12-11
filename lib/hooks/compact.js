/**
 * Compaction continuity and prompt-match recall.
 *
 * DSH compaction replaces conversation nodes with a summary. This hook puts the
 * session's durable facts back in front of the model as one bounded injected
 * message, and — on the first prompt after a compaction — a bounded recall
 * block of the journal rows that match that prompt.
 *
 * Injection is `agent.inject`, which is durable (logged as an inbox splice) and
 * does not wake the driver; it is never a system-prompt rewrite, so the cached
 * prompt prefix is untouched.
 */

import { randomUUID } from 'node:crypto';
import { withStore } from '../db.js';
import { hasSessionRows } from '../journal.js';
import { resolveProject } from '../project.js';
import { renderRecall, renderStateBlock } from '../state.js';
import { byteLen, capBytes } from '../util.js';

const RESUME_HINT = 'This session may have run before. Call ctx_resume for a summary of what happened.';

/** A plain user-role message with this plugin's own producer kind. */
export function injectedUserMessage(text) {
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text: capBytes(text, 16384) }],
    source: { kind: 'context-mode' },
  };
}

function contentText(blocks) {
  if (!Array.isArray(blocks)) return '';
  const parts = [];
  for (const block of blocks) {
    if (block?.type === 'text') parts.push(String(block.text ?? ''));
  }
  return parts.join('');
}

/**
 * Build the compaction listeners.
 * @param {{ ctx: object, cfg: object, log: object }} deps
 */
export function buildCompactionHooks({ ctx, cfg, log }) {
  const agents = () => {
    try {
      return ctx.get?.('agents');
    } catch {
      return undefined;
    }
  };
  const sessionDir = (session) => {
    try {
      return String(ctx.workingDirectory.get(session));
    } catch {
      return process.cwd();
    }
  };

  async function onSessionEvent(session, event) {
    if (cfg.autoStateAfterCompaction !== true) return;
    if (event?.type !== 'compaction/end') return;
    if (event.data?.error !== undefined) return;
    try {
      const agent = agents()?.get(session.id);
      if (agent === undefined) return;
      const project = resolveProject(sessionDir(session), cfg.dataDir);
      const block = await withStore(project, (store) => {
        const token = String(event.data?.compactionId ?? event.seq);
        const key = `compact-state:${session.id}`;
        if (store.getMeta(key) === token) return '';
        store.withWrite(() => {
          store.setMeta(key, token);
          store.setMeta(`compacted-seq:${session.id}`, String(event.seq));
          store.setMeta(`recall-turn:${session.id}`, '');
        });
        return renderStateBlock(store, cfg, session.id, { extras: true });
      });
      if (block === '') return;
      agent.inject(injectedUserMessage(block));
      log.info(`state block injected after compaction (${byteLen(block)} B)`);
    } catch (error) {
      log.warn(`post-compaction state injection failed: ${error?.message ?? error}`);
    }
  }

  async function onAgentCreated(payload) {
    if (cfg.resumeHint !== true) return;
    if (payload?.source !== 'resume') return;
    try {
      const agent = payload.agent;
      if (agent === undefined) return;
      const sessionId = agent.id;
      const project = resolveProject(sessionDir(agent.session), cfg.dataDir);
      const hint = await withStore(project, (store) => {
        const key = `resume-hint:${sessionId}`;
        if (store.getMeta(key) === '1') return false;
        if (!hasSessionRows(store, sessionId)) return false;
        store.withWrite(() => store.setMeta(key, '1'));
        return true;
      });
      if (hint) agent.inject(injectedUserMessage(RESUME_HINT));
    } catch (error) {
      log.warn(`resume hint failed: ${error?.message ?? error}`);
    }
  }

  async function onClaimed(payload) {
    if (cfg.autoRecall !== true) return;
    try {
      const message = payload?.message;
      if (message?.source?.kind !== 'user') return;
      const agent = payload.agent;
      if (agent === undefined) return;
      const text = contentText(message.content);
      if (text === '') return;
      const sessionId = agent.id;
      const project = resolveProject(sessionDir(agent.session), cfg.dataDir);
      const block = await withStore(project, (store) => {
        if (store.getMeta(`compacted-seq:${sessionId}`) === undefined) return '';
        const turnKey = `recall-turn:${sessionId}`;
        if (store.getMeta(turnKey) === String(payload.turn ?? 0)) return '';
        let seen = [];
        try {
          seen = JSON.parse(store.getMeta(`recall-seen:${sessionId}`) ?? '[]');
        } catch {
          seen = [];
        }
        const result = renderRecall(store, cfg, sessionId, project.worktree, text, new Set(seen));
        if (result.text === '') return '';
        store.withWrite(() => {
          store.setMeta(turnKey, String(payload.turn ?? 0));
          store.setMeta(`recall-seen:${sessionId}`, JSON.stringify([...seen, ...result.seqs].slice(-500)));
        });
        return result.text;
      });
      if (block === '') return;
      agent.inject(injectedUserMessage(block));
      log.info(`recall block injected (${byteLen(block)} B)`);
    } catch (error) {
      log.warn(`prompt recall failed: ${error?.message ?? error}`);
    }
  }

  return { onSessionEvent, onAgentCreated, onClaimed };
}