/**
 * FTS5 querying and ranking.
 *
 * Each chunk is indexed twice: porter-stemmed words (`chunks`) and trigram
 * substrings (`chunks_tri`). One search ranks both lists with BM25 and fuses
 * them with Reciprocal Rank Fusion (k = 60); the project scope additionally
 * fuses the BM25 order with a recency order before that. The final comparator
 * is total and deterministic, so identical rows always produce identical bytes.
 */

export const RRF_K = 60;
export const SEARCH_PAGE_SIZE = 20;

const STOPWORDS = new Set([
  'a', 'about', 'after', 'again', 'all', 'also', 'am', 'an', 'and', 'any', 'are', 'as', 'at',
  'be', 'because', 'been', 'before', 'being', 'between', 'both', 'but', 'by', 'can', 'could',
  'did', 'do', 'does', 'doing', 'down', 'during', 'each', 'few', 'for', 'from', 'further',
  'had', 'has', 'have', 'having', 'he', 'her', 'here', 'hers', 'him', 'his', 'how', 'i', 'if',
  'in', 'into', 'is', 'it', 'its', 'just', 'me', 'more', 'most', 'my', 'no', 'nor', 'not', 'now',
  'of', 'off', 'on', 'once', 'only', 'or', 'other', 'our', 'out', 'over', 'own', 'same', 'she',
  'should', 'so', 'some', 'such', 'than', 'that', 'the', 'their', 'them', 'then', 'there',
  'these', 'they', 'this', 'those', 'through', 'to', 'too', 'under', 'until', 'up', 'very',
  'was', 'we', 'were', 'what', 'when', 'where', 'which', 'while', 'who', 'whom', 'why', 'will',
  'with', 'would', 'you', 'your',
]);

function blankTokens(text) {
  return String(text ?? '').split(/[\s\u0000]+/).filter((word) => word !== '');
}

function quoteTerm(term) {
  return `"${String(term).split('"').join('""')}"`;
}

/** Quoted prefix terms joined by implicit AND (an empty query gives ''). */
export function toMatch(query) {
  const words = blankTokens(query).map((word) => word.split('"').join(''));
  if (words.length === 0) return '';
  return words.map((word) => `"${word}"*`).join(' ');
}

/** Quoted prefix terms joined by OR. */
export function toMatchAny(query) {
  const words = blankTokens(query).map((word) => word.split('"').join(''));
  if (words.length === 0) return '';
  return words.map((word) => `"${word}"*`).join(' OR ');
}

/** Query terms for ranking: dedup, stopwords dropped unless every word is one. */
export function searchTerms(query) {
  const words = blankTokens(query).map((word) => word.split('"').join(''));
  const seen = new Set();
  const kept = [];
  const all = [];
  for (const word of words) {
    if (seen.has(word)) continue;
    seen.add(word);
    all.push(word);
    if (!STOPWORDS.has(word.toLowerCase())) kept.push(word);
  }
  const terms = kept.length > 0 ? kept : all;
  return terms.map((word) => `"${word}"*`);
}

/** Trigram MATCH: words of at least 3 characters, plus the whole phrase, quoted. */
export function trigramMatch(query) {
  const raw = String(query ?? '').trim();
  if (raw === '') return '';
  const words = blankTokens(raw).filter((word) => Array.from(word).length >= 3);
  const parts = [];
  const seen = new Set();
  for (const word of words) {
    if (STOPWORDS.has(word.toLowerCase())) continue;
    if (!seen.has(word)) {
      seen.add(word);
      parts.push(quoteTerm(word));
    }
  }
  if (blankTokens(raw).length > 1 && !seen.has(raw)) parts.push(quoteTerm(raw));
  return parts.join(' OR ');
}

function mapRow(row) {
  return {
    rid: Number(row.rid),
    sourceId: Number(row.source_id),
    sessionId: String(row.session_id),
    worktree: String(row.worktree),
    ord: Number(row.ord),
    createdTs: Number(row.created_ts),
    bm: Number(row.bm),
    full: Number(row.full) === 1,
    score: 0,
    porterIndex: Number.MAX_SAFE_INTEGER,
  };
}

/**
 * Fetch porter matches for one query.
 * @param {import('./db.js').Store} store
 * @param {{ match: string, all: string, scope: string, sessionId: string, worktree: string, source?: string|null, ids?: number[]|null }} opts
 */
