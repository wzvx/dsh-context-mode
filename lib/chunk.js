/**
 * Text chunking.
 *
 * A chunk is a byte-bounded, reading-ordered piece of one source. Nothing is
 * filtered and no regex rewrites the text; the only lossy operation is cutting
 * at a byte cap, and that cut never splits a code point.
 *
 * Markdown keeps a heading path as the chunk title, never crosses a heading,
 * and keeps a fenced block whole while it fits; an oversized fence becomes
 * several smaller valid fenced blocks. Plain text splits on blank lines and
 * never spans two of them.
 */

import { createHash } from 'node:crypto';
import { byteLen, stripBom } from './util.js';

export const MAX_CHUNK_BYTES = 4096;

/**
 * Stable fingerprint of the stored chunk texts (one source = one hash).
 * Used to notice when a tool re-produces content the index already holds.
 * @param {{ text?: string }[]} chunks
 * @returns {string} sha256 hex digest
 */
export function chunksHash(chunks) {
  const parts = (chunks ?? []).map((chunk) => String(chunk?.text ?? ''));
  return createHash('sha256').update(parts.join('\u0000')).digest('hex');
}

/**
 * @typedef {{ ord: number, text: string, bytes: number, title: string }} Chunk
 * @typedef {{ start: number, end: number, heading?: { level: number, text: string }, fence?: { char: string, len: number, opener: string, unclosed?: boolean } }} Block
 */

/**
 * Split a text into whole chunks.
 * @param {string} text source text.
 * @param {'md'|'text'} kind markdown keeps heading/fence structure.
 * @param {number} [maxBytes] chunk cap, clamped to [4, 4096].
 * @returns {Chunk[]}
 */
export function chunkText(text, kind = 'text', maxBytes = MAX_CHUNK_BYTES) {
  let src = String(text ?? '');
  src = src.split('\r\n').join('\n');
  src = stripBom(src);
  if (src === '') return [];
  const cap = Math.max(4, Math.min(MAX_CHUNK_BYTES, Math.floor(Number(maxBytes) || MAX_CHUNK_BYTES)));
  const lineCut = cap < MAX_CHUNK_BYTES;
  const blocks = lineBlocks(src, kind === 'md');
  const out = [];
  if (kind === 'md') mdChunks(src, blocks, cap, lineCut, out);
  else merge(src, blocks, cap, lineCut, false, '', out);
  return out;
}

/** Every line with its source span; `end` excludes the newline. */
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

function fenceOf(line) {
  const m = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
  if (m === null) return null;
  return { char: m[1][0], len: m[1].length };
}

function closesFence(line, fence) {
  const t = line.trim();
  if (t.length < fence.len) return false;
  for (const ch of t) if (ch !== fence.char) return false;
  return true;
}

