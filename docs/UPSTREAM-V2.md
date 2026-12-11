# Alignment with context-mode v2

Upstream moves; this table records, item by item, what this package mirrors,
what it deliberately leaves out, and why — so "did we miss something?" can be
answered without re-auditing both repositories.

Upstream baseline: `context-mode` 2.2.x (`src/core`, 18k lines of TypeScript).

## Matrix

| Area | Upstream v2 | This package | Status |
|---|---|---|---|
| Tool set | 9: `ctx_execute`, `ctx_batch`, `ctx_index`, `ctx_search`, `ctx_resume`, `ctx_stats`, `ctx_doctor`, `ctx_upgrade`, `ctx_purge` | 7: the same minus `ctx_doctor`/`ctx_upgrade` | Subset by intent: install, upgrade and health belong to the DSH Plugin Manager |
| Inline script tools | `ctx_execute` with a `file` argument; `ctx_batch` | same | Aligned |
| URL indexing | `ctx_index({url})` single URL, SSRF-guarded | same (plus `path`/`folder`/`text`) | Aligned; `folder` is ours |
| Multi-URL + concurrency + TTL cache | v1-only `ctx_fetch_and_index`; dropped in v2 | absent | Deliberate: v2 dropped it, we keep v2 semantics |
| Read gate | `policy/` parses Bash/PowerShell and shell-dump commands, denies over `readDenyBytes` | denies one unranged `read` of a large text file; ranged, media, own-file and storage-failure cases pass | Deliberate (see README, "Why shell parsing is not ported") |
| Output replace | PostToolUse: index the whole result over 4 KiB, return matched chunks + one pointer (`Cut, N B`) | same budgets (trigger 4096 / chunk 256 / return 1024) | Aligned |
| State block on compaction | `compaction/`: `WEIGHT`, `DECAY`, `MAX_CANDIDATES` 85/340, `POINTER_MIN` 640, section order | `lib/state.js` with the same constants | Aligned |
| Recall ranking | BM25 + MMR (0.7 relevance / 0.3 redundancy) | same (`lib/state.js`, `renderRecall`) | Aligned (0.2.0) |
| Session continuity | journal + post-compaction block + `ctx_resume` | same (`lib/journal.js`, `lib/state.js`, `ctx_resume`) | Aligned |
| Storage | SQLite + FTS5 (porter + trigram + fts5vocab), WAL, busy timeout | same on `node:sqlite` | Aligned |
| Corrupt database | `ops/db-heal.ts`: quarantine and rebuild | `openStore` renames to `context.db.corrupt-<stamp>` and rebuilds | Aligned for corruption; a stale schema still errors (no silent wipe on upgrade) |
| Write spool | `HOOK_SPOOL_DIR`, `SPOOL_CLAIM_STALE_MS` 30 s | `<project>/pending/events.jsonl`, claim + 30 s recovery | Aligned (0.2.0) |
| URL fetch guard | `sandbox/fetch.ts`: resolve-and-check every address, per-hop redirects, pinned connection, Fake-IP exemption | `lib/fetch-guard.js`: the same model | Aligned (0.2.0) |
| Child env | `sandbox/env.ts` strips preload-style variables | `lib/env.js`: subprocess path and shell path | Aligned (0.2.0) |
| Own instruction files | `policy/own-file.ts` lets skill/rule files through | `lib/own-file.js` + `ownFileExempt` | Aligned (0.2.0) |
| Host adapters (11 agents) | MCP servers and per-host hook scripts | none: one native DSH plugin | Not applicable |
| User deny/ask rules, subagent toolset resolution | read from each host's config | none | Not applicable: host policy, not a plugin's |
| Memory-file merging | indexes the host's own memory files | none | Not ported: DSH has no memory-file convention |
| Background executions | process handle kept after the call | none | Not ported |
| Installer / doctor / upgrade | `ops/*`, `cli` | none | Replaced by the DSH Plugin Manager |
| Web panel, i18n | none | header savings chip, stats route, zh + en | Ours only |
| Tests | host-level e2e + unit | 87 `node --test` cases | Ours only in this form |

## Where the five 0.2.0 patches came from

| Patch | Upstream v2 source | Our file | Test |
|---|---|---|---|
| SSRF guard | `src/core/sandbox/fetch.ts` | `lib/fetch-guard.js` | `test/fetch-guard.test.js` |
| Corrupt-DB self-heal | `src/core/ops/db-heal.ts` | `lib/db.js` (`isCorruptError`, `quarantine`, `openOnce`) | `test/db-heal.test.js` |
| Journal spool | `src/core/hooks/spool.ts`, `HOOK_SPOOL_DIR` | `lib/journal.js` (`spoolAppend`, `drainSpool`), drained in `openStore` | `test/spool.test.js` |
| MMR recall/state | `src/core/compaction/recall.ts` | `lib/state.js` (`tokenSet`, `jaccard`, `maxSimilarity`) | `test/mmr.test.js` |
| Preload env scrub | `src/core/sandbox/env.ts` | `lib/env.js`, `lib/exec.js` | `test/env.test.js`, `test/shell-env.test.js` |
| Own-file exemption | `src/core/policy/own-file.ts` | `lib/own-file.js`, `lib/hooks/policy.js` | `test/own-file.test.js` |

## When upstream bumps a major version

1. Diff `src/core/contracts/constants.ts` against the table above (`TOOL_ORDER`, `OUTPUT_CAP`, `REPLACE_*`, `STATE_BUDGET`, `WEIGHT`, `DECAY`, `MMR_*`).
2. Read `src/core/policy/read-deny.ts` + `decide.ts` for a new deny shape worth mirroring.
3. Check `src/core/ops/db-heal.ts`, `hooks/spool.ts`, `sandbox/fetch.ts`, `sandbox/env.ts` for new failure modes.
4. `node --test` — 87 cases; any golden-output change means a budget changed.

The reasons for the deliberate gaps, and the numbers that would justify
reversing them, are in README → "Why shell parsing is not ported".
