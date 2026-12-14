/**
 * Shared usage accounting.
 *
 * `ctx_stats` and the post-compaction `saved:` line read the same rows through
 * these helpers, so their numbers cannot drift apart. A "call" here is one
 * journal row with a tool name: prompt and cost rows are excluded, and
 * `ctx_stats` never counts itself.
 *
 * Two different numbers live here, on purpose:
 *
 * - **Compression** (`pct`/`saved`): produced vs returned bytes. It says how
 *   much of what our own code printed stayed out, so one runaway 6 MB dump can
 *   own the ratio. Useful, but not a claim about context.
 * - **Net saved** (`effectiveSaved`): the same sum, but every call is first
 *   clipped at the Host's own per-result cap — a result larger than the cap was
 *   never going to enter the context in full. This is the honest "bytes kept
 *   out of the context window" number.
 */

export const CALLS_SQL = `SELECT session_id AS sessionId, tool, kind, COUNT(*) AS calls,
                          COALESCE(SUM(sandbox_bytes), 0) AS produced,
                          COALESCE(SUM(returned_bytes), 0) AS returned
                   FROM events
                   WHERE tool IS NOT NULL AND kind <> 'cost' AND tool <> 'ctx_stats'
                     AND tool <> 'ctx_search'
                   GROUP BY session_id, tool, kind`;

/** Per-call rows: the distribution layer behind the aggregate tables. */
const PER_CALL_SQL = `SELECT session_id AS sessionId, tool,
                             sandbox_bytes AS produced, returned_bytes AS returned,
                             created_at AS createdAt, call_id AS callId
                      FROM events
                      WHERE tool IS NOT NULL AND kind <> 'cost' AND tool <> 'ctx_stats'
                        AND tool <> 'ctx_search'`;

/**
 * Host-side caps on one tool result, in bytes. Measured from the Host source
 * (dsh-tool-terminal / dsh-tool-fs / dsh-tool-web / dsh-tool-fs-search), and
 * what the net-savings estimate assumes when a call overshoots its cap.
 */
export const CAPS = Object.freeze({
  terminal: 262144, // DEFAULT_MAX_RESULT_BYTES = 256 KiB (bash, pwsh, fl_bash, ctx_execute)
  read: 51200, // READ_MAX_BYTES = 50 KiB
  web: 200000, // DEFAULT_FETCH_MAX_OUTPUT_CHARS = 2e5 (web_fetch, web_search)
  search: 65536, // SEARCH_META_MAX_BYTES = 64 KiB (grep, glob, ...)
  default: 65536, // conservative fallback for an unknown tool
});

const TERMINAL_TOOLS = Object.freeze(['bash', 'pwsh', 'fl_bash', 'ctx_execute', 'terminal', 'shell']);
const READ_TOOLS = Object.freeze(['read', 'read_file', 'filesystem_read']);
const WEB_TOOLS = Object.freeze(['web_fetch', 'web_search']);
const SEARCH_TOOLS = Object.freeze(['grep', 'glob', 'rg', 'ctx_search', 'find_files']);

