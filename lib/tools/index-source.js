/**
 * `ctx_index`: store a file, folder, text or URL in the project index.
 *
 * Indexing is what makes the rest cheap: once a page or a file is stored, the
 * model can ask for the matching parts instead of reading it whole.
 */

import { TextDecoder } from 'node:util';
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, extname, join, resolve } from 'node:path';
import { chunkText } from '../chunk.js';
import { guardedFetch } from '../fetch-guard.js';
import { buildUnits } from '../units.js';
import { insertSource } from '../store.js';
import { appendEvent } from '../journal.js';
import { htmlToText } from '../html.js';
import { isInside, pathLabel } from '../project.js';
import { byteLen } from '../util.js';
import { agentName, fail, projectOf, sessionIdOf, textOutput, withProjectStore } from './common.js';

const SKIP_DIRS = new Set(['.git', 'node_modules', '.venv', 'venv', '__pycache__', '.next', '.cache', '.turbo']);
const MAX_FILES = 2000;
const MAX_FOLDER_BYTES = 33554432;
const MD_EXT = new Set(['.md', '.mdx', '.markdown', '.mdown']);

function chunkKindOf(label) {
  return MD_EXT.has(extname(label).toLowerCase()) ? 'md' : 'text';
}

function readUtf8(file, maxBytes) {
  let stat;
  try {
    stat = statSync(file);
  } catch {
    return null;
  }
  if (!stat.isFile() || stat.size > maxBytes) return null;
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(file));
  } catch {
    return null;
  }
}

/** Recursively list indexable files, skipping dependency/cache directories. */
function walkFolder(root, maxFiles) {
  const out = [];
  const stack = [root];
  while (stack.length > 0 && out.length < maxFiles) {
    const dir = stack.pop();
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (out.length >= maxFiles) break;
      const abs = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) stack.push(abs);
        continue;
      }
      if (!entry.isFile()) continue;
      try {
        const real = realpathSync.native(abs);
        if (!isInside(root, real)) continue;
      } catch {
        continue;
      }
      out.push(abs);
    }
  }
  return out;
}

function storeOne(store, { sessionId, worktree, agent, label, text, sourceKind, chunkKind }) {
  const chunks = chunkText(text, chunkKind === 'md' ? 'md' : 'text', 4096);
  if (chunks.length === 0) return { chunks: 0, bytes: 0 };
  insertSource(store, {
    sessionId,
    worktree,
    agent,
    kind: sourceKind,
    label,
    chunks,
    units: buildUnits(text).slice(0, 20000),
    origin: 'index',
  });
  return { chunks: chunks.length, bytes: byteLen(text) };
}

async function fetchText(url, maxBytes) {
  // Redirects are followed hop by hop with the SSRF guard re-run on each one.
  const response = await guardedFetch(url, { maxBytes });
  if (response.status < 200 || response.status > 299) {
    throw new Error(`URL returned HTTP ${response.status}.`);
  }
  const type = String(response.headers['content-type'] ?? '').toLowerCase();
  const raw = response.text;
  const clipped = raw.length > maxBytes * 4 ? raw.slice(0, maxBytes * 4) : raw;
  if (type.includes('html') || /^\s*(<!doctype html|<html)/i.test(clipped)) {
    return { text: htmlToText(clipped).text, raw: clipped, url: response.url || url, html: true };
  }
  return { text: clipped, raw: clipped, url: response.url || url, html: false };
}

/**
 * Build the `ctx_index` tool definition.
 * @param {{ ctx: object, cfg: object, log: object }} deps
 */
