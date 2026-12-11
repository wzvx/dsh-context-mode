/**
 * Line units for post-compaction recall.
 *
 * One FTS row per non-blank line. A unit body keeps the nearest earlier lines
 * with a smaller indent (its indentation ancestors) prepended, so a recalled
 * line carries the block it belongs to. Bounds: one unit is at most
 * RECALL_BUDGET_BYTES, and all ancestor copies together are at most
 * UNITS_ANCESTOR_FACTOR times the source; the line itself is always whole.
 */

import { byteLen } from './util.js';

export const RECALL_BUDGET_BYTES = 2048;
export const UNITS_ANCESTOR_FACTOR = 8;
const MAX_ANCESTOR_DEPTH = 64;

function indentOf(line) {
  let n = 0;
  for (const ch of line) {
    if (ch === ' ' || ch === '\t') n += 1;
    else break;
  }
  return n;
}

/**
 * @param {string} text source text.
 * @returns {{ ord: number, body: string }[]} units in line order.
 */
export function buildUnits(text) {
  const src = String(text ?? '').split('\r\n').join('\n');
  const lines = src.split('\n');
  const total = byteLen(src);
  const ancestorCap = total * UNITS_ANCESTOR_FACTOR;
  let ancestorUsed = 0;
  const stack = [];
  const out = [];

  for (let ord = 0; ord < lines.length; ord += 1) {
    const line = lines[ord];
    if (line.trim() === '') continue;
    const indent = indentOf(line);
    while (stack.length > 0 && stack[stack.length - 1].indent >= indent) stack.pop();
    let body = line;
    let added = 0;
    for (let i = stack.length - 1; i >= 0; i -= 1) {
      const ancestor = stack[i];
      const candidate = `${ancestor.text}\n${body}`;
      const cost = byteLen(ancestor.text) + 1;
      if (byteLen(candidate) > RECALL_BUDGET_BYTES) break;
      if (ancestorUsed + added + cost > ancestorCap) break;
      body = candidate;
      added += cost;
    }
    ancestorUsed += added;
    out.push({ ord, body });
    if (stack.length >= MAX_ANCESTOR_DEPTH) stack.shift();
    stack.push({ indent, text: line });
  }
  return out;
}