/**
 * `tools/pre-execute` gate: deny one unranged read of a large text file.
 *
 * This is the only pre-call rule. Large command and web output is handled after
 * the run (the size is known there, and nothing is guessed), so curl/build/
 * shell-dump denials are deliberately not ported.
 */

import { closeSync, openSync, readSync, statSync } from 'node:fs';
import { isOwnFile } from '../own-file.js';
import { extname } from 'node:path';
import { probeStorage } from '../db.js';
import { resolvePath } from '../project.js';
import { sessionCwd } from '../tools/common.js';

const MEDIA_SIGNATURES = [
  { exts: ['.png'], bytes: [0x89, 0x50, 0x4e, 0x47] },
  { exts: ['.jpg', '.jpeg'], bytes: [0xff, 0xd8, 0xff] },
  { exts: ['.gif'], bytes: [0x47, 0x49, 0x46] },
  { exts: ['.webp'], bytes: [0x52, 0x49, 0x46, 0x46] },
  { exts: ['.pdf'], bytes: [0x25, 0x50, 0x44, 0x46] },
];

function magicMatches(file, signature) {
  let fd;
  try {
    fd = openSync(file, 'r');
    const head = Buffer.alloc(12);
    const read = readSync(fd, head, 0, 12, 0);
    if (read < signature.length) return false;
    return signature.every((byte, index) => head[index] === byte);
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        /* ignore */
      }
    }
  }
}

/** Extension and magic bytes must agree on one media type. */
function isMedia(file) {
  const ext = extname(file).toLowerCase();
  const entry = MEDIA_SIGNATURES.find((candidate) => candidate.exts.includes(ext));
  return entry !== undefined && magicMatches(file, entry.bytes);
}

function present(value) {
  return value !== undefined && value !== null;
}

function denyReason(size, file) {
  return `context-mode: ${size}-byte file, over the one-read limit. `
    + `Read it with offset and limit, or run ctx_execute({language:"shell",code:${JSON.stringify(`sed -n '1,200p' ${JSON.stringify(file)}`)},file:${JSON.stringify(file)},intent:"state what you need"}).`;
}

/**
 * Build the pre-execute listener.
 * @param {{ ctx: object, cfg: object, log: object }} deps
 */
export function buildPolicyHook({ ctx, cfg, log }) {
  return async function policy(exec, next) {
    try {
      if (cfg.denyLargeRead !== true) return next();
      if (exec?.name !== 'read') return next();
      const args = exec.arguments ?? {};
      if (present(args.offset) || present(args.limit)) return next();
      const given = typeof args.file_path === 'string' ? args.file_path : typeof args.path === 'string' ? args.path : '';
      if (given === '') return next();
      const file = resolvePath(sessionCwd(ctx, exec), given);
      let stat;
      try {
        stat = statSync(file);
      } catch {
        return next();
      }
      if (!stat.isFile() || stat.size <= cfg.readDenyBytes) return next();
      if (isMedia(file)) return next();
      if (cfg.ownFileExempt !== false && isOwnFile(file, cfg.dataDir)) return next();
      const capability = await probeStorage();
      if (!capability.ok) return next();
      return {
        kind: 'deny',
        reason: denyReason(stat.size, file),
        info: { name: 'ContextModeReadTooLarge', code: 'CTX_READ_TOO_LARGE' },
      };
    } catch (error) {
      log.warn(`pre-execute gate failed open: ${error?.message ?? error}`);
      return next();
    }
  };
}