export function porterRows(store, opts) {
  if (opts.match === '') return [];
  const filters = [];
  const params = [opts.all, opts.match];
  if (opts.scope === 'session') {
    filters.push('chunks.session_id = ?');
    params.push(opts.sessionId);
  } else if (opts.scope === 'worktree') {
    filters.push('chunks.worktree = ?');
    params.push(opts.worktree);
  }
  if (opts.source !== undefined && opts.source !== null) {
    filters.push('s.label = ?');
    params.push(opts.source);
  } else {
    filters.push("substr(s.label, -6) <> ' (raw)'");
  }
  if (Array.isArray(opts.ids) && opts.ids.length > 0) {
    filters.push(`s.id IN (${opts.ids.map(() => '?').join(',')})`);
    params.push(...opts.ids);
  }
  const sql = `SELECT chunks.rowid AS rid, chunks.source_id AS source_id, chunks.session_id AS session_id,
                      chunks.worktree AS worktree, chunks.ord AS ord, s.created_ts AS created_ts,
                      bm25(chunks, 0, 0, 0, 0, 0, 1.0, 1.0) AS bm,
                      (chunks.rowid IN (SELECT rowid FROM chunks WHERE chunks MATCH ?)) AS full
               FROM chunks JOIN sources s ON s.id = chunks.source_id
               WHERE chunks MATCH ? AND ${filters.join(' AND ')}`;
  return store.raw.prepare(sql).all(...params).map(mapRow);
}

/** Fetch trigram matches for one query. */
export function trigramRows(store, opts) {
  if (opts.match === '') return [];
  const filters = [];
  const params = [opts.match];
  if (opts.scope === 'session') {
    filters.push('c.session_id = ?');
    params.push(opts.sessionId);
  } else if (opts.scope === 'worktree') {
    filters.push('c.worktree = ?');
    params.push(opts.worktree);
  }
  if (opts.source !== undefined && opts.source !== null) {
    filters.push('s.label = ?');
    params.push(opts.source);
  } else {
    filters.push("substr(s.label, -6) <> ' (raw)'");
  }
  if (Array.isArray(opts.ids) && opts.ids.length > 0) {
    filters.push(`s.id IN (${opts.ids.map(() => '?').join(',')})`);
    params.push(...opts.ids);
  }
  const sql = `SELECT t.rowid AS rid, c.source_id AS source_id, c.session_id AS session_id,
                      c.worktree AS worktree, c.ord AS ord, s.created_ts AS created_ts,
                      bm25(chunks_tri, 1.0, 1.0) AS bm, 0 AS full
               FROM chunks_tri t
               JOIN chunks c ON c.rowid = t.rowid
               JOIN sources s ON s.id = c.source_id
               WHERE chunks_tri MATCH ? AND ${filters.join(' AND ')}
               ORDER BY bm ASC, c.source_id DESC, c.ord ASC`;
  return store.raw.prepare(sql).all(...params).map(mapRow);
}

function tier(row, sessionId, worktree) {
  return (row.sessionId === sessionId ? 2 : 0) + (row.worktree === worktree ? 1 : 0);
}

function comparePorter(a, b, sessionId, worktree) {
  return (tier(b, sessionId, worktree) - tier(a, sessionId, worktree))
    || (Number(b.full) - Number(a.full))
    || (a.bm - b.bm)
    || (b.sourceId - a.sourceId)
    || (a.ord - b.ord);
}

/**
 * Rank and fuse one query's porter and trigram matches.
 * @returns the same row objects with `score` and `porterIndex` set, best first.
 */
export function rankQuery(store, opts) {
  const porter = porterRows(store, { ...opts, match: opts.match, all: opts.all });
  const triMatch = opts.triMatch !== undefined ? opts.triMatch : trigramMatch(opts.query ?? '');
  const tri = triMatch === '' ? [] : trigramRows(store, { ...opts, match: triMatch });
  if (porter.length === 0 && tri.length === 0) return [];
  const fused = new Map();

  // Porter order: BM25 for session/worktree, RRF(BM25 rank, recency rank) for project.
  let orderedPorter;
  if (opts.scope === 'project') {
    const byBm = [...porter].sort((a, b) => comparePorter(a, b, opts.sessionId, opts.worktree));
    const byRecency = [...porter].sort((a, b) => (b.createdTs - a.createdTs) || (b.sourceId - a.sourceId) || (a.ord - b.ord));
    const scoreOf = new Map();
    byBm.forEach((row, i) => scoreOf.set(row.rid, 1 / (RRF_K + i + 1)));
    byRecency.forEach((row, i) => scoreOf.set(row.rid, (scoreOf.get(row.rid) ?? 0) + 1 / (RRF_K + i + 1)));
    orderedPorter = [...byBm].sort((a, b) => (scoreOf.get(b.rid) - scoreOf.get(a.rid))
      || comparePorter(a, b, opts.sessionId, opts.worktree));
    orderedPorter.forEach((row) => {
      row.score = scoreOf.get(row.rid) ?? 0;
    });
  } else {
    orderedPorter = [...porter].sort((a, b) => comparePorter(a, b, opts.sessionId, opts.worktree));
    orderedPorter.forEach((row) => {
      row.score = -row.bm;
    });
  }

  orderedPorter.forEach((row, index) => {
    row.porterIndex = index;
    fused.set(row.rid, row);
  });
  tri.forEach((row, index) => {
    const existing = fused.get(row.rid);
    if (existing !== undefined) {
      existing.score += 1 / (RRF_K + index + 1);
    } else {
      row.score = 1 / (RRF_K + index + 1);
      row.porterIndex = Number.MAX_SAFE_INTEGER;
      fused.set(row.rid, row);
    }
  });

  return [...fused.values()].sort((a, b) => (tier(b, opts.sessionId, opts.worktree) - tier(a, opts.sessionId, opts.worktree))
    || (Number(b.full) - Number(a.full))
    || (b.score - a.score)
    || (a.porterIndex - b.porterIndex)
    || (b.sourceId - a.sourceId)
    || (a.ord - b.ord));
}

