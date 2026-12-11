/**
 * Project resolution: which SQLite database a call belongs to.
 *
 * One database per Git common directory (all linked worktrees share it), keyed
 * by the first 16 hex characters of `sha256(realpath(gitCommonDir))`. A folder
 * outside Git is its own project. This is the same shape context-mode uses, so
 * a ported database keeps its identity if someone moves one over.
 */

import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

const PROJECT_KEY_HEX_LEN = 16;
const WIN = process.platform === 'win32';

/** `realpathSync.native` when the path exists, otherwise an absolute resolve. */
export function realpathOr(path) {
  try {
    return realpathSync.native(path);
  } catch {
    return resolve(path);
  }
}

/** First 16 hex characters of the SHA-256 of a string. */
export function shortHash(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex').slice(0, PROJECT_KEY_HEX_LEN);
}

/**
 * Walk up from `start` to the nearest Git worktree.
 * @returns `{ worktree, commonDir }`, or `null` outside Git.
 */
export function findGit(start) {
  let dir = realpathOr(start);
  for (;;) {
    const dotGit = join(dir, '.git');
    let kind = null;
    try {
      const st = statSync(dotGit);
      kind = st.isDirectory() ? 'dir' : st.isFile() ? 'file' : null;
    } catch {
      kind = null;
    }
    if (kind === 'dir' && existsSync(join(dotGit, 'HEAD'))) {
      return { worktree: dir, commonDir: dotGit };
    }
    if (kind === 'file') {
      let gitdir = null;
      try {
        const match = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGit, 'utf8'));
        if (match) gitdir = realpathOr(resolve(dir, match[1].trim()));
      } catch {
        gitdir = null;
      }
      if (gitdir !== null) {
        const commonFile = join(gitdir, 'commondir');
        let commonDir = gitdir;
        if (existsSync(commonFile)) {
          try {
            const target = readFileSync(commonFile, 'utf8').trim();
            if (target !== '') commonDir = realpathOr(resolve(gitdir, target));
          } catch {
            /* keep gitdir */
          }
        }
        return { worktree: dir, commonDir };
      }
    }
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/**
 * Resolve the database identity for one session directory.
 * @param {string} cwd the session's current directory.
 * @param {string} dataDir plugin data root.
 */
export function resolveProject(cwd, dataDir) {
  const base = realpathOr(cwd);
  const git = findGit(base);
  const worktree = git === null ? base : git.worktree;
  const commonDir = git === null ? base : git.commonDir;
  const key = shortHash(commonDir);
  const projectDir = join(dataDir, 'projects', key);
  return {
    cwd: base,
    worktree,
    commonDir,
    key,
    projectDir,
    dbPath: join(projectDir, 'context.db'),
  };
}

/**
 * Realpath-component containment, never a string prefix.
 * On Windows the comparison is case-insensitive because the filesystem is.
 */
export function isInside(root, candidate) {
  const a = realpathOr(root);
  const b = realpathOr(candidate);
  if (a === b) return true;
  const prefix = a.endsWith(sep) ? a : a + sep;
  if (WIN) return b.toLowerCase().startsWith(prefix.toLowerCase());
  return b.startsWith(prefix);
}

/** Resolve a model-supplied path against the session directory. */
export function resolvePath(cwd, path) {
  return isAbsolute(path) ? resolve(path) : resolve(cwd, path);
}

/** Forward-slash label of `abs` relative to `root` (the stored label spelling). */
export function pathLabel(root, abs) {
  const rel = relative(root, abs);
  const label = rel === '' ? '.' : rel;
  return label.split(sep).join('/');
}

/** A file name for a source label, at most `max` characters. */
export function firstLineLabel(text, max = 80) {
  const s = String(text ?? '');
  const nl = s.indexOf('\n');
  const line = (nl < 0 ? s : s.slice(0, nl)).trim();
  const chars = Array.from(line);
  return chars.length <= max ? line : chars.slice(0, max).join('');
}