/**
 * Snippet extraction for one search hit.
 *
 * The snippet is built from whole lines of the stored chunk: the best-scoring
 * paragraph or fenced block, then its highest-scoring neighbors while the
 * budget allows. A fenced block keeps its opener and closer. Prose never
 * exceeds the prose cap; a fenced block may use the larger code cap. Only the
 * last resort (one line longer than the cap) clips inside a line, and even then
 * it cuts on a code-point boundary.
 */

import { byteLen } from './util.js';

const MAX_POSITIONS = 4096;

function linesOf(src) {
  const lines = [];
  let start = 0;
  for (let i = 0; i <= src.length; i += 1) {
    if (i === src.length || src[i] === '\n') {
      lines.push({ start, end: i, text: src.slice(start, i) });
      start = i + 1;
    }
  }
  return lines;
}

function fenceAt(text) {
  return /^ {0,3}(`{3,}|~{3,})/.exec(text);
}

function isFenceClose(text, opener) {
  const m = /^ {0,3}(`{3,}|~{3,})\s*$/.exec(text);
  return m !== null && m[1][0] === opener[1][0] && m[1].length >= opener[1].length;
}

/** Consecutive non-blank lines; a fence is one block including its closer. */
function detectBlocks(src, lines) {
  const blocks = [];
  let i = 0;
  while (i < lines.length) {
    if (lines[i].text.trim() === '') {
      i += 1;
      continue;
    }
    const opener = fenceAt(lines[i].text);
    if (opener !== null) {
      let j = i + 1;
      while (j < lines.length && !isFenceClose(lines[j].text, opener)) j += 1;
      const end = Math.min(j, lines.length - 1);
      blocks.push({ startLine: i, endLine: end, fence: true });
      i = end + 1;
      continue;
    }
    let j = i;
    while (j + 1 < lines.length && lines[j + 1].text.trim() !== '') j += 1;
    blocks.push({ startLine: i, endLine: j, fence: false });
    i = j + 1;
  }
  return blocks;
}

function normalizeTerms(terms) {
  const out = [];
  const seen = new Set();
  for (const raw of terms ?? []) {
    const term = String(raw ?? '').trim().toLowerCase();
    if (term.length < 2 || seen.has(term)) continue;
    seen.add(term);
    out.push(term);
  }
  return out;
}

function occurrenceCount(text, term) {
  const haystack = text.toLowerCase();
  let count = 0;
  let from = 0;
  while (count < MAX_POSITIONS) {
    const at = haystack.indexOf(term, from);
    if (at < 0) break;
    count += 1;
    from = at + term.length;
  }
  return count;
}

function scoreBlock(src, block, lines, terms) {
  let score = 0;
  const text = src.slice(lines[block.startLine].start, lines[block.endLine].end);
  for (const term of terms) {
    const count = occurrenceCount(text, term);
    if (count === 0) continue;
    const weight = /[^a-z0-9]/i.test(term) ? 2 : 1;
    score += weight * (block.fence ? 2 : 1) * Math.min(count, 20);
  }
  if (block.fence) score += 1;
  return score;
}

function blockText(src, lines, block, first, last) {
  const from = first ?? block.startLine;
  const to = last ?? block.endLine;
  return src.slice(lines[from].start, lines[to].end);
}

function clipLine(line, terms, budget) {
  if (byteLen(line) <= budget) return line;
  const lower = line.toLowerCase();
  let at = -1;
  for (const term of terms) {
    const found = lower.indexOf(term);
    if (found >= 0 && (at < 0 || found < at)) at = found;
  }
  if (at < 0) at = 0;
  let start = Math.max(0, at - Math.floor(budget / 4));
  let end = start + budget;
  while (start < line.length && byteLen(line.slice(start, end)) > budget) end -= 1;
  if (end <= start) return line.slice(start, start + 1);
  let piece = line.slice(start, end);
  const firstSpace = piece.indexOf(' ');
  if (start > 0 && firstSpace >= 0 && firstSpace < piece.length / 2) piece = piece.slice(firstSpace + 1);
  const lastSpace = piece.lastIndexOf(' ');
  if (end < line.length && lastSpace > piece.length / 2) piece = piece.slice(0, lastSpace);
  return `${start > 0 ? '…' : ''}${piece}${end < line.length ? '…' : ''}`;
}

