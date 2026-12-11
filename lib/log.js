/**
 * Best-effort logging. The Host logger is not guaranteed to persist, so errors
 * also go to `<dataDir>/context-mode.log`, capped at 1 MiB (the file is
 * truncated, never rotated, to keep one predictable path).
 */

import { appendFileSync, mkdirSync, statSync, truncateSync } from 'node:fs';
import { join } from 'node:path';

const MAX_LOG_BYTES = 1048576;

/**
 * @param {object} ctx the plugin context.
 * @param {string} dataDir plugin data root.
 */
export function createLogger(ctx, dataDir) {
  const file = join(dataDir, 'context-mode.log');
  let broken = false;
  const debug = String(process.env.CTX_MODE_DEBUG ?? '') === '1';

  const write = (level, message) => {
    if (broken) return;
    try {
      mkdirSync(dataDir, { recursive: true });
      try {
        if (statSync(file).size > MAX_LOG_BYTES) truncateSync(file, 0);
      } catch {
        /* the file does not exist yet */
      }
      appendFileSync(file, `${new Date().toISOString()} ${level} ${message}\n`);
    } catch {
      broken = true;
    }
  };

  const host = (level, message) => {
    try {
      const fn = ctx?.logger?.[level];
      if (typeof fn === 'function') fn.call(ctx.logger, message);
    } catch {
      /* logging must never break activation */
    }
  };

  return {
    file,
    /** Activation and lifecycle notes. */
    info(message) {
      if (debug) write('info', message);
      host('info', message);
    },
    /** Recoverable problems (a skipped index, a failed replace). */
    warn(message) {
      write('warn', message);
      host('warn', message);
    },
    /** Failures with a stack. */
    error(message, error) {
      const detail = error && (error.stack || error.message) ? `: ${error.stack || error.message}` : '';
      write('error', message + detail);
      host('warn', message);
    },
    debug(message) {
      if (debug) write('debug', message);
    },
  };
}