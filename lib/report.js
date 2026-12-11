/**
 * The `ctx_stats` report text, shared by the tool and the Web statistics route.
 *
 * Both callers must show the same numbers: `buildStats` reads aggregated rows
 * through `lib/usage.js` and renders one scope table plus one per-tool table.
 * Keep the header line stable — tests and the chip rely on it.
 */

import { capBytes } from './util.js';
import { fmtBytes, pct, sumUsage, usageRows } from './usage.js';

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
export function byToolForSession(rows, sessionId) {
  const byTool = new Map();
  for (const row of rows) {
    if (String(row.sessionId) !== String(sessionId)) continue;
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
  return `| ${label} | ${sum.calls} | ${fmtBytes(sum.produced)} | ${fmtBytes(sum.returned)} | ${fmtBytes(sum.saved)} | ${sum.pct}% |`;
}

function toolRow(entry) {
  return `| ${cell(entry.tool)} | ${entry.calls} | ${fmtBytes(entry.produced)} | ${fmtBytes(entry.returned)} | ${fmtBytes(entry.saved)} | ${entry.pct}% |`;
}

/**
 * Aggregate and render the stats report.
 * @param {{ raw: object }} store
 * @param {string} sessionId
 * @param {{ outputCap: number }} cfg
 * @returns {{ text: string, session: object, project: object, rows: object[] }}
 */
export function buildStats(store, sessionId, cfg) {
  const rows = usageRows(store);
  if (rows.length === 0) {
    return {
      text: NO_DATA,
      session: { calls: 0, produced: 0, returned: 0, saved: 0, pct: 0 },
      project: { calls: 0, produced: 0, returned: 0, saved: 0, pct: 0 },
      rows,
    };
  }
  const session = sumUsage(rows, sessionId);
  const project = sumUsage(rows);
  const tools = byToolForSession(rows, sessionId);
  const lines = [
    `ctx_stats: ${project.pct}% kept out all-time, ${session.pct}% this session.`,
    '',
    '| Scope | Calls | Produced | Returned | Saved | Reduction |',
    '|---|---|---|---|---|---|',
    scopeRow('session', session),
    scopeRow('project', project),
    '',
  ];
  if (tools.length === 0) {
    lines.push('By tool (this session): (no calls yet)');
  } else {
    lines.push('By tool (this session):', '', '| Tool | Calls | Produced | Returned | Saved | Reduction |', '|---|---|---|---|---|---|');
    for (const entry of tools.slice(0, MAX_TOOL_ROWS)) lines.push(toolRow(entry));
    if (tools.length > MAX_TOOL_ROWS) {
      lines.push(`| … | +${tools.length - MAX_TOOL_ROWS} more tools | | | | |`);
    }
    lines.push(toolRow({ tool: 'total', calls: session.calls, produced: session.produced, returned: session.returned, saved: session.saved, pct: session.pct }));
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
  lines.push(`about ${Math.round(Math.max(0, session.saved) / 4)} tokens kept out this session (estimate at 4 B per token).`);
  return { text: capBytes(lines.join('\n'), cfg.outputCap), session, project, rows, batching, pointers };
}

/** Convenience wrapper for callers that only need the text. */
export function renderStatsReport(store, sessionId, cfg) {
  return buildStats(store, sessionId, cfg).text;
}