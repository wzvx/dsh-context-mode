/**
 * The `ctx_stats` report text, shared by the tool and the Web statistics route.
 *
 * Both callers must show the same numbers: `buildStats` reads aggregated rows
 * through `lib/usage.js` and renders one scope table plus one per-tool table.
 * Keep the header line stable — tests and the chip rely on it.
 */

import { capBytes } from './util.js';
import { capOptions, fmtBytes, pct, perCallRows, summarize, sumUsage, usageRows } from './usage.js';

export const NO_DATA = 'ctx_stats: no data — no tool calls recorded yet.';

/** Rows in the per-tool table before the remainder is folded into one line. */
const MAX_TOOL_ROWS = 12;

function cell(value) {
  return String(value).replace(/\|/g, '\\|');
}

/**
 * Aggregate this session's rows by tool name.
 * @param {object[]} rows aggregated rows from {@link usageRows}.
 * @param {string} sessionId
 * @returns {{tool: string, calls: number, produced: number, returned: number, saved: number, pct: number}[]}
 */
function byToolForRows(rows, wanted) {
  const byTool = new Map();
  for (const row of rows) {
    if (wanted !== null && !wanted.has(String(row.sessionId))) continue;
    const tool = String(row.tool);
    const entry = byTool.get(tool) ?? { tool, calls: 0, produced: 0, returned: 0 };
    entry.calls += Number(row.calls);
    entry.produced += Number(row.produced);
    entry.returned += Number(row.returned);
    byTool.set(tool, entry);
  }
  return [...byTool.values()]
    .map((entry) => ({
      ...entry,
      saved: Math.max(0, entry.produced - entry.returned),
      pct: pct(entry.produced, entry.returned),
    }))
    .sort((a, b) => b.produced - a.produced || b.calls - a.calls || a.tool.localeCompare(b.tool));
}

/** Aggregate one session's rows by tool name. */
export function byToolForSession(rows, sessionId) {
  return byToolForRows(rows, new Set([String(sessionId)]));
}

/** Aggregate a set of sessions' rows by tool name (conversation lineage). */
export function byToolForScope(rows, sessionIds) {
  const wanted = sessionIds instanceof Set
    ? new Set([...sessionIds].map(String))
    : new Set((sessionIds ?? []).map(String));
  return byToolForRows(rows, wanted);
}

/**
 * How much of this session's command volume went through one call. A one-command
 * batch saves nothing, so only batches covering two or more commands count.
 * @param {{ prepare: Function }} raw an open database handle.
 * @param {string} sessionId
 * @returns {{ calls: number, commands: number, roundTripsSaved: number }}
 */
export function batchingForSession(raw, sessionId) {
  try {
    const row = raw
      .prepare(
        "SELECT count(*) AS calls, coalesce(sum(batch_size), 0) AS commands FROM events "
        + "WHERE session_id = ? AND tool = 'ctx_batch' AND batch_size > 1",
      )
      .get(sessionId);
    const calls = Number(row?.calls) || 0;
    const commands = Number(row?.commands) || 0;
    return { calls, commands, roundTripsSaved: Math.max(0, commands - calls) };
  } catch {
    return { calls: 0, commands: 0, roundTripsSaved: 0 };
  }
}

/**
 * How often replaced results were followed up with a search.
 *
 * A pointer is only worth writing if the agent rarely needs to come back for
 * it; a rising ratio means the replacement was too aggressive.
 * @param {{ prepare: Function }} raw an open database handle.
 * @param {string} sessionId
 * @returns {{ searches: number, replaced: number, perPointer: number }}
 */
export function pointerStatsForSession(raw, sessionId) {
  try {
    const replaced = Number(
      raw.prepare("SELECT count(*) AS c FROM events WHERE session_id = ? AND kind = 'index'").get(sessionId)?.c,
    ) || 0;
    const searches = Number(
      raw.prepare("SELECT count(*) AS c FROM events WHERE session_id = ? AND tool = 'ctx_search'").get(sessionId)?.c,
    ) || 0;
    return { searches, replaced, perPointer: replaced === 0 ? 0 : Number((searches / replaced).toFixed(2)) };
  } catch {
    return { searches: 0, replaced: 0, perPointer: 0 };
  }
}

