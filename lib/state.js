/**
 * Post-compaction state selection and the bounded recall block.
 *
 * Pure over journal rows: the same rows always produce the same bytes. No LLM
 * call, no clock in the output, no regex filtering. A row that does not fit
 * whole becomes a `ctx_resume(seq)` pointer, never a truncated line.
 */

import { byteLen, firstLine } from './util.js';
import { savingsLine } from './usage.js';

const STATE_CLOSE_TAG = '</context_mode_state>';
const STATE_OPEN = (sessionId, upto) => `<context_mode_state session="${sessionId}" upto="${upto}">`;
const EMPTY_MORE = 'more: ctx_search(queries:[], scope:"session")';
const POINTER_MIN = 640;
const MAX_CANDIDATES = 85;
const MAX_CANDIDATES_TOTAL = 340;
const SECTION_DECAY = 0.7;
const WEIGHT = { toolerr: 900, decision: 700, prompt: 500, edit: 400, index: 200 };
const DECAY = [
  1000, 881, 780, 696, 625, 565, 515, 473, 438, 408, 383, 361, 344, 329, 316, 306,
  297, 289, 283, 278, 273, 270, 267, 264, 262, 260, 258, 257, 256, 255, 254, 253,
  253, 252, 252, 252, 251, 251, 251, 251, 251, 251, 251, 250, 250, 250, 250, 250,
  250, 250, 250, 250, 250, 250, 250, 250, 250, 250, 250, 250, 250, 250, 250, 250,
  250, 250, 250, 250, 250, 250, 250, 250, 250, 250, 250, 250, 250, 250, 250, 250,
  250, 250, 250, 250, 250, 250, 250, 250, 250, 250, 250, 250, 250, 250, 250, 250,
  250, 250, 250, 250, 250, 250, 250, 250, 250, 250, 250, 250, 250, 250, 250, 250,
  250, 250, 250, 250, 250, 250, 250, 250, 250, 250, 250, 250, 250, 250, 250, 250,
];
const SECTION_ORDER = ['open_errors', 'changed_files', 'decisions', 'earlier_requests', 'indexed_sources'];

/**
 * Maximal-marginal-relevance weights, ported from context-mode v2
 * (MMR_RELEVANCE_WEIGHT 0.7 / MMR_REDUNDANCY_WEIGHT 0.3): a candidate that is
 * nearly the same text as something already selected loses 0.3 per unit of
 * similarity, so a bounded block spends its bytes on new information instead of
 * on three phrasings of the same error.
 */
const MMR_RELEVANCE = 0.7;
const MMR_REDUNDANCY = 0.3;

/** Lowercase word set; CJK runs become character bigrams (they have no spaces). */
function tokenSet(text) {
  const words = String(text ?? '').toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? [];
  const out = new Set();
  for (const word of words) {
    if (/[\u3400-\u9fff]/.test(word)) {
      for (let i = 0; i < word.length - 1; i += 1) out.add(word.slice(i, i + 2));
    } else out.add(word);
  }
  return out;
}

function jaccard(a, b) {
  if (a.size === 0 || b.size === 0) return 0;
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  let shared = 0;
  for (const token of small) if (large.has(token)) shared += 1;
  return shared / (a.size + b.size - shared);
}

function maxSimilarity(tokens, selected) {
  let best = 0;
  for (const set of selected) {
    const sim = jaccard(tokens, set);
    if (sim > best) best = sim;
    if (best === 1) break;
  }
  return best;
}

function bonusOf(repeatCount) {
  const n = Math.max(1, Number(repeatCount) || 1);
  let log = 0;
  let value = n;
  while (value >= 2) {
    value = Math.floor(value / 2);
    log += 1;
  }
  return 1 + log;
}

function scoreOf(candidate, currentTurn) {
  const weight = WEIGHT[candidate.section];
  if (weight === undefined) return 0;
  const age = Math.max(0, currentTurn - Number(candidate.turn ?? 0));
  const decay = DECAY[Math.min(age, DECAY.length - 1)];
  return Math.round((weight * decay * bonusOf(candidate.repeatCount)) / 1000);
}

/**
 * Build scored candidates from one session's journal rows (seq order).
 * @param {object[]} rows readStateRows output.
 */
