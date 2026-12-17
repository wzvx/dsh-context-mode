/**
 * Configuration resolution for dsh-context-mode.
 *
 * The plugin deliberately exports no Cordis `Config` schema: a plain object is
 * passed through untouched, and every field is normalized and clamped here so
 * a malformed row can never keep the plugin from activating. Unknown fields are
 * ignored.
 */

import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';

export const DEFAULT_EXEMPT_TOOLS = Object.freeze([
  // Control-flow and instruction results must reach the model verbatim.
  'skill',
  'todo_write',
  'ask_user_question',
  'plugin_manager',
  'schedule_create',
  'schedule_edit',
  'schedule_list',
  'schedule_view',
  'list_agents',
  'wait_agent',
  'job_list',
  'job_output',
  'job_kill',
  'present',
]);

export const DEFAULTS = Object.freeze({
  /** Root for plugin-owned data. Empty means `<DSH_HOME>/context-mode`. */
  dataDir: '',
  /** One reply cap for tool replies and the read-deny threshold, in bytes. */
  outputCap: 16384,
  /**
   * Per-call cap used to estimate net saved bytes. null = use the Host's own
   * per-tool estimate caps: built-in pwsh/bash follow the live DSH 终端 setting
   * (default 64,000 B per stream); fl_bash follows its own dsh-flash-presets
   * fl-bash setting (default 30,000 B per stream). Self-truncated shells combine
   * both streams plus 64 KiB formatting headroom. Persistent-terminal/plugin
   * estimates fall back to 256 KiB; read 50 KiB / web 200 K chars / search 64 KiB.
   */
  injectionCapBytes: null,
  /** Per-tool overrides for that estimate, e.g. { read: 65536, ctx_execute: 1048576 }. */
  injectionCaps: null,
  /** `ctx_execute` preview budget when the whole output does not fit `outputCap`. */
  execPreviewBytes: 4096,
  /** Default and maximum per-call execution budget, in milliseconds. */
  execTimeoutMs: 120000,
  maxExecTimeoutMs: 600000,
  /** Deny an unranged `read` whose target file is larger than `readDenyBytes`. */
  denyLargeRead: true,
  readDenyBytes: 16384,
  /** Exempt the agent's own instruction/skill files from the read deny. */
  ownFileExempt: true,
  /** The "merge several commands into one call" paragraph (see lib/prompt.js). */
  batchingGuidance: true,
  /** Replace oversized non-ctx tool results with an indexed pointer. */
  replace: true,
  replaceTriggerBytes: 4096,
  /** Bytes of selected content plus the handle line in one replacement. */
  replaceReturnBytes: 1024,
  /** Largest single chunk on the replacement path, in bytes. */
  replaceChunkBytes: 256,
  /** Above this, leave the result untouched instead of indexing (fail open). */
  replaceMaxIndexBytes: 8388608,
  /** Chunk cap for the search index. */
  maxChunkBytes: 4096,
  /** Hits in one relevance reply. */
  searchReplyHits: 5,
  /** Page size for timeline rows and decision lists. */
  searchPageSize: 20,
  /** Prose snippet cap for one search hit. */
  snippetMaxBytes: 800,
  /** A whole fenced block may be shown up to this size in a snippet. */
  snippetCodeMaxBytes: 2048,
  /** Post-compaction state block budget, in bytes. */
  stateBudget: 2048,
  /** Post-compaction prompt-match recall block budget, in bytes. */
  recallBudget: 2048,
  autoStateAfterCompaction: true,
  autoRecall: true,
  resumeHint: true,
  /** Lazy retention sweep: sources older than this are dropped. */
  retentionDays: 30,
  /** Per-project index size cap for the lazy sweep, in bytes. */
  sizeCapBytes: 524288000,
  /** Largest single file indexed by ctx_index. */
  indexFileMaxBytes: 4194304,
  /** Largest single fetch indexed by ctx_index(url). */
  indexUrlMaxBytes: 2097152,
  /** Tool registration timeout, in milliseconds. */
  toolTimeoutMs: 600000,
  /** Extra tool names never intercepted (besides ctx_*). */
  exemptTools: DEFAULT_EXEMPT_TOOLS,
});