/**
 * BM25 ranking of in-memory texts against one query, using the same tokenizer
 * as the store. Returns `-bm25` per text (0 = no match).
 */
export function rankTexts(store, texts, query, mode = 'all') {
  const out = new Array(texts.length).fill(0);
  if (texts.length === 0) return out;
  const terms = searchTerms(query);
  if (terms.length === 0) return out;
  const match = mode === 'any' ? terms.join(' OR ') : terms.join(' ');
  store.raw.exec("CREATE VIRTUAL TABLE IF NOT EXISTS temp.rank_texts USING fts5(body, tokenize = 'porter unicode61 remove_diacritics 2')");
  store.raw.exec('DELETE FROM temp.rank_texts');
  const insert = store.raw.prepare('INSERT INTO temp.rank_texts(rowid, body) VALUES (?, ?)');
  texts.forEach((text, index) => insert.run(index + 1, text));
  try {
    const rows = store.raw.prepare('SELECT rowid AS id, bm25(rank_texts) AS bm FROM temp.rank_texts WHERE rank_texts MATCH ?').all(match);
    for (const row of rows) out[Number(row.id) - 1] = -Number(row.bm);
  } finally {
    store.raw.exec('DROP TABLE temp.rank_texts');
  }
  return out;
}

/** Levenshtein distance with an upper bound (returns max+1 above it). */
function editDistance(a, b, max) {
  const s = Array.from(a);
  const t = Array.from(b);
  if (Math.abs(s.length - t.length) > max) return max + 1;
  let prev = Array.from({ length: t.length + 1 }, (_, i) => i);
  for (let i = 1; i <= s.length; i += 1) {
    const row = [i];
    let best = i;
    for (let j = 1; j <= t.length; j += 1) {
      const cost = s[i - 1] === t[j - 1] ? 0 : 1;
      const value = Math.min(prev[j] + 1, row[j - 1] + 1, prev[j - 1] + cost);
      row.push(value);
      if (value < best) best = value;
    }
    if (best > max) return max + 1;
    prev = row;
  }
  return prev[t.length];
}

/**
 * Spelling fix for a porter query with no hits: each word of >= 5 characters
 * that is absent from the vocabulary is replaced by the closest term within
 * two edits. Returns the quoted prefix terms or null.
 */
export function typoTerms(store, query) {
  const words = blankTokens(query).filter((word) => Array.from(word).length >= 5);
  if (words.length === 0) return null;
  const vocabProbe = store.raw.prepare('SELECT 1 AS hit FROM chunks_vocab WHERE term = ? LIMIT 1');
  const missing = words.filter((word) => vocabProbe.get(word.toLowerCase()) === undefined);
  if (missing.length === 0) return null;
  const lengths = missing.map((word) => Array.from(word).length);
  // Porter stems are shorter than the words the model typed, so the window
  // reaches further down than the edit-distance bound alone would.
  const lo = Math.max(1, Math.min(...lengths) - 5);
  const hi = Math.max(...lengths) + 2;
  const candidates = store.raw
    .prepare('SELECT term, doc, length(term) AS n FROM chunks_vocab WHERE length(term) BETWEEN ? AND ?')
    .all(lo, hi);
  const used = new Set();
  const fixed = [];
  let changed = false;
  for (const word of words) {
    if (!missing.includes(word)) {
      fixed.push(`"${word}"*`);
      continue;
    }
    const lower = word.toLowerCase();
    let best = null;
    let fallback = null;
    for (const candidate of candidates) {
      const term = String(candidate.term);
      if (used.has(term)) continue;
      const distance = editDistance(lower, term, 2);
      const prefix = term.length >= 5 && lower.startsWith(term);
      if (distance <= 2) {
        if (best === null
          || distance < best.distance
          || (distance === best.distance && Number(candidate.doc) > Number(best.doc))
          || (distance === best.distance && Number(candidate.doc) === Number(best.doc) && term < best.term)) {
          best = { term, distance, doc: Number(candidate.doc) };
        }
      } else if (prefix) {
        if (fallback === null || term.length > fallback.length || (term.length === fallback.length && Number(candidate.doc) > fallback.doc)) {
          fallback = { term, doc: Number(candidate.doc), length: term.length };
        }
      }
    }
    const chosen = best ?? fallback;
    if (chosen === null) {
      fixed.push(`"${word}"*`);
      continue;
    }
    used.add(chosen.term);
    fixed.push(`"${chosen.term}"*`);
    changed = true;
  }
  return changed ? fixed : null;
}