export function buildCandidates(rows) {
  const own = rows.filter((row) => row.session_id !== undefined);
  const prompts = own.filter((row) => row.kind === 'prompt');
  const pinnedSeq = prompts.length > 0 ? prompts[prompts.length - 1].seq : -1;
  const candidates = [];
  const sectionCount = new Map();
  const push = (candidate) => {
    const count = sectionCount.get(candidate.section) ?? 0;
    if (count >= MAX_CANDIDATES) return;
    sectionCount.set(candidate.section, count + 1);
    candidates.push(candidate);
  };

  // Pinned last request.
  if (prompts.length > 0) {
    const row = prompts[prompts.length - 1];
    push({
      section: 'last_request',
      pinned: true,
      seq: Number(row.seq),
      turn: Number(row.turn ?? 0),
      text: `now: ${firstLine(row.body ?? '')}`,
      repeatCount: 1,
    });
  }

  // Open errors: a failed key with no later success for the same key.
  const errorState = new Map();
  for (const row of own) {
    if (row.kind !== 'cmd' && row.kind !== 'toolerr') continue;
    const key = String(row.key ?? `${row.tool ?? ''}:${row.seq}`);
    if (!errorState.has(key)) errorState.set(key, { last: null, ok: true });
  }
  for (const row of own) {
    if (row.kind !== 'cmd' && row.kind !== 'toolerr') continue;
    const key = String(row.key ?? `${row.tool ?? ''}:${row.seq}`);
    const state = errorState.get(key);
    state.last = row;
    state.ok = row.ok === 1 || row.ok === true;
    if (!state.ok) state.repeat = (state.repeat ?? 0) + 1;
    else state.repeat = 0;
  }
  for (const [key, state] of errorState) {
    if (state.last === null || state.ok) continue;
    const row = state.last;
    push({
      section: 'open_errors',
      seq: Number(row.seq),
      turn: Number(row.turn ?? 0),
      text: `error #${row.seq} ${row.tool ?? 'tool'}: ${key}`,
      query: key,
      repeatCount: state.repeat ?? 1,
    });
  }

  // Changed files: last write per path.
  const edits = new Map();
  for (const row of own) {
    if (row.kind !== 'edit') continue;
    const path = String(row.path ?? '');
    const entry = edits.get(path) ?? { row, count: 0 };
    entry.row = row;
    entry.count += 1;
    edits.set(path, entry);
  }
  for (const [path, entry] of edits) {
    push({
      section: 'changed_files',
      seq: Number(entry.row.seq),
      turn: Number(entry.row.turn ?? 0),
      text: `edited ${path} x${entry.count}`,
      query: path,
      repeatCount: entry.count,
    });
  }

  // Decisions: latest per key.
  const decisions = new Map();
  for (const row of own) {
    if (row.kind !== 'decision') continue;
    const key = String(row.key ?? row.body ?? row.seq);
    decisions.set(key, row);
  }
  for (const [key, row] of decisions) {
    push({
      section: 'decisions',
      seq: Number(row.seq),
      turn: Number(row.turn ?? 0),
      text: `decided #${row.seq}: ${firstLine(row.body ?? '')}`,
      query: key,
      repeatCount: 1,
    });
  }

  // Earlier requests.
  for (const row of prompts) {
    if (row.seq === pinnedSeq) continue;
    push({
      section: 'earlier_requests',
      seq: Number(row.seq),
      turn: Number(row.turn ?? 0),
      text: `asked #${row.seq}: ${firstLine(row.body ?? '')}`,
      query: firstLine(row.body ?? ''),
      repeatCount: 1,
    });
  }

  // Indexed sources.
  for (const row of own) {
    if (row.kind !== 'index') continue;
    const key = String(row.key ?? row.path ?? '');
    push({
      section: 'indexed_sources',
      seq: Number(row.seq),
      turn: Number(row.turn ?? 0),
      text: `indexed ${key}`,
      query: key,
      repeatCount: 1,
    });
  }

  // Global cap: drop the oldest non-pinned candidates.
  if (candidates.length > MAX_CANDIDATES_TOTAL) {
    const pinned = candidates.filter((candidate) => candidate.pinned);
    const rest = candidates.filter((candidate) => !candidate.pinned).sort((a, b) => a.seq - b.seq);
    const keep = rest.slice(rest.length - (MAX_CANDIDATES_TOTAL - pinned.length));
    return [...pinned, ...keep];
  }
  return candidates;
}