function scopeRow(label, sum) {
  return `| ${label} | ${sum.calls} | ${fmtBytes(sum.produced)} | ${fmtBytes(sum.returned)} | ${fmtBytes(sum.saved)} | ${sum.pct}% | ${fmtBytes(sum.effectiveSaved)} |`;
}

function toolRow(entry) {
  return `| ${cell(entry.tool)} | ${entry.calls} | ${fmtBytes(entry.produced)} | ${fmtBytes(entry.returned)} | ${fmtBytes(entry.saved)} | ${entry.pct}% | ${fmtBytes(entry.effectiveSaved)} |`;
}

/** Attach the net/distribution keys to a legacy aggregate without changing it. */
function withNet(base, net) {
  return {
    ...base,
    effectiveSaved: net.effectiveSaved,
    cappedProduced: net.cappedProduced,
    topShare: net.topShare,
    topBytes: net.topBytes,
    topTool: net.topTool,
    medianPct: net.medianPct,
    reducedCalls: net.reducedCalls,
    over1MB: net.over1MB,
    perCall: net.perCall,
  };
}

/** Net account per tool for this session, keyed by tool name. */
function netByToolForSession(callRows, sessionId, opts) {
  const groups = new Map();
  for (const row of callRows) {
    if (String(row.sessionId) !== String(sessionId)) continue;
    const tool = String(row.tool ?? '');
    const list = groups.get(tool);
    if (list === undefined) groups.set(tool, [row]);
    else list.push(row);
  }
  const out = new Map();
  for (const [tool, list] of groups) out.set(tool, summarize(list, { ...opts, perCallLimit: 1 }));
  return out;
}

/** Per-call rows, but a broken/older database must not break the report. */
function safePerCallRows(store) {
  try {
    return perCallRows(store);
  } catch {
    return [];
  }
}

/** One line naming the host caps the net number is estimated against. */
export function capsNote() {
  return 'host caps: terminal 256 KiB / read 50 KiB / web 200 K chars';
}

function plural(count, one, many) {
  return count === 1 ? one : many;
}

/** Distribution line: concentration, typical call, and count of big dumps. */
function distributionLine(sum) {
  const share = Math.round((Number(sum.topShare) || 0) * 1000) / 10;
  const parts = [
    `top ${share}% of produced in 1 call (${fmtBytes(sum.topBytes)})`,
    `median reduction ${sum.medianPct}% over ${sum.reducedCalls} ${plural(sum.reducedCalls, 'reducing call', 'reducing calls')}`,
  ];
  if (sum.over1MB > 0) {
    parts.push(`${sum.over1MB} ${plural(sum.over1MB, 'call', 'calls')} above 1 MB`);
  }
  return `Distribution: ${parts.join(' · ')}.`;
}

/**
 * Aggregate and render the stats report.
 * @param {{ raw: object }} store
 * @param {string} sessionId
 * @param {{ outputCap: number }} cfg
 * @param {{ scopeSessionIds?: string[] }} [options] when set, also aggregate these sessions
 * @returns {{ text: string, session: object, project: object, rows: object[], scope?: object, scopeByTool?: object[] }}
 */
const EMPTY_SUM = Object.freeze({
  calls: 0, produced: 0, returned: 0, saved: 0, pct: 0,
  effectiveSaved: 0, cappedProduced: 0, topShare: 0, topBytes: 0, topTool: '',
  medianPct: 0, reducedCalls: 0, over1MB: 0, perCall: [],
});

const SCOPE_HEADER = '| Scope | Calls | Produced | Returned | Saved | Reduction | Net saved |';
const TOOL_HEADER = '| Tool | Calls | Produced | Returned | Saved | Reduction | Net saved |';