function headingOf(line) {
  const m = /^ {0,3}(#{1,6})(?:[ \t]+(.*))?$/.exec(line);
  if (m === null) return null;
  const text = (m[2] ?? '').replace(/[ \t]+#+[ \t]*$/, '').trim();
  return { level: m[1].length, text };
}

/**
 * One block scanner: blank lines separate blocks; in Markdown a heading is its
 * own block, a fence runs opener through closer, and a table run is one block.
 * @returns {Block[]}
 */
function lineBlocks(src, md) {
  const out = [];
  let blockStart = null;
  let lastEnd = 0;
  let fence = null;
  let table = false;

  const close = () => {
    if (blockStart !== null) {
      out.push({ start: blockStart, end: lastEnd });
      blockStart = null;
    }
    table = false;
  };

  for (const line of linesOf(src)) {
    const blank = line.text.trim() === '';
    if (fence !== null) {
      lastEnd = line.end;
      if (closesFence(line.text, fence)) {
        out.push({ start: blockStart, end: line.end, fence });
        blockStart = null;
        fence = null;
      }
      continue;
    }
    if (blank) {
      close();
      continue;
    }
    if (md) {
      const heading = headingOf(line.text);
      if (heading !== null) {
        close();
        out.push({ start: line.start, end: line.end, heading });
        lastEnd = line.end;
        continue;
      }
      const f = fenceOf(line.text);
      if (f !== null) {
        close();
        blockStart = line.start;
        lastEnd = line.end;
        fence = { ...f, opener: line.text };
        continue;
      }
      const isTable = line.text.includes('|');
      if (isTable) {
        if (!table) {
          close();
          blockStart = line.start;
          table = true;
        }
        lastEnd = line.end;
        continue;
      }
      if (table) close();
    }
    if (blockStart === null) blockStart = line.start;
    lastEnd = line.end;
  }
  if (blockStart !== null) {
    if (fence !== null) out.push({ start: blockStart, end: lastEnd, fence: { ...fence, unclosed: true } });
    else out.push({ start: blockStart, end: lastEnd });
  }
  return out;
}

function pushChunk(text, title, out) {
  const body = text;
  out.push({ ord: out.length, text: body, bytes: byteLen(body), title: title ?? '' });
}

/** Longest prefix of `[start,end)` that fits `cap`, never splitting a surrogate pair. */
function cutPoint(src, start, end, cap) {
  let used = 0;
  let i = start;
  while (i < end) {
    const cp = src.codePointAt(i);
    const ch = String.fromCodePoint(cp);
    const bytes = Buffer.byteLength(ch, 'utf8');
    if (used + bytes > cap) break;
    used += bytes;
    i += ch.length;
  }
  return i;
}

function nextCharEnd(src, i) {
  const cp = src.codePointAt(i);
  return i + (cp !== undefined && cp > 0xffff ? 2 : 1);
}

/**
 * Cut one span into chunks of at most `cap` bytes; the only place text is cut.
 */
function cutRange(src, start, end, cap, lineCut, title, out) {
  let pos = start;
  while (pos < end) {
    if (byteLen(src.slice(pos, end)) <= cap) {
      pushChunk(src.slice(pos, end), title, out);
      return;
    }
    let cut = cutPoint(src, pos, end, cap);
    let next = cut;
    if (lineCut) {
      const nl = src.lastIndexOf('\n', cut - 1);
      if (nl > pos) {
        cut = nl;
        next = cut + 1;
      } else {
        const nl2 = src.indexOf('\n', pos);
        const lineEnd = nl2 < 0 || nl2 > end ? end : nl2;
        if (byteLen(src.slice(pos, lineEnd)) <= MAX_CHUNK_BYTES) {
          cut = lineEnd;
          next = cut + 1;
        } else {
          cut = cutPoint(src, pos, end, MAX_CHUNK_BYTES);
          next = cut;
        }
      }
    }
    if (cut <= pos) {
      cut = nextCharEnd(src, pos);
      next = cut;
    }
    pushChunk(src.slice(pos, cut), title, out);
    pos = next;
  }
}

/**
 * Greedily pack blocks into chunks. `join` keeps the source text between blocks
 * (Markdown sections); a text chunk never spans two blank-line blocks.
 */
function merge(src, blocks, cap, lineCut, join, title, out) {
  if (blocks.length === 0) return;
  if (!join) {
    for (const block of blocks) cutRange(src, block.start, block.end, cap, lineCut, title, out);
    return;
  }
  let first = 0;
  while (first < blocks.length) {
    let last = first;
    let used = byteLen(src.slice(blocks[first].start, blocks[first].end));
    if (used > cap) {
      cutRange(src, blocks[first].start, blocks[first].end, cap, lineCut, title, out);
      first += 1;
      continue;
    }
    while (last + 1 < blocks.length) {
      const next = blocks[last + 1];
      const delta = byteLen(src.slice(blocks[last].end, next.end));
      if (used + delta > cap) break;
      used += delta;
      last += 1;
    }
    pushChunk(src.slice(blocks[first].start, blocks[last].end), title, out);
    first = last + 1;
  }
}

/**
 * Split an oversized fence into valid fenced pieces, each capped. Returns null
 * when the fence cannot be split usefully (the caller cuts it as ordinary text).
 */
function fencePieces(src, block, cap, lineCut, title) {
  const openerEnd = src.indexOf('\n', block.start);
  if (openerEnd < 0 || openerEnd >= block.end) return null;
  const opener = src.slice(block.start, openerEnd);
  let closerStart;
  let closer;
  if (block.fence?.unclosed) {
    closer = opener;
    closerStart = block.end;
  } else {
    closerStart = src.lastIndexOf('\n', block.end - 1) + 1;
    if (closerStart <= openerEnd) return null;
    closer = src.slice(closerStart, block.end);
  }
  const innerStart = openerEnd + 1;
  const innerEnd = block.fence?.unclosed ? block.end : Math.max(innerStart, closerStart - 1);
  const inner = src.slice(innerStart, innerEnd);
  if (inner.trim() === '') return null;
  const room = cap - byteLen(opener) - byteLen(closer) - 2;
  if (room < 16) return null;
  const pieces = [];
  merge(inner, lineBlocks(inner, false), room, lineCut, true, title, pieces);
  if (pieces.length === 0) return null;
  return pieces.map((piece) => `${opener}\n${piece.text}\n${closer}`);
}

/** Markdown: heading stack titles, section-local chunks, fence preservation. */
function mdChunks(src, blocks, cap, lineCut, out) {
  let stack = [];
  let pending = [];
  let title = '';
  const flush = () => {
    if (pending.length > 0) {
      merge(src, pending, cap, lineCut, true, title, out);
      pending = [];
    }
  };
  for (const block of blocks) {
    if (block.heading !== undefined) {
      flush();
      while (stack.length > 0 && stack[stack.length - 1].level >= block.heading.level) stack.pop();
      stack.push({ level: block.heading.level, text: block.heading.text });
      title = stack.map((entry) => entry.text).join(' > ');
      pending = [block];
      continue;
    }
    if (block.fence !== undefined) {
      const text = src.slice(block.start, block.end);
      if (byteLen(text) <= cap) {
        pending.push(block);
        continue;
      }
      flush();
      const pieces = fencePieces(src, block, cap, lineCut, title);
      if (pieces === null) {
        merge(src, [block], cap, lineCut, false, title, out);
      } else {
        for (const piece of pieces) pushChunk(piece, title, out);
      }
      continue;
    }
    pending.push(block);
  }
  flush();
}
