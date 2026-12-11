/**
 * dsh-context-mode — a native DeepSeek Harness Host plugin.
 *
 * Seven tools (ctx_execute, ctx_batch, ctx_index, ctx_search, ctx_resume,
 * ctx_stats, ctx_purge), one static prompt section, and four hooks: a pre-read
 * gate, a post-result index-and-replace pass, journal observers, and the
 * post-compaction state/recall injection.
 *
 * Everything registered here belongs to this plugin's Cordis context, so
 * disabling the plugin removes its tools and listeners and closes no foreign
 * resource. No timers run; no module-level handle stays open.
 */

import { resolveConfig } from './lib/config.js';
import { createLogger } from './lib/log.js';
import { probeStorage } from './lib/db.js';
import { buildToolDefs } from './lib/tools/registry.js';
import { buildPolicyHook } from './lib/hooks/policy.js';
import { buildReplaceHook } from './lib/hooks/replace.js';
import { buildJournalHooks } from './lib/hooks/journal.js';
import { buildCompactionHooks } from './lib/hooks/compact.js';
import { buildStatsRoute } from './lib/route.js';
import { instructions } from './lib/prompt.js';

/** The Cordis row name; keep it stable — the patch inserts this id. */
export const name = 'context-mode';

/** Hard dependencies: a profile without these keeps the plugin inactive. */
export const inject = ['tools', 'systemPrompt', 'workingDirectory'];

const VERSION = '0.2.0';

/**
 * Plugin entry.
 * @param {object} ctx the Cordis plugin context.
 * @param {object} [config] the row's resolved config (plain object; every field is optional).
 */
export function apply(ctx, config = {}) {
  const cfg = resolveConfig(config);
  const log = createLogger(ctx, cfg.dataDir);
  log.info(`dsh-context-mode ${VERSION}: dataDir=${cfg.dataDir}`);

  // Capability check runs once and never blocks activation: tools fail with one
  // actionable line when storage is unusable.
  probeStorage()
    .then((capability) => {
      if (!capability.ok) log.warn(`storage unavailable: ${capability.reason}`);
      else log.info('storage ok (node:sqlite, FTS5, trigram, fts5vocab)');
    })
    .catch((error) => log.warn(`storage probe failed: ${error?.message ?? error}`));

  // 1. Tools.
  for (const definition of buildToolDefs({ ctx, cfg, log })) {
    try {
      const dispose = ctx.tools.register(definition);
      if (typeof ctx.effect === 'function') ctx.effect(() => dispose);
    } catch (error) {
      log.error(`tool ${definition.name} was not registered`, error);
    }
  }

  // 2. Static prompt section (never derived from session state: that would
  //    invalidate the provider's cached prompt prefix on every step).
  let order = 999;
  try {
    const bashOrder = ctx.systemPrompt.getSectionOrder('TOOL_BASH');
    if (Number.isFinite(bashOrder)) order = bashOrder - 1;
  } catch {
    /* keep the fallback order */
  }
  try {
    ctx.systemPrompt.section({
      name: 'context-mode:instructions',
      order,
      text: instructions({ batchingGuidance: cfg.batchingGuidance }),
    });
  } catch (error) {
    log.error('prompt section was not registered', error);
  }

  // 2b. Optional read-only route for the session header chip. The plugin stays
  //     usable where no Web server exists, so this is looked up, not injected.
  //
  // Registration is deferred when the Web host is not in the registry yet: a
  // plain ctx.get() at apply time returns undefined during a partial mount and
  // the chip would then poll a 404 forever.
  const attachStatsRoute = () => {
    try {
      const lookup = (name) => (typeof ctx.get === 'function' ? ctx.get(name) : undefined);
      const host = [lookup('webServer'), lookup('fetch')].find((face) => face?.register !== undefined);
      if (host === undefined) return false;
      const route = buildStatsRoute({ ctx, cfg, log });
      const dispose = () => host.register(route, 'context-mode: stats route');
      if (typeof ctx.effect === 'function') ctx.effect(dispose);
      else dispose();
      log.info('stats route registered for the header chip');
      return true;
    } catch (error) {
      log.warn(`stats route was not registered: ${error?.message ?? error}`);
      return false;
    }
  };

  if (!attachStatsRoute() && typeof ctx.inject === 'function') {
    try {
      ctx.inject(['webServer'], () => {
        attachStatsRoute();
      });
    } catch (error) {
      log.info(`no web server in this composition: ${error?.message ?? error}`);
    }
  }

  // 3. Hooks. Each one fails open; none may break a tool call.
  try {
    ctx.on('tools/pre-execute', buildPolicyHook({ ctx, cfg, log }));
    ctx.on('tools/post-execute', buildReplaceHook({ ctx, cfg, log }));
  } catch (error) {
    log.error('tool hooks were not registered', error);
  }

  try {
    const journal = buildJournalHooks({ ctx, cfg, log });
    ctx.on('tools/result', journal.onResult);
    ctx.on('agent/inbox/claimed', journal.onClaimed);
  } catch (error) {
    log.error('journal hooks were not registered', error);
  }

  try {
    const compaction = buildCompactionHooks({ ctx, cfg, log });
    ctx.on('session/event', compaction.onSessionEvent);
    ctx.on('agent/created', compaction.onAgentCreated);
    ctx.on('agent/inbox/claimed', compaction.onClaimed);
  } catch (error) {
    log.error('compaction hooks were not registered', error);
  }

  log.info(`dsh-context-mode ${VERSION} ready`);
}