function lineWindow(src, lines, block, terms, budget) {
  const count = block.endLine - block.startLine + 1;
  let bestLine = block.startLine;
  let bestScore = -1;
  for (let i = block.startLine; i <= block.endLine; i += 1) {
    let score = 0;
    for (const term of terms) score += occurrenceCount(lines[i].text, term);
    if (score > bestScore) {
      bestScore = score;
      bestLine = i;
    }
  }
  let first = bestLine;
  let last = bestLine;
  let used = byteLen(lines[bestLine].text);
  if (used > budget) return { text: clipLine(lines[bestLine].text, terms, budget), first, last };
  let growUp = true;
  while (first > block.startLine || last < block.endLine) {
    const upCandidate = first > block.startLine ? byteLen(lines[first - 1].text) + 1 : Infinity;
    const downCandidate = last < block.endLine ? byteLen(lines[last + 1].text) + 1 : Infinity;
    const goUp = growUp ? upCandidate <= downCandidate : upCandidate < downCandidate;
    growUp = !growUp;
    if (goUp) {
      if (used + upCandidate > budget) break;
      first -= 1;
      used += upCandidate;
    } else {
      if (used + downCandidate > budget) break;
      last += 1;
      used += downCandidate;
    }
  }
  return { text: blockText(src, lines, block, first, last), first, last };
}

/**
 * Build one snippet.
 * @param {string} text stored chunk text.
 * @param {string[]} terms query terms.
 * @param {number} maxBytes prose cap.
 * @param {number} codeMaxBytes fenced-block cap.
 * @returns {string}
 */
export function buildSnippet(text, terms, maxBytes = 800, codeMaxBytes = 2048) {
  const src = String(text ?? '').split('\r\n').join('\n');
  if (src === '') return '';
  const cap = Math.max(64, maxBytes);
  const codeCap = Math.max(cap, codeMaxBytes);
  const words = normalizeTerms(terms);
  const lines = linesOf(src);
  const blocks = detectBlocks(src, lines);
  if (blocks.length === 0) return '';
  const scored = blocks.map((block) => ({ block, score: scoreBlock(src, block, lines, words) }));
  let best = scored[0];
  for (const entry of scored) {
    if (entry.score > best.score) best = entry;
  }

  // A whole fitting block is the natural snippet.
  const bestText = blockText(src, lines, best.block);
  if (byteLen(bestText) <= (best.block.fence ? codeCap : cap)) return bestText;

  // Fenced block over its cap: keep opener and closer, window the body.
  if (best.block.fence && best.block.endLine - best.block.startLine >= 2) {
    const opener = lines[best.block.startLine].text;
    const closer = lines[best.block.endLine].text;
    const inner = { startLine: best.block.startLine + 1, endLine: best.block.endLine - 1, fence: false };
    const note = `[lines 1-${inner.endLine - inner.startLine + 1} of ${inner.endLine - inner.startLine + 1}]`;
    const room = codeCap - byteLen(opener) - byteLen(closer) - byteLen(note) - 3;
    if (room > 64) {
      const window = lineWindow(src, lines, inner, words, room);
      const total = inner.endLine - inner.startLine + 1;
      const noteText = `[lines ${window.first - inner.startLine + 1}-${window.last - inner.startLine + 1} of ${total}]`;
      return `${opener}\n${window.text}\n${noteText}\n${closer}`;
    }
  }

  // Prose over the cap: the best contiguous run of whole lines.
  const window = lineWindow(src, lines, best.block, words, cap);
  return window.text;
}

/** Snippet with a per-hit cap, used by the relevance reply. */
export function highlight(text, terms, maxBytes = 800, codeMaxBytes = 2048) {
  return buildSnippet(text, terms, maxBytes, codeMaxBytes);
}