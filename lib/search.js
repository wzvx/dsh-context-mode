/**
 * `ctx_search` orchestration: scope, ranking, snippets, paging and the exact
 * reply text the model sees.
 *
 * Four reply shapes: relevance hits, a source card (`queries: []` with a
 * source), an ordered read (`queries: [""]` with a source, byte cursor), and a
 * timeline (`sort: "timeline"`, epoch-ms `after` cursor).
 */

import { countSources, searchQuery, searchTerms, timelineRows } from './fts.js';
import { highlight } from './snippet.js';
import { markSourcesAccessed, pickSource, sourceHandle, sourceText, listSources } from './store.js';
import { byteLen, capBytes } from './util.js';

const DEFAULT_SCOPE = 'worktree';

/** Record a retrieval without ever failing the search itself. */
function touchSources(store, ids) {
  try {
    markSourcesAccessed(store, ids);
  } catch {
    /* accounting must never break a search */
  }
}

function scopeLabel(scope) {
  return scope === 'session' || scope === 'project' ? scope : DEFAULT_SCOPE;
}

/** One short call line used in the reply. */
export function callText(queries, scope, source, cursor) {
  const parts = [`queries:${JSON.stringify(queries)}`, `scope:"${scope}"`];
  if (source !== undefined && source !== null) parts.push(`source:${JSON.stringify(source)}`);
  if (cursor !== undefined) parts.push(cursor);
  return `ctx_search({${parts.join(', ')}})`;
}

function hitLine(label, ord, snippet) {
  return `${label} #${ord}: ${snippet}`;
}

function zeroHits(store, { scope, sessionId, worktree, offset }) {
  const count = countSources(store, { scope, sessionId, worktree });
  const total = `${count} source(s)`;
  if (offset > 0) return `No more hits past offset ${offset} in scope "${scope}" across ${total}.`;
  return `No hits in scope "${scope}" across ${total}.`;
}

function sourceCard(store, pick, arg) {
  const row = store.raw
    .prepare('SELECT id, label, bytes_total, chunk_count, kind FROM sources WHERE id = ?')
    .get(pick.id);
  if (row === undefined) return `Source ${JSON.stringify(arg)} is not a stored source.`;
  const bytes = Number(row.bytes_total);
  return [
    `Source ${sourceHandle(Number(row.id))}: ${bytes} B, ${Number(row.chunk_count)} chunk(s), ${String(row.kind)}.`,
    'Label:',
    String(row.label),
  ].join('\n');
}

/** Byte window over a UTF-8 string, aligned to code points on both ends. */
function sliceBytes(text, start, end) {
  const buffer = Buffer.from(text, 'utf8');
  const from = Math.max(0, Math.min(start, buffer.length));
  const to = Math.max(from, Math.min(end, buffer.length));
  let begin = from;
  while (begin > 0 && (buffer[begin] & 0xc0) === 0x80) begin -= 1;
  let stop = to;
  while (stop < buffer.length && (buffer[stop] & 0xc0) === 0x80) stop += 1;
  return buffer.subarray(begin, stop).toString('utf8');
}

function orderedRead(store, cfg, { pick, arg, scope, offset }) {
  const text = sourceText(store, pick.id);
  const total = byteLen(text);
  if (offset >= total) {
    return { text: `No more hits past offset ${offset} in scope "${scope}".`, read: false };
  }
  const head = (end) => `Source ${JSON.stringify(pick.label)} in order, bytes ${offset}-${end} of ${total}:`;
  const moreFor = (end) => `More: ${callText([''], scope, arg, `offset:${end}`)}`;
  const budget = Math.max(0, cfg.outputCap - byteLen(head(total)) - 1 - byteLen(moreFor(total)) - 1);
  let end = Math.min(total, offset + budget);
  const body = sliceBytes(text, offset, end);
  const consumed = byteLen(body);
  end = offset + consumed;
  const lines = [head(end), body];
  if (end < total) lines.push(moreFor(end));
  return { text: capBytes(lines.join('\n'), cfg.outputCap), read: true };
}

function timelineReply(store, cfg, { scope, sessionId, worktree, input, pick, arg }) {
  const after = Number.isFinite(input.after) ? input.after : undefined;
  const limit = cfg.searchPageSize;
  const rows = timelineRows(store, {
    after,
    limit,
    sessionId,
    worktree,
    scope,
    source: pick?.id !== null && pick?.id !== undefined ? pick.label : undefined,
  });
  if (rows.length === 0) {
    return after === undefined
      ? `No hits in scope "${scope}".`
      : `No more hits past ${after} in scope "${scope}".`;
  }
  const out = [];
  let used = 0;
  let lastTs = after;
  let truncated = false;
  for (const row of rows) {
    const when = new Date(row.ts).toISOString();
    const first = String(row.text ?? '').split('\n')[0];
    const marker = row.seq !== undefined ? `#${row.seq}` : '';
    const line = `[${when}] ${row.label}${marker} ${first}`;
    const cost = byteLen(line) + 1;
    if (used + cost > cfg.outputCap - 160) {
      truncated = true;
      break;
    }
    out.push(line);
    used += cost;
    lastTs = row.ts;
  }
  if (truncated || rows.length >= limit) {
    out.push(`more: ${callText(input.queries ?? [], scope, arg, `sort:"timeline", after:${lastTs ?? 0}`)}`);
  }
  return capBytes(out.join('\n'), cfg.outputCap);
}