function pointerLine(candidate) {
  return `#${candidate.seq} (${byteLen(candidate.text)} B) ctx_resume(seq:${candidate.seq})`;
}

function lineFor(candidate) {
  return byteLen(candidate.text) > POINTER_MIN ? pointerLine(candidate) : candidate.text;
}

function moreQueries(queries, budget) {
  const list = [];
  let text = EMPTY_MORE;
  for (const query of queries) {
    const trimmed = String(query ?? '').trim();
    if (trimmed === '' || list.includes(trimmed)) continue;
    const next = [...list, trimmed];
    const line = `more: ctx_search(queries:${JSON.stringify(next)}, scope:"session")`;
    if (byteLen(line) > budget) break;
    list.push(trimmed);
    text = line;
  }
  return text;
}

function sourceExtraLines(store, sessionId) {
  const rows = store.raw
    .prepare('SELECT id, label, bytes_total FROM sources WHERE session_id = ? ORDER BY id DESC LIMIT 10')
    .all(sessionId);
  return rows.map((row) => `source s${Number(row.id).toString(36)}: ${String(row.label)} (${Number(row.bytes_total)} B)`);
}

/** Query line units for recall, ranked against the prompt with MMR diversity. */
function pickUnits(store, sessionId, prompt, budget, seen) {
  const words = String(prompt ?? '').split(/\s+/).map((word) => word.replace(/["*]/g, '')).filter((word) => word.length >= 3).slice(0, 64);
  if (words.length === 0) return [];
  const match = words.map((word) => `"${word}"*`).join(' OR ');
  let rows;
  try {
    rows = store.raw
      .prepare(`SELECT rowid AS id, body, source_id AS sourceId, ord, bm25(line_units) AS bm
                FROM line_units WHERE line_units MATCH ? AND session_id = ?
                ORDER BY bm ASC LIMIT 64`)
      .all(match, sessionId);
  } catch {
    return [];
  }
  const scored = rows
    .map((row) => ({ ...row, score: -Number(row.bm) }))
    .filter((row) => row.score > 0)
    .sort((a, b) => b.score - a.score || a.id - b.id);
  const picked = [];
  let used = 0;
  const top = scored.length > 0 ? scored[0].score : 1;
  const labels = new Map();
  for (const row of scored) {
    if (seen.has(Number(row.id))) continue;
    const wordsOf = new Set(String(row.body).toLowerCase().split(/\W+/).filter(Boolean));
    let overlap = 0;
    for (const chosen of picked) {
      const other = new Set(String(chosen.body).toLowerCase().split(/\W+/).filter(Boolean));
      let shared = 0;
      for (const word of wordsOf) if (other.has(word)) shared += 1;
      overlap = Math.max(overlap, shared / Math.max(1, wordsOf.size));
    }
    const value = 0.7 * (row.score / top) - 0.3 * overlap;
    if (value < 0.05) continue;
    if (!labels.has(row.sourceId)) {
      const source = store.raw.prepare('SELECT label FROM sources WHERE id = ?').get(row.sourceId);
      labels.set(row.sourceId, source === undefined ? `s${Number(row.sourceId).toString(36)}` : String(source.label));
    }
    const line = `@${labels.get(row.sourceId)} line ${Number(row.ord)}:\n${row.body}`;
    const cost = byteLen(line) + 1;
    if (used + cost > budget) continue;
    picked.push({ ...row, text: line, value });
    used += cost;
  }
  return picked.map((row) => row.text);
}

/**
 * Render the post-compaction state block.
 * @param {import('./db.js').Store} store
 * @param {object} cfg
 * @param {string} sessionId
 * @param {{ extras?: boolean }} [options]
 * @returns {string} the block, or '' when the session has no journal rows.
 */
export function renderStateBlock(store, cfg, sessionId, options = {}) {
  const rows = store.raw
    .prepare(`SELECT seq, session_id, kind, tool, key, path, ok, turn,
                     CASE WHEN kind IN ('prompt','decision') THEN body ELSE NULL END AS body
              FROM events WHERE session_id = ? AND kind <> 'cost' ORDER BY seq ASC`)
    .all(sessionId);
  if (rows.length === 0) return '';
  const currentTurn = rows.reduce((max, row) => Math.max(max, Number(row.turn ?? 0)), 0);
  const upto = rows.reduce((max, row) => Math.max(max, Number(row.seq)), 0);
  const openTag = STATE_OPEN(sessionId, upto);
  const savings = savingsLine(store, sessionId);
  const baseBudget = cfg.stateBudget - (byteLen(openTag) + 1 + byteLen(EMPTY_MORE) + 1 + byteLen(STATE_CLOSE_TAG));
  const savingsCost = savings === '' || byteLen(savings) + 1 > baseBudget ? 0 : byteLen(savings) + 1;
  const budget = baseBudget - savingsCost;
  const candidates = buildCandidates(rows).map((candidate) => ({
    ...candidate,
    score: candidate.pinned ? 0 : scoreOf(candidate, currentTurn),
    bytes: byteLen(candidate.text),
    tokens: tokenSet(candidate.text),
  }));

  const lines = [];
  const skipped = [];
  const selectedSets = [];
  let used = 0;
  const perSection = new Map();
  const pinned = candidates.find((candidate) => candidate.pinned);
  if (pinned !== undefined) {
    const line = lineFor(pinned);
    if (byteLen(line) + 1 <= budget) {
      lines.push({ section: 'last_request', seq: pinned.seq, line });
      used += byteLen(line) + 1;
      selectedSets.push(pinned.tokens);
    }
  }
  const remaining = candidates.filter((candidate) => !candidate.pinned);
  while (remaining.length > 0) {
    let best = null;
    let bestRatio = -Infinity;
    let bestIndex = -1;
    let top = 0;
    for (const candidate of remaining) {
      const k = perSection.get(candidate.section) ?? 0;
      top = Math.max(top, candidate.score * SECTION_DECAY ** k);
    }
    for (let i = 0; i < remaining.length; i += 1) {
      const candidate = remaining[i];
      const k = perSection.get(candidate.section) ?? 0;
      const relevance = top > 0 ? (candidate.score * SECTION_DECAY ** k) / top : 0;
      const sim = maxSimilarity(candidate.tokens, selectedSets);
      const ratio = (MMR_RELEVANCE * relevance - MMR_REDUNDANCY * sim) / Math.max(1, candidate.bytes);
      if (ratio > bestRatio || (ratio === bestRatio && best !== null && candidate.seq > best.seq)) {
        best = candidate;
        bestRatio = ratio;
        bestIndex = i;
      }
    }
    remaining.splice(bestIndex, 1);
    const line = lineFor(best);
    const cost = byteLen(line) + 1;
    if (used + cost > budget) {
      skipped.push(best);
      continue;
    }
    lines.push({ section: best.section, seq: best.seq, line });
    used += cost;
    perSection.set(best.section, (perSection.get(best.section) ?? 0) + 1);
    selectedSets.push(best.tokens);
  }

  const ordered = [];
  if (lines.some((line) => line.section === 'last_request')) {
    ordered.push(...lines.filter((line) => line.section === 'last_request').map((line) => line.line));
  }
  for (const section of SECTION_ORDER) {
    ordered.push(...lines.filter((line) => line.section === section).sort((a, b) => a.seq - b.seq).map((line) => line.line));
  }
  let remainingBudget = Math.max(0, budget - used);
  if (options.extras === true) {
    const extrasBudget = remainingBudget;
    const extras = sourceExtraLines(store, sessionId);
    let extraUsed = 0;
    for (const line of extras) {
      if (extraUsed + byteLen(line) + 1 > extrasBudget / 2) break;
      ordered.push(line);
      extraUsed += byteLen(line) + 1;
    }
    const units = pickUnits(store, sessionId, lastPromptOf(rows), extrasBudget - extraUsed, new Set());
    for (const unit of units) {
      ordered.push(unit);
      extraUsed += byteLen(unit) + 1;
    }
    remainingBudget = Math.max(0, remainingBudget - extraUsed);
  }
  const queries = skipped.map((candidate) => candidate.query).filter(Boolean);
  if (queries.length > 0 && remainingBudget > 0) ordered.push(moreQueries(queries, remainingBudget));
  if (savingsCost > 0) ordered.push(savings);
  return [openTag, ...ordered, STATE_CLOSE_TAG].join('\n');
}

function lastPromptOf(rows) {
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    if (rows[i].kind === 'prompt') return String(rows[i].body ?? '');
  }
  return '';
}

/**
 * Prompt-match recall rows for the first prompt after a compaction.
 * @returns {{ text: string, seqs: number[] }} the wrapped block and the rows it used.
 */
export function renderRecall(store, cfg, sessionId, worktree, prompt, seen = new Set()) {
  const boundarySeq = Number(store.getMeta(`compacted-seq:${sessionId}`) ?? 0);
  const maxSeq = boundarySeq > 0 ? boundarySeq : Number.MAX_SAFE_INTEGER;
  const rows = store.raw
    .prepare(`SELECT seq, kind, tool, key, path, body FROM events
              WHERE kind <> 'cost' AND ((session_id = ? AND seq <= ?) OR (worktree = ? AND session_id <> ?))
              ORDER BY seq DESC LIMIT 340`)
    .all(sessionId, maxSeq, worktree, sessionId)
    .filter((row) => !seen.has(Number(row.seq)))
    .filter((row) => !(row.kind === 'prompt' && String(row.body ?? '') === prompt))
    .filter((row) => String(row.body ?? row.key ?? row.path ?? '').trim() !== '');
  const open = '<context_mode_recall>';
  const close = '</context_mode_recall>';
  if (rows.length === 0) return { text: '', seqs: [] };
  const budget = cfg.recallBudget - (byteLen(open) + 1 + byteLen(close));
  const terms = String(prompt ?? '').split(/\s+/).filter((word) => word.length >= 3).slice(0, 64);
  if (terms.length === 0) return { text: '', seqs: [] };
  const match = terms.map((word) => `"${word.replace(/["*]/g, '')}"*`).join(' OR ');
  store.raw.exec("CREATE VIRTUAL TABLE IF NOT EXISTS temp.recall_texts USING fts5(body, tokenize = 'porter unicode61 remove_diacritics 2')");
  store.raw.exec('DELETE FROM temp.recall_texts');
  const insert = store.raw.prepare('INSERT INTO temp.recall_texts(rowid, body) VALUES (?, ?)');
  rows.forEach((row, index) => insert.run(index + 1, String(row.body ?? row.key ?? row.path ?? '')));
  const scores = new Map();
  try {
    for (const hit of store.raw.prepare('SELECT rowid AS id, bm25(recall_texts) AS bm FROM temp.recall_texts WHERE recall_texts MATCH ?').all(match)) {
      scores.set(Number(hit.id), -Number(hit.bm));
    }
  } finally {
    store.raw.exec('DROP TABLE temp.recall_texts');
  }
  const ranked = rows
    .map((row, index) => ({ row, score: scores.get(index + 1) ?? 0 }))
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score || Number(b.row.seq) - Number(a.row.seq));
  if (ranked.length === 0) return { text: '', seqs: [] };
  const topScore = ranked[0].score;
  const queue = ranked.map((entry) => {
    const row = entry.row;
    return {
      row,
      relevance: topScore > 0 ? entry.score / topScore : 0,
      tokens: tokenSet(`${row.kind ?? ''} ${row.key ?? ''} ${row.path ?? ''} ${String(row.body ?? '').slice(0, 4000)}`),
      line: `#${row.seq} ${row.kind}${row.tool ? ` ${row.tool}` : ''}: ${String(row.key ?? row.path ?? '')}\n${String(row.body ?? '')}`,
    };
  });
  const picked = [];
  const seqs = [];
  const selectedSets = [];
  let used = 0;
  while (queue.length > 0) {
    let bestIndex = 0;
    let bestScore = -Infinity;
    for (let i = 0; i < queue.length; i += 1) {
      const entry = queue[i];
      const mmr = MMR_RELEVANCE * entry.relevance - MMR_REDUNDANCY * maxSimilarity(entry.tokens, selectedSets);
      if (mmr > bestScore) {
        bestScore = mmr;
        bestIndex = i;
      }
    }
    const entry = queue.splice(bestIndex, 1)[0];
    const cost = byteLen(entry.line) + 1;
    if (used + cost > budget) continue;
    picked.push(entry.line);
    seqs.push(Number(entry.row.seq));
    used += cost;
    selectedSets.push(entry.tokens);
  }
  if (picked.length === 0) return { text: '', seqs: [] };
  return { text: [open, ...picked, close].join('\n'), seqs };
}