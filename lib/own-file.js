/**
 * "Own file": the agent's own instruction and skill files.
 *
 * Ported from context-mode v2 `src/core/policy/own-file.ts`. A skill body or a
 * rule file is an instruction the agent must be able to read whole; the read
 * deny and the output replace exist for *data*, not for the rules that tell the
 * agent how to work. Media files are exempt for the same reason.
 */

import { realpathSync } from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';

const INSTRUCTION_BASENAMES = new Set(['skill.md', 'agents.md', 'claude.md', 'dsh.md']);

function realOrResolve(path) {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

/**
 * @param {string} file absolute or cwd-relative path under test.
 * @param {string} dataDir this plugin's data root (`<DSH_HOME>/context-mode`).
 * @returns {boolean} true when the file is an instruction file or lives in the
 *   skills tree, so the whole text must reach the model.
 */
export function isOwnFile(file, dataDir) {
  if (typeof file !== 'string' || file === '') return false;
  const abs = realOrResolve(file);
  const lower = abs.toLowerCase();
  if (INSTRUCTION_BASENAMES.has(basename(lower))) return true;
  if (typeof dataDir !== 'string' || dataDir === '') return false;
  const home = dirname(realOrResolve(dataDir));
  const skills = join(home, 'skills').toLowerCase();
  return lower === skills || lower.startsWith(skills + sep);
}
