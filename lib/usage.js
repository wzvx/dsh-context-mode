/**
 * Shared usage accounting.
 *
 * `ctx_stats` and the post-compaction `saved:` line read the same rows through
 * these helpers, so their numbers cannot drift apart. A "call" here is one
 * journal row with a tool name: prompt and cost rows are excluded, and
 * `ctx_stats` never counts itself.
 */

export const CALLS_SQL = `SELECT session_id AS sessionId, tool, kind, COUNT(*) AS calls,
                          COALESCE(SUM(sandbox_bytes), 0) AS produced,
                          COALESCE(SUM(returned_bytes), 0) AS returned
                   FROM events
                   WHERE tool IS NOT NULL AND kind <> 'cost' AND tool <> 'ctx_stats'
                     AND tool <> 'ctx_search'
                   GROUP BY session_id, tool, kind`;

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

/** Every aggregated tool row in this project. */
export function usageRows(store) {
  return store.raw.prepare(CALLS_SQL).all();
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
 * One footer line for the state block: `saved: 98.6% (21 calls · 12.3 MB kept out)`.
 * Empty when the session has no recorded calls or nothing was saved.
 */
export function savingsLine(store, sessionId) {
  const sum = sumUsage(usageRows(store), sessionId);
  if (sum.calls <= 0 || sum.saved <= 0) return '';
  const calls = sum.calls === 1 ? 'call' : 'calls';
  return `saved: ${sum.pct}% (${sum.calls} ${calls} · ${fmtBytes(sum.saved)} kept out)`;
}