/** Deterministic byte formatting: one decimal, no locale. */
export function fmtBytes(n) {
  const value = Number(n) || 0;
  if (value >= 1073741824) return `${(value / 1073741824).toFixed(1)} GB`;
  if (value >= 1048576) return `${(value / 1048576).toFixed(1)} MB`;
  if (value >= 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${value} B`;
}

/** Percentage kept out, rounded to one decimal. */
export function pct(produced, returned) {
  if (produced <= 0) return 0;
  const saved = Math.max(0, produced - returned);
  return Math.round((saved / produced) * 1000) / 10;
}

/** The cap family a tool name belongs to: terminal | read | web | search | default. */
export function toolFamily(tool) {
  const name = String(tool ?? '').trim().toLowerCase();
  if (TERMINAL_TOOLS.includes(name)) return 'terminal';
  if (READ_TOOLS.includes(name)) return 'read';
  if (WEB_TOOLS.includes(name)) return 'web';
  if (SEARCH_TOOLS.includes(name)) return 'search';
  return 'default';
}

function positiveInt(value) {
  const n = typeof value === 'number' ? value : Number.parseInt(String(value ?? ''), 10);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : null;
}

/** Byte fields accept both the SQL aliases and the raw column names. */
function producedOf(row) {
  return Number(row?.produced ?? row?.sandbox_bytes ?? row?.sandboxBytes) || 0;
}

function returnedOf(row) {
  return Number(row?.returned ?? row?.returned_bytes ?? row?.returnedBytes) || 0;
}

/**
 * Cap applied to one tool's result.
 *
 * Precedence: `opts.injectionCaps` (exact tool name, then family name), then
 * `opts.injectionCapBytes` (one global override), then the per-family default.
 * @param {string} tool
 * @param {{ injectionCapBytes?: number|null, injectionCaps?: object|null }} [opts]
 * @returns {number} cap in bytes
 */
export function capsFor(tool, opts) {
  const o = opts && typeof opts === 'object' ? opts : {};
  const name = String(tool ?? '').trim().toLowerCase();
  const family = toolFamily(name);
  const overrides = o.injectionCaps;
  if (overrides && typeof overrides === 'object') {
    const exact = positiveInt(overrides[name]) ?? positiveInt(overrides[String(tool ?? '')]);
    if (exact !== null) return exact;
    const byFamily = positiveInt(overrides[family]);
    if (byFamily !== null) return byFamily;
  }
  const global = positiveInt(o.injectionCapBytes);
  if (global !== null) return global;
  return CAPS[family] ?? CAPS.default;
}

/** Pull the cap options out of the resolved plugin config. */
export function capOptions(cfg) {
  const c = cfg && typeof cfg === 'object' ? cfg : {};
  return { injectionCapBytes: c.injectionCapBytes ?? null, injectionCaps: c.injectionCaps ?? null };
}

/**
 * Net bytes that would otherwise have entered the context:
 * `Σ max(0, min(produced_i, cap(tool_i)) − returned_i)`.
 *
 * Monotonic: adding a call never lowers the total, and no call contributes more
 * than `min(produced, cap)`.
 * @param {object[]} rows per-call rows
 * @param {{ injectionCapBytes?: number|null, injectionCaps?: object|null }} [opts]
 * @returns {{ effectiveSaved: number, cappedProduced: number, produced: number, returned: number, calls: number }}
 */
export function effectiveSaved(rows, opts) {
  const list = Array.isArray(rows) ? rows : [];
  let saved = 0;
  let cappedProduced = 0;
  let produced = 0;
  let returned = 0;
  for (const row of list) {
    const p = producedOf(row);
    const r = returnedOf(row);
    const capped = Math.min(p, capsFor(row?.tool, opts));
    produced += p;
    returned += r;
    cappedProduced += capped;
    saved += Math.max(0, capped - r);
  }
  return { effectiveSaved: saved, cappedProduced, produced, returned, calls: list.length };
}

/**
 * Median per-call compression, over calls that actually reduced something.
 *
 * Calls whose returned bytes equal their produced bytes (a plain read, an edit
 * acknowledgement) have a 0% ratio and would drag the median to 0; they are not
 * a "typical single call" for this metric, so they are excluded and the count
 * of the remaining calls is returned alongside.
 * @param {object[]} rows per-call rows
 * @returns {{ medianPct: number, reducedCalls: number }}
 */
export function medianReduction(rows) {
  const list = Array.isArray(rows) ? rows : [];
  const ratios = [];
  for (const row of list) {
    const p = producedOf(row);
    const r = returnedOf(row);
    if (p <= 0 || p - r <= 0) continue;
    ratios.push(Math.max(0, ((p - r) / p) * 100));
  }
  if (ratios.length === 0) return { medianPct: 0, reducedCalls: 0 };
  ratios.sort((a, b) => a - b);
  const mid = Math.floor(ratios.length / 2);
  const median = ratios.length % 2 === 1 ? ratios[mid] : (ratios[mid - 1] + ratios[mid]) / 2;
  return { medianPct: Math.round(median * 10) / 10, reducedCalls: ratios.length };
}

/**
 * How concentrated the produced bytes are: one dump can be most of the volume.
 * @param {object[]} rows per-call rows
 * @returns {{ topShare: number, topBytes: number, topTool: string, over1MB: number }}
 */
export function distribution(rows) {
  const list = Array.isArray(rows) ? rows : [];
  let produced = 0;
  let topBytes = 0;
  let topTool = '';
  let over1MB = 0;
  for (const row of list) {
    const p = producedOf(row);
    produced += p;
    if (p > topBytes) {
      topBytes = p;
      topTool = String(row?.tool ?? '');
    }
    if (p > 1048576) over1MB += 1;
  }
  return {
    topShare: produced > 0 ? Math.round((topBytes / produced) * 1000) / 1000 : 0,
    topBytes,
    topTool,
    over1MB,
  };
}

/**
 * One summary per session (or one project-wide) with both accounts plus the
 * distribution layer. The legacy keys (`calls`/`produced`/`returned`/`saved`/
 * `pct`) keep their old meaning; everything else is additive.
 * @param {object[]} rows per-call rows (see {@link perCallRows})
 * @param {{ injectionCapBytes?: number|null, injectionCaps?: object|null, perCallLimit?: number }} [opts]
 */
export function summarize(rows, opts) {
  const o = opts && typeof opts === 'object' ? opts : {};
  const list = Array.isArray(rows) ? rows : [];
  const net = effectiveSaved(list, o);
  const dist = distribution(list);
  const med = medianReduction(list);
  const limit = Number.isFinite(o.perCallLimit) && o.perCallLimit > 0 ? Math.floor(o.perCallLimit) : list.length;
  const perCall = list
    .map((row) => ({
      tool: String(row?.tool ?? ''),
      produced: producedOf(row),
      returned: returnedOf(row),
      createdAt: Number(row?.createdAt ?? row?.created_at) || 0,
      callId: row?.callId ?? row?.call_id ?? null,
    }))
    .sort((a, b) => b.produced - a.produced || b.returned - a.returned || a.tool.localeCompare(b.tool))
    .slice(0, limit);
  return {
    // Legacy keys: unchanged meaning, so ctx_stats docs and older callers hold.
    calls: net.calls,
    produced: net.produced,
    returned: net.returned,
    saved: Math.max(0, net.produced - net.returned),
    pct: pct(net.produced, net.returned),
    // Net account, clipped at the Host's own per-result caps.
    effectiveSaved: net.effectiveSaved,
    cappedProduced: net.cappedProduced,
    // Distribution.
    topShare: dist.topShare,
    topBytes: dist.topBytes,
    topTool: dist.topTool,
    over1MB: dist.over1MB,
    medianPct: med.medianPct,
    reducedCalls: med.reducedCalls,
    perCall,
  };
}

/** Every aggregated tool row in this project. */
export function usageRows(store) {
  return store.raw.prepare(CALLS_SQL).all();
}

/**
 * Every per-call row in this project, largest first.
 * @param {{ raw: object }} store
 * @param {string} [sessionId] when set, only that session's rows.
 */
export function perCallRows(store, sessionId) {
  if (sessionId === undefined) {
    return store.raw.prepare(`${PER_CALL_SQL} ORDER BY sandbox_bytes DESC, seq DESC`).all();
  }
  return store.raw
    .prepare(`${PER_CALL_SQL} AND session_id = ? ORDER BY sandbox_bytes DESC, seq DESC`)
    .all(String(sessionId));
}

/**
 * Sum aggregated rows, optionally for one session.
 * @param {object[]} rows result of {@link usageRows}.
 * @param {string} [sessionId] when set, only that session's rows.
 */
export function sumUsage(rows, sessionId) {
  const selected = sessionId === undefined
    ? rows
    : rows.filter((row) => String(row.sessionId) === String(sessionId));
  let calls = 0;
  let produced = 0;
  let returned = 0;
  for (const row of selected) {
    calls += Number(row.calls);
    produced += Number(row.produced);
    returned += Number(row.returned);
  }
  return { calls, produced, returned, saved: Math.max(0, produced - returned), pct: pct(produced, returned) };
}

/**
 * One footer line for the state block: the net bytes kept out, with the
 * compression ratio beside it and the assumption behind the net number.
 * Empty when the session has no recorded calls or nothing was saved.
 */
export function savingsLine(store, sessionId, opts) {
  let sum;
  try {
    sum = summarize(perCallRows(store, sessionId), opts);
  } catch {
    return '';
  }
  if (sum.calls <= 0 || sum.effectiveSaved <= 0) return '';
  const calls = sum.calls === 1 ? 'call' : 'calls';
  return `saved: net ${fmtBytes(sum.effectiveSaved)} kept out (raw ${fmtBytes(sum.cappedProduced)} → `
    + `${fmtBytes(sum.returned)} visible, ${sum.calls} ${calls} · ${sum.pct}% compression)`;
}