function clampInt(value, min, max, fallback) {
  const n = typeof value === 'number' ? value : Number.parseInt(String(value ?? ''), 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

/**
 * An optional byte limit. Unset, non-numeric or non-positive input becomes null
 * (= "use the per-tool Host caps"), never a silent global limit.
 * @param {unknown} value
 * @returns {number|null}
 */
function optionalByteLimit(value) {
  if (value === undefined || value === null || value === '') return null;
  const n = typeof value === 'number' ? value : Number.parseInt(String(value ?? ''), 10);
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.min(67108864, Math.max(1, Math.round(n)));
}

function toBool(value, fallback) {
  if (typeof value === 'boolean') return value;
  if (value === undefined || value === null || value === '') return fallback;
  const s = String(value).trim().toLowerCase();
  if (['false', 'off', 'no', '0', 'disabled'].includes(s)) return false;
  if (['true', 'on', 'yes', '1', 'enabled'].includes(s)) return true;
  return fallback;
}

/** Keep only sane per-tool cap overrides from the raw config. */
function normalizeInjectionCaps(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const out = {};
  for (const [key, raw] of Object.entries(value).slice(0, 64)) {
    const name = String(key ?? '').trim().toLowerCase();
    const n = clampInt(raw, 1, 67108864, 0);
    if (name === '' || n <= 0) continue;
    out[name] = n;
  }
  return Object.keys(out).length === 0 ? null : out;
}

/** Resolve `<DSH_HOME>` the same way the Harness does, without importing its package. */
export function resolveDshHome() {
  const configured = String(process.env.DSH_HOME ?? '').trim();
  if (configured) return resolve(configured);
  return join(homedir(), '.dsh');
}

/**
 * Normalize one raw config object.
 * @param {unknown} raw the row's `config` value.
 * @returns resolved config with clamped numbers and booleans.
 */
export function resolveConfig(raw) {
  const c = raw && typeof raw === 'object' ? raw : {};
  const execTimeoutMs = clampInt(c.execTimeoutMs, 1000, 600000, DEFAULTS.execTimeoutMs);
  const maxExecTimeoutMs = clampInt(c.maxExecTimeoutMs, execTimeoutMs, 600000, DEFAULTS.maxExecTimeoutMs);
  const dataDirRaw = typeof c.dataDir === 'string' ? c.dataDir.trim() : '';
  const dataDir = dataDirRaw === ''
    ? join(resolveDshHome(), 'context-mode')
    : (isAbsolute(dataDirRaw) ? resolve(dataDirRaw) : resolve(resolveDshHome(), dataDirRaw));
  const exemptTools = [...new Set([
    ...DEFAULT_EXEMPT_TOOLS,
    ...(Array.isArray(c.exemptTools)
      ? c.exemptTools.map((x) => String(x ?? '').trim()).filter(Boolean)
      : []),
  ])].slice(0, 128);
  return {
    dataDir,
    outputCap: clampInt(c.outputCap, 1024, 1048576, DEFAULTS.outputCap),
    injectionCapBytes: optionalByteLimit(c.injectionCapBytes),
    injectionCaps: normalizeInjectionCaps(c.injectionCaps),
    execPreviewBytes: clampInt(c.execPreviewBytes, 256, 65536, DEFAULTS.execPreviewBytes),
    execTimeoutMs,
    maxExecTimeoutMs,
    denyLargeRead: toBool(c.denyLargeRead, DEFAULTS.denyLargeRead),
    readDenyBytes: clampInt(c.readDenyBytes, 1024, 1048576, DEFAULTS.readDenyBytes),
    ownFileExempt: toBool(c.ownFileExempt, DEFAULTS.ownFileExempt),
  batchingGuidance: toBool(c.batchingGuidance, DEFAULTS.batchingGuidance),
    replace: toBool(c.replace, DEFAULTS.replace),
    replaceTriggerBytes: clampInt(c.replaceTriggerBytes, 1024, 1048576, DEFAULTS.replaceTriggerBytes),
    replaceReturnBytes: clampInt(c.replaceReturnBytes, 96, 65536, DEFAULTS.replaceReturnBytes),
    replaceChunkBytes: clampInt(c.replaceChunkBytes, 32, 4096, DEFAULTS.replaceChunkBytes),
    replaceMaxIndexBytes: clampInt(c.replaceMaxIndexBytes, 65536, 67108864, DEFAULTS.replaceMaxIndexBytes),
    maxChunkBytes: clampInt(c.maxChunkBytes, 256, 4096, DEFAULTS.maxChunkBytes),
    searchReplyHits: clampInt(c.searchReplyHits, 1, 50, DEFAULTS.searchReplyHits),
    searchPageSize: clampInt(c.searchPageSize, 1, 100, DEFAULTS.searchPageSize),
    snippetMaxBytes: clampInt(c.snippetMaxBytes, 200, 4096, DEFAULTS.snippetMaxBytes),
    snippetCodeMaxBytes: clampInt(c.snippetCodeMaxBytes, 200, 8192, DEFAULTS.snippetCodeMaxBytes),
    stateBudget: clampInt(c.stateBudget, 256, 8192, DEFAULTS.stateBudget),
    recallBudget: clampInt(c.recallBudget, 256, 8192, DEFAULTS.recallBudget),
    autoStateAfterCompaction: toBool(c.autoStateAfterCompaction, DEFAULTS.autoStateAfterCompaction),
    autoRecall: toBool(c.autoRecall, DEFAULTS.autoRecall),
    resumeHint: toBool(c.resumeHint, DEFAULTS.resumeHint),
    retentionDays: clampInt(c.retentionDays, 0, 3650, DEFAULTS.retentionDays),
    sizeCapBytes: clampInt(c.sizeCapBytes, 0, 1073741824, DEFAULTS.sizeCapBytes),
    indexFileMaxBytes: clampInt(c.indexFileMaxBytes, 1024, 67108864, DEFAULTS.indexFileMaxBytes),
    indexUrlMaxBytes: clampInt(c.indexUrlMaxBytes, 1024, 33554432, DEFAULTS.indexUrlMaxBytes),
    toolTimeoutMs: clampInt(c.toolTimeoutMs, 1000, 600000, DEFAULTS.toolTimeoutMs),
    exemptTools,
  };
}
