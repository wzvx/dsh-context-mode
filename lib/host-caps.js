/**
 * Effective host/plugin caps used by the net-saved estimate.
 *
 * The built-in shell executors (`pwsh-sandbox` on Windows, `bash-sandbox` on
 * POSIX) carry a live `maxOutputBytes` setting, editable under 插件 → 终端.
 * It is a *per-stream* byte cap (stdout and stderr are capped separately), and
 * both default to 64,000. The journal records one combined byte count per tool
 * call, and the final rendered result adds truncation notices/headers/status
 * markers, so the per-result value used by `capsFor` is twice that number plus
 * a fixed formatting headroom.
 *
 * `fl_bash` comes from dsh-flash-presets' `fl-bash` component. It does not use
 * either DSH shell executor; its own `maxOutputBytes` (default 30,000 per
 * stream) applies and is exposed through the same settings service under the
 * `fl-bash` namespace. It is shown only when that descriptor exists.
 *
 * This module only describes the estimate. It never truncates tool output and
 * never writes the setting. When the settings service is absent or a value is
 * invalid, the defaults below are used.
 */

import {
  CAPS,
  DEFAULT_FL_BASH_MAX_OUTPUT_BYTES,
  DEFAULT_SHELL_MAX_OUTPUT_BYTES,
  shellResultCapBytes,
} from './usage.js';

const SHELL_NAMESPACES = Object.freeze([
  Object.freeze({ ns: 'pwsh-sandbox', tool: 'pwsh', aliases: Object.freeze(['pwsh', 'powershell']) }),
  Object.freeze({ ns: 'bash-sandbox', tool: 'bash', aliases: Object.freeze(['bash']) }),
]);

const PLUGIN_SHELL_NAMESPACES = Object.freeze([
  Object.freeze({
    ns: 'fl-bash',
    tool: 'fl_bash',
    aliases: Object.freeze(['fl_bash']),
    defaultPerStreamBytes: DEFAULT_FL_BASH_MAX_OUTPUT_BYTES,
  }),
]);

function positiveInt(value) {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : null;
}

/** Read the optional DSH settings service without making stats depend on it. */
function descriptorsOf(ctx) {
  try {
    const settings = ctx && typeof ctx.get === 'function' ? ctx.get('settings') : undefined;
    if (!settings || typeof settings.describe !== 'function') return [];
    const list = settings.describe();
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

/**
 * Resolve the live host/plugin caps for one stats snapshot.
 *
 * @param {object|null|undefined} ctx plugin context (may be absent in pure callers)
 * @returns {{ tools: Record<string, number>, shells: {tool: string, perStreamBytes: number, source: 'settings'|'default'|'plugin-settings'|'plugin-default'}[], terminalBytes: number, readBytes: number, webChars: number, searchBytes: number }}
 */
export function resolveHostCaps(ctx) {
  const descriptors = descriptorsOf(ctx);
  // On a live host list only the DSH shell executors that are actually mounted;
  // when the service is unavailable show the defaults the estimate falls back to.
  const anyKnown = SHELL_NAMESPACES.some((entry) => descriptors.some((d) => d && d.ns === entry.ns));
  const tools = {};
  const shells = [];
  for (const entry of SHELL_NAMESPACES) {
    const descriptor = descriptors.find((d) => d && d.ns === entry.ns);
    const configured = positiveInt(descriptor?.value?.maxOutputBytes);
    const perStreamBytes = configured ?? DEFAULT_SHELL_MAX_OUTPUT_BYTES;
    for (const alias of entry.aliases) tools[alias] = shellResultCapBytes(perStreamBytes);
    if (descriptor === undefined && anyKnown) continue;
    shells.push({ tool: entry.tool, perStreamBytes, source: configured === null ? 'default' : 'settings' });
  }
  for (const entry of PLUGIN_SHELL_NAMESPACES) {
    const descriptor = descriptors.find((d) => d && d.ns === entry.ns);
    const configured = positiveInt(descriptor?.value?.maxOutputBytes);
    const perStreamBytes = configured ?? entry.defaultPerStreamBytes;
    for (const alias of entry.aliases) tools[alias] = shellResultCapBytes(perStreamBytes);
    // A plugin that is not mounted has no descriptor and no tool rows; keep the
    // default in `tools` for old rows but do not advertise it in the chip line.
    if (descriptor === undefined) continue;
    shells.push({ tool: entry.tool, perStreamBytes, source: configured === null ? 'plugin-default' : 'plugin-settings' });
  }
  return {
    tools,
    shells,
    terminalBytes: CAPS.terminal,
    readBytes: CAPS.read,
    webChars: CAPS.web,
    searchBytes: CAPS.search,
  };
}

/** Defaults used when no live DSH settings can be read. */
export const DEFAULT_HOST_CAPS = Object.freeze(resolveHostCaps(null));