/**
 * Run one search request.
 * @param {import('./db.js').Store} store
 * @param {object} cfg resolved plugin config
 * @param {{ queries?: string[], scope?: string, source?: string, offset?: number, sort?: string, after?: number }} input
 * @param {{ sessionId: string, worktree: string }} context
 * @returns {string}
 */
export function searchRequest(store, cfg, input, context) {
  const scope = scopeLabel(input.scope);
  const queries = Array.isArray(input.queries) ? input.queries.map((q) => String(q ?? '')) : [];
  const offset = Number.isInteger(input.offset) && input.offset > 0 ? input.offset : 0;
  const sort = input.sort === 'timeline' ? 'timeline' : 'relevance';
  const given = typeof input.source === 'string' && input.source.trim() !== '' ? input.source.trim() : undefined;
  const pick = given === undefined ? null : pickSource(store, given, true);

  if (sort === 'timeline') {
    return timelineReply(store, cfg, { scope, sessionId: context.sessionId, worktree: context.worktree, input, pick, arg: given });
  }

  if (pick !== null && pick.id === null) {
    const rows = listSources(store, { sessionId: scope === 'session' ? context.sessionId : undefined, worktree: scope === 'project' ? undefined : context.worktree, limit: 5 });
    const stored = rows.map((row) => JSON.stringify(row.label)).join(', ');
    return [
      `Source ${JSON.stringify(given)} is not a stored source in scope "${scope}".`,
      stored === '' ? 'No sources are stored yet.' : `Stored sources, newest first: ${stored}.`,
      'Install a source first with ctx_index, or drop `source`.',
    ].join('\n');
  }

  if (pick !== null && queries.length === 0) return sourceCard(store, pick, given);
  if (queries.length === 0) return zeroHits(store, { scope, sessionId: context.sessionId, worktree: context.worktree, offset });

  if (pick !== null && queries.length === 1 && queries[0] === '') {
    const ordered = orderedRead(store, cfg, { pick, arg: given, scope, offset });
    if (ordered.read) touchSources(store, [pick.id]);
    return ordered.text;
  }

  const scopeArgs = { scope, sessionId: context.sessionId, worktree: context.worktree, source: pick?.id !== null && pick?.id !== undefined ? pick.label : undefined };
  const page = cfg.searchReplyHits;
  const shown = new Map();
  const accessed = new Set();
  const blocks = [];
  let totalHits = 0;

  for (const query of queries) {
    const terms = searchTerms(query);
    if (terms.length === 0) {
      blocks.push(`Query ${JSON.stringify(query)}:\n${zeroHits(store, { scope, sessionId: context.sessionId, worktree: context.worktree, offset })}`);
      continue;
    }
    const rows = searchQuery(store, { ...scopeArgs, query, match: terms.join(' OR '), all: terms.join(' ') });
    const pageRows = rows.slice(offset, offset + page);
    const blockLines = [`Query ${JSON.stringify(query)}:`];
    const repeated = [];
    for (const row of pageRows) {
      const key = `${row.sourceId}:${row.ord}`;
      if (shown.has(key)) {
        repeated.push(`${shown.get(key)} (chunk ${row.ord})`);
        continue;
      }
      const labelRow = store.raw.prepare('SELECT label, body FROM sources s JOIN chunks c ON c.source_id = s.id WHERE c.rowid = ?').get(row.rid);
      if (labelRow === undefined) continue;
      const label = String(labelRow.label);
      shown.set(key, label);
      const snippet = highlight(String(labelRow.body ?? ''), query.split(/[\s\u0000]+/).filter(Boolean), cfg.snippetMaxBytes, cfg.snippetCodeMaxBytes);
      if (byteLen(snippet) === 0) continue;
      blockLines.push(hitLine(label, row.ord, snippet));
      accessed.add(Number(row.sourceId));
      totalHits += 1;
    }
    if (repeated.length > 0) blockLines.push(`Same as above: ${repeated.join('; ')}`);
    if (rows.length > offset + page) {
      blockLines.push(`More: ${callText([query], scope, pick?.id !== null && pick?.id !== undefined ? pick.label : undefined, `offset:${offset + page}`)}`);
    }
    blocks.push(blockLines.join('\n'));
  }

  if (accessed.size > 0) touchSources(store, accessed);
  if (totalHits === 0 && shown.size === 0) {
    return zeroHits(store, { scope, sessionId: context.sessionId, worktree: context.worktree, offset });
  }
  return capBytes(blocks.join('\n'), cfg.outputCap);
}