export function buildIndexTool({ ctx, cfg }) {
  return {
    name: 'ctx_index',
    description:
      'Store content in the project index so it can be searched later instead of read whole. Exactly one of: `path` (one local file), '
      + '`folder` (a local directory, dependency/cache folders skipped), `text` (raw text, with an optional `source` label), '
      + 'or `url` (fetched, converted to readable text, raw HTML kept as a second source). Use it for docs or large files you will '
      + 'query more than once, then use ctx_search. Returns the label and how many chunks were stored.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        path: { type: 'string', description: 'One local file to index, relative to the session directory or absolute.' },
        folder: { type: 'string', description: 'A local directory to index recursively (at most 2000 files).' },
        text: { type: 'string', description: 'Raw text to index. Pair with `source` so the label is recognisable.' },
        source: { type: 'string', description: 'Label for indexed text. Defaults to "content"; a .md label indexes as Markdown.' },
        url: { type: 'string', description: 'An http(s) URL to fetch (20 s timeout), convert to text and index.' },
      },
    },
    output: textOutput(),
    timeoutMs: Math.min(cfg.toolTimeoutMs, 120000),
    isConcurrencySafe: false,
    async execute(args, exec) {
      const modes = ['path', 'folder', 'text', 'url'].filter((key) => typeof args?.[key] === 'string');
      if (modes.length !== 1) fail('Pass exactly one of path, folder, text or url.');
      const mode = modes[0];
      const project = projectOf(ctx, exec, cfg);
      const sessionId = sessionIdOf(exec);
      const agent = agentName();
      const worktree = project.worktree;

      // Read or fetch first, so the store transaction stays short and synchronous.
      let plan;
      if (mode === 'path') {
        const given = String(args.path);
        const abs = resolve(project.cwd, given);
        if (!existsSync(abs)) fail(`Path ${JSON.stringify(given)} does not exist. Fix: pass an existing file, or use ctx_execute.`);
        const text = readUtf8(abs, cfg.indexFileMaxBytes);
        if (text === null) fail(`Cannot index ${JSON.stringify(given)}: it is binary or larger than ${cfg.indexFileMaxBytes} B.`);
        const label = typeof args.source === 'string' && args.source.trim() !== '' ? args.source.trim() : pathLabel(worktree, abs);
        plan = { kind: 'single', label, text, sourceKind: 'path', chunkKind: chunkKindOf(label), path: abs };
      } else if (mode === 'folder') {
        const given = String(args.folder);
        const abs = resolve(project.cwd, given);
        if (!existsSync(abs)) fail(`Folder ${JSON.stringify(given)} does not exist.`);
        let stat;
        try {
          stat = statSync(abs);
        } catch {
          fail(`Folder ${JSON.stringify(given)} cannot be read.`);
        }
        if (!stat.isDirectory()) fail(`Path ${JSON.stringify(given)} is not a folder.`);
        const items = [];
        let bytes = 0;
        for (const file of walkFolder(abs, MAX_FILES)) {
          if (bytes >= MAX_FOLDER_BYTES) break;
          const text = readUtf8(file, cfg.indexFileMaxBytes);
          if (text === null) continue;
          const label = pathLabel(worktree, file) || basename(file);
          items.push({ label, text, chunkKind: chunkKindOf(label) });
          bytes += byteLen(text);
        }
        plan = { kind: 'folder', label: pathLabel(worktree, abs) || basename(abs), items, path: abs };
      } else if (mode === 'text') {
        const label = typeof args.source === 'string' && args.source.trim() !== '' ? args.source.trim() : 'content';
        plan = { kind: 'single', label, text: String(args.text), sourceKind: 'content', chunkKind: chunkKindOf(label), path: null };
      } else {
        const url = String(args.url);
        if (!/^https?:\/\//i.test(url)) fail('url must start with http:// or https://.');
        let page;
        try {
          page = await fetchText(url, cfg.indexUrlMaxBytes);
        } catch (error) {
          fail(`Could not fetch ${JSON.stringify(url)}: ${error?.message ?? error}.`);
        }
        plan = { kind: 'url', label: page.url, page, path: null };
      }

      return withProjectStore(ctx, exec, cfg, (store) => {
        if (plan.kind === 'single') {
          const indexed = storeOne(store, {
            sessionId, worktree, agent, label: plan.label, text: plan.text,
            sourceKind: plan.sourceKind, chunkKind: plan.chunkKind,
          });
          const reply = `Indexed 1 source(s), ${indexed.chunks} chunk(s) from ${plan.label}.`;
          appendEvent(store, {
            sessionId, worktree, agent, kind: 'index', tool: 'ctx_index', key: plan.label, path: plan.path,
            bytes: indexed.bytes, sandboxBytes: indexed.bytes, returnedBytes: byteLen(reply),
          });
          return { text: reply };
        }
        if (plan.kind === 'folder') {
          let sources = 0;
          let chunks = 0;
          let bytes = 0;
          for (const item of plan.items) {
            const indexed = storeOne(store, {
              sessionId, worktree, agent, label: item.label, text: item.text,
              sourceKind: 'path', chunkKind: item.chunkKind,
            });
            if (indexed.chunks === 0) continue;
            sources += 1;
            chunks += indexed.chunks;
            bytes += indexed.bytes;
          }
          const reply = `Indexed ${sources} source(s), ${chunks} chunk(s) from ${plan.label}.`;
          appendEvent(store, {
            sessionId, worktree, agent, kind: 'index', tool: 'ctx_index', key: plan.label, path: plan.path,
            bytes, sandboxBytes: bytes, returnedBytes: byteLen(reply),
          });
          return { text: reply };
        }
        let sources = 0;
        let chunks = 0;
        const primary = storeOne(store, {
          sessionId, worktree, agent, label: plan.label, text: plan.page.text,
          sourceKind: 'url', chunkKind: 'md',
        });
        sources += primary.chunks > 0 ? 1 : 0;
        chunks += primary.chunks;
        if (plan.page.html && plan.page.raw !== plan.page.text && byteLen(plan.page.raw) <= cfg.indexUrlMaxBytes * 4) {
          const raw = storeOne(store, {
            sessionId, worktree, agent, label: `${plan.label} (raw)`, text: plan.page.raw,
            sourceKind: 'content', chunkKind: 'text',
          });
          sources += raw.chunks > 0 ? 1 : 0;
          chunks += raw.chunks;
        }
        const reply = `Indexed ${sources} source(s), ${chunks} chunk(s) from ${plan.label}.`;
        appendEvent(store, {
          sessionId, worktree, agent, kind: 'index', tool: 'ctx_index', key: plan.label, path: null,
          bytes: primary.bytes, sandboxBytes: primary.bytes, returnedBytes: byteLen(reply),
        });
        return { text: reply };
      });
    },
  };
}
