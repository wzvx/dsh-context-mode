/**
 * Whole-chunk selection for oversized output.
 *
 * Reduction is selection, never truncation: chunks are ranked by BM25 against
 * the tool intent (plus the last prompt's words, matched by any word), taken
 * whole while they fit the budget, then emitted in reading order. A chunk that
 * does not fit is skipped so a smaller one still can.
 */

import { byteLen } from './util.js';
import { rankTexts } from './fts.js';

export const ECHO_MAX_BYTES = 256;
const SEP_BYTES = 1;

/** The pointer line a reply appends when content was left out. */
export function moreLine(intent, label) {
  const source = label === undefined || label === null ? '' : `, source:${JSON.stringify(label)}`;
  const query = byteLen(intent) > ECHO_MAX_BYTES ? '"..."' : JSON.stringify(String(intent ?? ''));
  return `ctx_search({queries:[${query}]${source}})`;
}

/** The one-line replacement pointer: size, search call, ordered-read escape. */
export function handleLine(bytes, intent, handle, asked = '') {
  const queries = asked === '' ? [intent] : [intent, asked];
  return `Cut, ${bytes} B: ctx_search({queries:[${queries.map((q) => JSON.stringify(String(q ?? ''))).join(',')}], source:${JSON.stringify(handle)}}); queries:[""] in order`;
}

/** Budget for selected content, after the handle line and the more line are reserved. */
export function replaceBudget(returnBytes, handleLineText, more) {
  return Math.max(0, returnBytes + byteLen(`\n${more}`) - 1 - byteLen(handleLineText));
}

/**
 * Pick whole chunks within a byte budget.
 * @param {import('./db.js').Store} store
 * @param {{ text: string, bytes: number, ord: number }[]} chunks
 * @param {{ intent?: string, budget: number, rankQuery?: string }} options
 * @returns {{ text: string, more: boolean, picked: number[] }}
 */
export function selectChunks(store, chunks, options) {
  const intent = String(options.intent ?? '');
  const budget = Math.max(0, options.budget);
  if (chunks.length === 0) return { text: '', more: false, picked: [] };
  const rankQuery = options.rankQuery !== undefined && options.rankQuery !== ''
    ? options.rankQuery
    : undefined;
  const scores = rankTexts(store, chunks.map((chunk) => chunk.text), rankQuery ?? intent, rankQuery ? 'any' : 'all');
  const order = chunks.map((_, index) => index).sort((a, b) => (scores[b] - scores[a]) || (chunks[b].ord - chunks[a].ord));
  const picked = [];
  let used = 0;
  let skipped = false;
  for (const index of order) {
    const cost = chunks[index].bytes + (picked.length > 0 ? SEP_BYTES : 0);
    if (used + cost > budget) {
      skipped = true;
      continue;
    }
    picked.push(index);
    used += cost;
  }
  picked.sort((a, b) => chunks[a].ord - chunks[b].ord);
  return {
    text: picked.map((index) => chunks[index].text).join('\n'),
    more: skipped,
    picked,
  };
}