/** Rank one query, retrying the porter side with a spelling fix when it is empty. */
export function searchQuery(store, opts) {
  let rows = rankQuery(store, opts);
  if (rows.length === 0 && opts.scope !== 'timeline') {
    const fixed = typoTerms(store, opts.query);
    if (fixed !== null) {
      rows = rankQuery(store, { ...opts, match: fixed.join(' '), all: fixed.join(' ') });
    }
  }
  return rows;
}

/** Number of stored sources in one scope (for zero-hit lines). */
export function countSources(store, { scope, sessionId, worktree }) {
  if (scope === 'session') {
    return Number(store.raw.prepare('SELECT COUNT(*) AS n FROM sources WHERE session_id = ?').get(sessionId).n);
  }
  if (scope === 'worktree') {
    return Number(store.raw.prepare('SELECT COUNT(*) AS n FROM sources WHERE worktree = ?').get(worktree).n);
  }
  return Number(store.raw.prepare('SELECT COUNT(*) AS n FROM sources').get().n);
}

/**
 * Timeline rows: journal events and sources merged by time.
 * @returns {{ ts: number, text: string, seq?: number, label?: string }[]}
 */
export function timelineRows(store, { after, limit, sessionId, worktree, scope, source }) {
  const afterTs = Number.isFinite(after) ? after : -1;
  const filters = [];
  const args = [];
  if (scope === 'session') {
    filters.push('session_id = ?');
    args.push(sessionId);
  } else if (scope === 'worktree') {
    filters.push('worktree = ?');
    args.push(worktree);
  }
  const eventSql = `SELECT seq, kind, key, path, body, created_at FROM events
                    WHERE created_at > ? ${filters.length ? `AND ${filters.join(' AND ')}` : ''}
                    ORDER BY created_at ASC, seq ASC LIMIT ?`;
  const events = store.raw.prepare(eventSql).all(afterTs, ...args, limit).map((row) => ({
    ts: Number(row.created_at),
    seq: Number(row.seq),
    text: String(row.body ?? row.key ?? row.path ?? ''),
    label: String(row.kind ?? 'event'),
  }));

  const srcFilters = ['label <> \'decision\''];
  const srcArgs = [];
  if (source !== undefined && source !== null) {
    srcFilters.push('label = ?');
    srcArgs.push(source);
  } else if (scope === 'session') {
    srcFilters.push('session_id = ?');
    srcArgs.push(sessionId);
  } else if (scope === 'worktree') {
    srcFilters.push('worktree = ?');
    srcArgs.push(worktree);
  }
  const sources = store.raw.prepare(`SELECT id, label, created_ts, bytes_total FROM sources
                                     WHERE created_ts > ? AND ${srcFilters.join(' AND ')}
                                     ORDER BY created_ts ASC, id ASC LIMIT ?`).all(afterTs, ...srcArgs, limit);
  const firstChunk = store.raw.prepare('SELECT body FROM chunks WHERE source_id = ? AND ord = 0');
  const sourceRows = sources.map((row) => {
    const chunk = firstChunk.get(Number(row.id));
    return {
      ts: Number(row.created_ts),
      label: String(row.label),
      sourceId: Number(row.id),
      text: String(chunk?.body ?? ''),
    };
  });

  const merged = [...events.map((row) => ({ ...row, klass: 0 })), ...sourceRows.map((row) => ({ ...row, klass: 1 }))];
  merged.sort((a, b) => (a.ts - b.ts) || (a.klass - b.klass)
    || ((a.seq ?? 0) - (b.seq ?? 0)) || ((a.sourceId ?? 0) - (b.sourceId ?? 0)));
  return merged;
}