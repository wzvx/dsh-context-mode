/**
 * The `ctx_stats` report text, shared by the tool and the Web statistics route.
 *
 * Both callers must show the same numbers: `buildStats` reads aggregated rows
 * through `lib/usage.js` and renders one scope table plus one per-tool table.
 * Keep the header line stable — tests and the chip rely on it.
 */

import { capBytes } from './util.js';
import { DEFAULT_HOST_CAPS } from './host-caps.js';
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
 * Retrieval-side accounting for replaced results.
 *
 * `replaced` is what the replace hook indexed (ctx_index sources are not
 * replacements); `searches` is how often the model came back through
 * `ctx_search`; `readBack` is how many replaced sources actually returned
 * content to a retrieval (search hits and ordered reads both count);
 * `rederived` is how many replacements re-produced content identical to an
 * unread source the index already held. Low `perPointer` is healthy for
 * reproducible output, high means replacement is too aggressive, and a high
 * `rederived` share means the index was bypassed.
 * @param {{ prepare: Function }} raw an open database handle.
 * @param {string} sessionId
 * @returns {{ searches: number, replaced: number, perPointer: number, readBack: number, rederived: number }}
 */
export function pointerStatsForSession(raw, sessionId) {
  try {
    const replaced = Number(
      raw.prepare("SELECT count(*) AS c FROM events WHERE session_id = ? AND kind = 'index' AND (tool IS NULL OR tool <> 'ctx_index')").get(sessionId)?.c,
    ) || 0;
    const searches = Number(
      raw.prepare("SELECT count(*) AS c FROM events WHERE session_id = ? AND tool = 'ctx_search'").get(sessionId)?.c,
    ) || 0;
    const readBack = Number(
      raw.prepare("SELECT count(*) AS c FROM sources WHERE session_id = ? AND origin = 'replace' AND access_count > 0").get(sessionId)?.c,
    ) || 0;
    const rederived = Number(
      raw.prepare('SELECT count(*) AS c FROM sources WHERE session_id = ? AND duplicate_of IS NOT NULL').get(sessionId)?.c,
    ) || 0;
    return { searches, replaced, perPointer: replaced === 0 ? 0 : Number((searches / replaced).toFixed(2)), readBack, rederived };
  } catch {
    return { searches: 0, replaced: 0, perPointer: 0, readBack: 0, rederived: 0 };
  }
}

/** Thresholds for {@link retrievalHealth}; documented in docs/DEVELOPMENT.md. */
export const RETRIEVAL_THRESHOLDS = Object.freeze({ perPointer: 0.5, rederivedShare: 0.1 });

/**
 * One-line verdict for the retrieval side. Low read-back is normal; high
 * read-back means replacement was too aggressive; a high re-produced share
 * means the index was bypassed.
 * @param {{ searches: number, replaced: number, perPointer: number, readBack: number, rederived: number }} pointers
 * @returns {string|null} null when there were no replaced results to judge.
 */
export function retrievalHealth(pointers) {
  if (pointers.replaced === 0) return null;
  if (pointers.perPointer > RETRIEVAL_THRESHOLDS.perPointer) {
    return `Retrieval health: high read-back (${pointers.perPointer} ${pointers.perPointer === 1 ? 'search' : 'searches'} per pointer) — replacement may be too aggressive; raise replaceTriggerBytes or return more chunks.`;
  }
  if (pointers.rederived / pointers.replaced >= RETRIEVAL_THRESHOLDS.rederivedShare) {
    const results = `${pointers.replaced} replaced result${pointers.replaced === 1 ? '' : 's'}`;
    return `Retrieval health: bypassed (${pointers.rederived} of ${results} re-produced while an unread copy was indexed) — check the preview size or pointer visibility.`;
  }
  return 'Retrieval health: OK — replacement is doing the saving; read-back stays low and re-production is rare.';
}

/** The Retrieval counts line; terse so it fits next to the other diagnostics. */
function retrievalLine(pointers) {
  if (pointers.replaced === 0) {
    return `Retrieval: ${pointers.searches} ctx_search call${pointers.searches === 1 ? '' : 's'}, no replaced results.`;
  }
  const results = `${pointers.replaced} replaced result${pointers.replaced === 1 ? '' : 's'}`;
  return `Retrieval: ${pointers.searches} ctx_search call${pointers.searches === 1 ? '' : 's'} for ${results} (${pointers.perPointer} per pointer); ${pointers.readBack} of ${pointers.replaced} replaced source${pointers.replaced === 1 ? '' : 's'} read back; ${pointers.rederived} re-produced while an unread indexed copy existed.`;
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

function kibLabel(bytes) {
  const n = Number(bytes) || 0;
  return n >= 1024 && n % 1024 === 0 ? `${n / 1024} KiB` : `${n} B`;
}

function shellCapLabel(shell) {
  const labels = {
    settings: 'DSH setting',
    default: 'DSH default',
    'plugin-settings': 'fl-bash plugin setting',
    'plugin-default': 'fl-bash plugin default',
  };
  const source = labels[shell?.source] ?? labels.default;
  return `${shell.tool} ${shell.perStreamBytes} B/stream (${source})`;
}

/** One line naming the caps the net number is estimated against. */
export function capsNote(hostCaps = DEFAULT_HOST_CAPS) {
  const caps = hostCaps && typeof hostCaps === 'object' ? hostCaps : DEFAULT_HOST_CAPS;
  const shells = Array.isArray(caps.shells) && caps.shells.length > 0 ? caps.shells : DEFAULT_HOST_CAPS.shells;
  const web = Number(caps.webChars) || DEFAULT_HOST_CAPS.webChars;
  return `host caps: ${shells.map(shellCapLabel).join(' / ')}; persistent terminal ${kibLabel(caps.terminalBytes ?? DEFAULT_HOST_CAPS.terminalBytes)} / read ${kibLabel(caps.readBytes ?? DEFAULT_HOST_CAPS.readBytes)} / web ${web / 1000} K chars`;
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
 * @param {{ scopeSessionIds?: string[], hostCaps?: object }} [options] when set, also aggregate these sessions; hostCaps are the live DSH caps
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
  const hostCaps = options?.hostCaps ?? DEFAULT_HOST_CAPS;
  const capOpts = { ...capOptions(cfg), hostCaps };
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
    `Net saved this session: ${fmtBytes(session.effectiveSaved)} — raw ${fmtBytes(session.cappedProduced)} → ${fmtBytes(session.returned)} visible, ${capsNote(hostCaps)}.`,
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
    lines.push(retrievalLine(pointers));
    const health = retrievalHealth(pointers);
    if (health !== null) lines.push(health);
  }
  lines.push(`about ${Math.round(Math.max(0, session.effectiveSaved) / 4)} tokens kept out this session (estimate at 4 B per token).`);
  return {
    text: capBytes(lines.join('\n'), cfg.outputCap),
    session, project, rows, batching, pointers,
    ...(scopeIds !== null ? { scope, scopeByTool } : {}),
  };
}

/** Convenience wrapper for callers that only need the text. */
export function renderStatsReport(store, sessionId, cfg, options) {
  return buildStats(store, sessionId, cfg, options).text;
}