export function buildStats(store, sessionId, cfg, options = {}) {
  const scopeIds = Array.isArray(options?.scopeSessionIds)
    ? new Set(options.scopeSessionIds.map(String))
    : null;
  const rows = usageRows(store);
  if (rows.length === 0) {
    const empty = { text: NO_DATA, session: { ...EMPTY_SUM }, project: { ...EMPTY_SUM }, rows };
    if (scopeIds !== null) {
      empty.scope = { ...EMPTY_SUM };
      empty.scopeByTool = [];
    }
    return empty;
  }
  const capOpts = capOptions(cfg);
  const callRows = safePerCallRows(store);
  const sessionCalls = callRows.filter((row) => String(row.sessionId) === String(sessionId));
  // The report only needs the largest calls, not every row: bound the work a
  // chip polling this route can cause on a long-lived project.
  const sessionNet = summarize(sessionCalls, { ...capOpts, perCallLimit: 64 });
  const projectNet = summarize(callRows, { ...capOpts, perCallLimit: 64 });
  const session = withNet(sumUsage(rows, sessionId), sessionNet);
  const project = withNet(sumUsage(rows), projectNet);
  let scope;
  let scopeByTool;
  if (scopeIds !== null) {
    const scopeRows = rows.filter((row) => scopeIds.has(String(row.sessionId)));
    const scopeCalls = callRows.filter((row) => scopeIds.has(String(row.sessionId)));
    const scopeNet = summarize(scopeCalls, { ...capOpts, perCallLimit: 64 });
    scope = withNet(sumUsage(scopeRows), scopeNet);
    scopeByTool = byToolForScope(rows, scopeIds);
  }
  const tools = byToolForSession(rows, sessionId);
  const toolNet = netByToolForSession(callRows, sessionId, capOpts);
  const lines = [
    `ctx_stats: ${project.pct}% kept out all-time, ${session.pct}% this session.`,
    '',
    SCOPE_HEADER,
    '|---|---|---|---|---|---|---|',
    scopeRow('session', session),
    scopeRow('project', project),
    `Net saved this session: ${fmtBytes(session.effectiveSaved)} — raw ${fmtBytes(session.cappedProduced)} → ${fmtBytes(session.returned)} visible, ${capsNote()}.`,
    distributionLine(session),
    '',
  ];
  if (tools.length === 0) {
    lines.push('By tool (this session): (no calls yet)');
  } else {
    lines.push('By tool (this session):', '', TOOL_HEADER, '|---|---|---|---|---|---|---|');
    const rowsFor = (entry) => ({ ...entry, effectiveSaved: toolNet.get(entry.tool)?.effectiveSaved ?? 0 });
    for (const entry of tools.slice(0, MAX_TOOL_ROWS)) lines.push(toolRow(rowsFor(entry)));
    if (tools.length > MAX_TOOL_ROWS) {
      lines.push(`| … | +${tools.length - MAX_TOOL_ROWS} more tools | | | | | |`);
    }
    lines.push(toolRow({ ...session, tool: 'total' }));
  }
  lines.push('');
  // Diagnostic: which prompt arm this process is running (A/B runs rely on it).
  lines.push(`Prompt: batching guidance ${cfg.batchingGuidance === false ? 'off' : 'on'}.`);
  const batching = batchingForSession(store.raw, sessionId);
  if (batching.calls > 0) {
    lines.push(`Batching: ${batching.calls} ctx_batch calls covered ${batching.commands} commands (≈${batching.roundTripsSaved} round trips saved).`);
  }
  const pointers = pointerStatsForSession(store.raw, sessionId);
  if (pointers.searches > 0 || pointers.replaced > 0) {
    lines.push(pointers.replaced === 0
      ? `Pointer use: ${pointers.searches} ctx_search calls, no replaced results.`
      : `Pointer use: ${pointers.searches} ctx_search calls for ${pointers.replaced} replaced result${pointers.replaced === 1 ? '' : 's'} (${pointers.perPointer} per pointer).`);
  }
  lines.push(`about ${Math.round(Math.max(0, session.effectiveSaved) / 4)} tokens kept out this session (estimate at 4 B per token).`);
  return {
    text: capBytes(lines.join('\n'), cfg.outputCap),
    session, project, rows, batching, pointers,
    ...(scopeIds !== null ? { scope, scopeByTool } : {}),
  };
}

/** Convenience wrapper for callers that only need the text. */
export function renderStatsReport(store, sessionId, cfg) {
  return buildStats(store, sessionId, cfg).text;
}
