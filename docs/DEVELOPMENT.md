# dsh-context-mode — development handoff

> Project memory for the next development session. Update it when you ship or when you switch
> topics; start every new session by reading this file, then `CHANGELOG.md` and `git log --oneline -10`.
> Last updated: 2026-12-17 (0.5.1 release: live DSH / fl-bash shell caps, formatting headroom, and chip copy). Written in English on purpose: it is read by agents first.

## 1. Status

| Item | Value |
|---|---|
| Repo path | `C:\\Users\\Administrator\\Documents\\dsh-context-mode\\dsh-context-mode` |
| Version | `0.5.1` (`package.json`) |
| Git / remote | `main` → `origin` `https://github.com/wzvx/dsh-context-mode.git`; releases are GitHub tags/releases |
| npm | `"private": true`, not published: the public npm name belongs to an unrelated project; releases are GitHub tags + source tarballs |
| Tests | `node --test` → **137 passed / 0 failed** across 21 files |
| Runtime | Node **≥24.15** (`node:sqlite` with FTS5, trigram and fts5vocab) |
| Runtime dependencies | none |
| License | Elastic License 2.0 (derivative work, see `NOTICE`) |
| Upstream reference | `../context-mode` — a local clone of mksglu/context-mode v2.2.x, used for comparison only; **never edit it** |
| Companion doc | `docs/UPSTREAM-V2.md` — item-by-item parity with upstream v2 and the bump checklist |

## 2. Architecture map

| Area | Files | Responsibility |
|---|---|---|
| Entry | `index.js` | Registers the seven `ctx_*` tools, one system-prompt section, the `/api/dsh-context-mode/stats` route, and six event hooks |
| Client | `client.js`, `locale/{en,zh}.json` | Conversation-scoped session-header savings chip; i18n strings |
| Bundle patch | `cordis.patch.yml` | Inserts the plugin as the `context-mode` row of a profile |
| Storage | `lib/db.js`, `lib/schema.js`, `lib/store.js` | Open/close, WAL + busy timeout, schema version (v2 adds `events.batch_size`; v3 adds `sources.origin` / `access_count` / `content_hash` / `duplicate_of` — migrated with `ALTER TABLE` plus a one-time backfill, never rebuilt), corrupt-DB quarantine and rebuild, source/chunk CRUD, retrieval access marking, retention sweep, short source handles (`s8`) |
| Events | `lib/journal.js` | Event rows, durable spool, `canonicalKey` for command dedup |
| Retrieval | `lib/fts.js`, `lib/search.js`, `lib/select.js`, `lib/snippet.js`, `lib/units.js`, `lib/chunk.js`, `lib/html.js` | FTS5 (porter + trigram), RRF fusion, whole-chunk selection, snippet budgets, chunking, HTML→text |
| Context state | `lib/state.js` | Post-compaction state block and prompt recall: weights, decay, per-section quota, MMR dedupe |
| Guards | `lib/fetch-guard.js`, `lib/env.js`, `lib/own-file.js` | SSRF-safe fetching, preload-env neutralisation, "own instruction file" detection |
| Hooks | `lib/hooks/policy.js`, `replace.js`, `journal.js`, `compact.js` | `tools/pre-execute`, `tools/post-execute`, `tools/result` + `agent/inbox/claimed`, `session/event` + `agent/created` |
| Tools | `lib/tools/*` | One builder per tool plus `registry.js` and shared helpers |
| Plumbing | `lib/config.js`, `lib/project.js`, `lib/route.js`, `lib/lineage.js`, `lib/report.js`, `lib/prompt.js`, `lib/log.js`, `lib/util.js` | Config normalisation, project identity, stats route, conversation lineage, stats table, prompt text, logging, helpers |
| Tests | `test/*` | 19 files, 122 cases, including byte-level golden assertions |

Data layout (all local, per project):

```text
<DSH_HOME>/context-mode/projects/<hash>/context.db            # SQLite, WAL mode
<DSH_HOME>/context-mode/projects/<hash>/pending/events.jsonl  # spool for rows that could not be written
```

`<DSH_HOME>` is resolved the way DSH resolves it (`DSH_HOME` env first, then `~/.dsh`). `<hash>` is the first 16 hex characters of `sha256(realpath(gitCommonDir))`, so every worktree of one repository shares a database and different repositories never mix.

Every tool call opens the store, works, and closes it. There is deliberately **no long-lived connection or cache**: it keeps concurrent sessions/processes from fighting over a handle, and it gives the spool a natural replay point.

## 3. Tools and their contract

| Tool | What it does | Constraints that matter |
|---|---|---|
| `ctx_execute` | Runs a script/file in the project directory; returns a bounded reply, indexes the rest | Languages `shell`, `javascript`, `typescript`, `python`, `powershell`; `file` exposes the path as `CTX_FILE`; timeouts 120 s default / 600 s max; output over 16 KiB is indexed and returned as matching chunks + pointer |
| `ctx_batch` | Runs several commands, indexes each output, answers several queries in one call | Same shell/limits as `ctx_execute` |
| `ctx_index` | Stores a path, folder, raw text or URL in the project index | URL mode is SSRF-guarded (public http(s) only, 20 s timeout, 2 MiB cap); folder mode skips dependency/cache folders |
| `ctx_search` | Relevance search, source card, ordered read by byte cursor | 5 hits per query, 20-row timeline pages, snippets capped at 800 B (2048 B for fenced code) |
| `ctx_resume` | Returns the post-compaction state block, or one whole row by `seq` | Block is bounded by `stateBudget` (2048 B) |
| `ctx_stats` | Produced / returned / saved bytes per scope and per tool, a **net saved** column (each call clipped at the Host's per-result cap), a distribution line (top call share, median per call, calls above 1 MB), a `Batching:` line (calls × commands × round trips saved), and the retrieval block (`Retrieval:` counts + `Retrieval health:` verdict) | Read-only; also feeds the header chip |
| `ctx_purge` | Deletes one scope (session / worktree / project) | Requires `confirm: true`; irreversible |

## 4. Configuration and budgets

Every field is optional; `lib/config.js` normalises and clamps them, so an invalid value can never widen a limit. Put overrides under the `context-mode` row of the profile's `cordis.patch.yml`.

| Field | Default | Meaning |
|---|---|---|
| `dataDir` | `<DSH_HOME>/context-mode` | Root for per-project databases and the spool |
| `outputCap` / `execPreviewBytes` | 16384 / 4096 | One reply cap; `ctx_execute` preview when the whole output does not fit |
| `execTimeoutMs` / `maxExecTimeoutMs` | 120000 / 600000 | Per-call execution budget |
| `denyLargeRead` / `readDenyBytes` | true / 16384 | The unranged-read gate and its threshold |
| `ownFileExempt` | true | Exempt instruction/skill files from the read gate |
| `replace` / `replaceTriggerBytes` | true / 4096 | The post-result index-and-replace pass |
| `replaceReturnBytes` / `replaceChunkBytes` | 1024 / 256 | Replacement byte budget and per-chunk cap |
| `replaceMaxIndexBytes` | 8388608 | Above this, leave a result untouched instead of indexing it |
| `maxChunkBytes` | 4096 | Search-index chunk cap |
| `searchReplyHits` / `searchPageSize` | 5 / 20 | Hits per query / timeline page size |
| `snippetMaxBytes` / `snippetCodeMaxBytes` | 800 / 2048 | Snippet caps |
| `stateBudget` / `recallBudget` | 2048 / 2048 | Post-compaction block and recall budgets |
| `autoStateAfterCompaction` / `autoRecall` / `resumeHint` | true | Compaction continuity, prompt recall, resume hint |
| `retentionDays` / `sizeCapBytes` | 30 / 500 MiB | Lazy sweep on open |
| `exemptTools` | control-flow list | Extra tool names the replace pass never touches (`skill`, `todo_write`, `ask_user_question`, `present`, `job_*`, …); `ctx_*` is always exempt |

These numbers are one self-consistent set: changing any of them changes golden outputs in `test/`.

## 5. Key designs and pitfalls

- **Fail open everywhere.** Hooks are `try/catch → next()`; storage failures return a readable line instead of throwing; `appendEvent` spools and returns 0. Never let "the plugin is degraded" become "the tool does not work".
- **One open per call.** Do not add a connection cache; it creates lock contention across sessions and breaks the "replay the spool on open" behaviour.
- **Budgets are a contract.** `outputCap`, `replaceTriggerBytes`/`replaceReturnBytes`/`replaceChunkBytes`, `stateBudget`/`recallBudget` are asserted byte-for-byte in tests. Change one, run the suite, and expect to update goldens on purpose.
- **The replacement format is external.** A reduced reply always ends with `Cut, <N> B: ctx_search({...})` and uses the short handle (`s8`/`so`). Control-flow tools and all `ctx_*` are never replaced.
- **The read gate is deliberately narrow.** Only an unranged `read` of a text file over the threshold is refused; ranged reads, media, own instruction files and any storage problem pass. Shell commands are never blocked before they run — they run, then the result is replaced. Do not "strengthen" this without reading the next section.
- **Own-file detection** is basename ∈ {`SKILL.md`, `AGENTS.md`, `CLAUDE.md`, `dsh.md`} or a path under `<DSH_HOME>/skills/**`; `<DSH_HOME>` comes from the parent of `cfg.dataDir`, no extra injection.
- **MMR must not change ordering when nothing is similar.** `0.7 × relevance − 0.3 × similarity` (Jaccard over word sets, CJK as character bigrams); with zero similarity the order has to match the previous implementation exactly, with `seq` as the tie-break.
- **Spool semantics.** Rows reach the spool only when the write fails; claims are taken by `rename`, a claim older than 30 s is considered dead and recovered, and rows that still fail stay in the file for the next attempt. Do not make every write spool-first.
- **Batching is measured, not assumed.** `ctx_batch` journals `batch_size`; `ctx_stats` prints `Batching: N calls covered M commands (≈M-N round trips saved)` only when a batch covered two or more commands. A one-command batch saves nothing and is excluded, so the number cannot be inflated by habit.
- **Retrieval is measured on the source, not inferred from searches.** A `ctx_search` hit or ordered read bumps `sources.access_count` and refreshes `accessed_ts`; the replace hook hashes each source (`chunksHash`) and links a new result to an existing unread identical source (`duplicate_of`). `ctx_stats` prints `Retrieval: S ctx_search calls for R replaced results (P per pointer); K of R replaced sources read back; D re-produced while an unread indexed copy existed.` plus a verdict: OK by default, `high read-back` above 0.5 searches per pointer (replacement too aggressive), `bypassed` at ≥10% re-produced (preview or pointer not enough). Low read-back is the normal state for reproducible output — do not try to raise it. `ctx_index` rows are not replaced results. The same access refresh makes retention and cap eviction true LRU instead of insertion order.
- **DB self-heal covers corruption only.** `SQLITE_CORRUPT`/`SQLITE_NOTADB` (or a matching message) gets the file renamed to `context.db.corrupt-<stamp>` and rebuilt. A **stale schema still errors** — an upgrade must not silently wipe history. This is a deliberate divergence from upstream.
- **Never go back to global `fetch` for `ctx_index(url)`.** Pinning the socket to the checked address (custom `lookup`) is what stops DNS rebinding; redirects must be re-validated hop by hop; a Fake-IP resolver (Clash/Mihomo) is exempted for DNS names only, never for IP literals.
- **Env hardening covers both paths.** The subprocess path scrubs after merging the env (`exec.js`); the shell path passes the same neutralised map through `shell.request.env`. DSH itself only strips `KEY|PASSWORD|SECRET|TOKEN` and `DSH_*`, so preload variables would otherwise reach every runtime the shell starts.
- **Windows specifics.** Script languages run from a temp file (`--file` / `-File`), never `-Command`; the PowerShell family is one branch; processes are owned by DSH's `subprocess`/`shell` services — do not spawn your own.
- **Client lifecycle.** `client.js` registers the header chip through `ctx.slots.inject` and strings through `ctx.locale.register`; the stats route must stay inside `ctx.effect` so it is disposed on unload. The chip opens a fixed-position panel (no clipboard, no navigation) listing journaled bytes per tool. The chip shows net saved (`ctx ↓640 KB`), not a ratio: bytes kept out after every call is clipped at the Host's per-result cap, so one runaway dump cannot own the number. The ratio itself is labelled "compression" in the tooltip and the panel, beside the top-call share and the median per call. The head is a three-column grid (`minmax(0,1fr) auto 50px`); rows add a fourth column for each tool's share of produced bytes. The accent is `--dsh-accent` → `--dsh-accent-color` → `#4D6BFE`. All copy goes through `ctx.locale.bind`, so a Host language switch re-renders the panel.
- **Session id shape.** Agent-side hooks journal `session-<uuid>`; some Web surfaces only know the bare uuid. `sessionIdCandidates()` in `lib/lineage.js` (imported by the route) tries both, so a lookup never silently misses. A miss is logged once per id ("no journaled rows for session ..."), and the chip shows the failure reason instead of an empty label.
- **Chip scope follows the conversation, not the project.** DSH ordinary fork/continue writes a fresh session id and no `parentSession` on the header (only side/rewind forks persist one). `lib/lineage.js` opens the current session read-only through the optional `ctx.get('sessionData')` service (`open(id, { mode: 'read' })`), reads the inherited prefix when `header.isSeeded` and `inheritedEventCount > 0`, extracts structural call ids (`tool/call` → `data.callId`; `tool/ptc-dispatch*` → `data.subCallId`/`data.rootCallId`; `tool/result` → `message.toolCallId`/`message.source.callId`) and matches them against the indexed `events.call_id` column in the project database. A matching session is the one that executed those calls; because the prefix also carries grandparents' events, one pass recovers the whole chain. `origin: 'side' | 'subagent'` does not inherit; `header.parentSession` is honoured when present (rewind/direct parent). A current session with no journal rows yet resolves its project DB through `header.cwd`; `buildStats(..., { scopeSessionIds })` sums the chain while leaving the report text and `session`/`project` rows unchanged. The cache key is DB path + requested id + resolved id (5 min for a positive chain, 30 s for current-only). Missing `sessionData`, open/read errors, or legacy rows without `call_id` degrade to current-only and never to project totals. Ancestors recorded in a different project DB are not matched; a parent with zero journal rows contributes nothing but cannot hide a grandparent whose call ids are in the prefix.

### Decisions not to port

These are choices, not gaps. Reopening one is a product decision, so start from the reason.

- **Shell-command parsing (upstream ~1,700 lines).** Four reasons: (1) it buys no context savings — replace already keeps the output out, so a pre-run deny only saves CPU/IO; (2) DSH's shell surface (`fl_bash`, and `pwsh` in ConstrainedLanguage or FullLanguage) is harder to parse than POSIX Bash, so the same parser would be less accurate at the same cost; (3) a wrong deny is irreversible while a wrong replace is not — the text stays in the index; (4) `read` has a known target, a known size and a documented alternative, a shell command has none of those. **Reopen when the size is the problem, not the count.** Two conditions, either one suffices: (a) shell output P95 above ~16 KB over ten or more sessions, or (b) shell above 40% of produced bytes **and** a median call above 4 KB. Share alone never reopens it: 41% was measured on 221 calls whose median was 379 B, which is command volume, not a dump, and the fix for volume is fewer, larger calls rather than a deny rule. When (a) or (b) does fire, port only the single-command shape (`cat`/`head`/`tail`/`Get-Content` + one literal path, no pipes) behind a `denyShellDump` switch that defaults to off.
- **`ctx_doctor` / `ctx_upgrade`**: install, upgrade and health belong to the DSH plugin manager.
- **Multi-URL fetch with concurrency and TTL cache**: upstream dropped it in v2; a single URL through `ctx_index` matches v2 exactly.
- **Host adapters, user deny/ask rules, subagent toolset resolution, memory-file merging, background executions**: host concerns, and DSH has no memory-file convention.

### Evidence it works

Measured on a live DSH session (2026-12-10/11) with this build: 2.7 MB of tool output produced, 197 KB returned (92.9% kept out); a 19,595 B unranged `read` refused with the exact alternative; a 13,893 B `fl_bash` result replaced by a 966 B pointer while staying retrievable; `ctx_index` → `ctx_search` → `ctx_purge` round-tripped; compaction injection and the header chip both observed live.

**Conversation lineage verified (2026-12-15).** A seeded continuation (`session-d15b5617…`) carried 143 structural call ids in its inherited prefix; querying the one-pack project DB matched only its predecessor `session-45f0b5da…` (39 of those call ids), not the other sessions in the same project. `test/route.test.js` encodes the same mechanism with a fake `sessionData` service.

**Where the bytes actually are (2026-12-11, one long session).** 488 tool calls, 461.7 KB produced, 211.2 KB returned (54.3%). Per event kind: index rows 286 KB → 35 KB (88%, all of the session's savings), shell 143 KB → 143 KB, edits 23 KB → 23 KB, tool errors 10 KB → 10 KB. Shell was 41% of produced bytes across 221 calls, but their size distribution was median 379 B, p90 1.8 KB, p99 6.4 KB, maximum 30 KB — only 4 calls reached 4 KB and 1 reached 8 KB. The final stretch of the session (publishing plus the A/B below: many small `git`/`gh` calls and 165 edits) produced 34.1 KB and returned 34.1 KB, a 0% reduction, which is why the headline fell from 58.6% to 54.3% while the plugin did nothing different. Pointer use stayed at 0 searches for 35 replaced results.

**Retrieval accounting on a long continuation (2026-12-16).** `session-d15b5617` (the second segment of `session-45f0b5da` in the one-pack project) has 209 replaced results, all `content` sources from `run_code` (154), `grep` (37) and `fl_bash` (18): 1.78 MB produced, 223 KB returned. Only 2 `ctx_search` calls happened (0.01 per pointer) — expected, because every source is reproducible from disk and the ~1 KB preview already answered the need. A content-hash scan of those 209 sources found 13 re-produced identical copies (the same file read once via `fl_bash` and again via `run_code`, etc.), i.e. 6.2% bypassed the index while an unread copy existed. That re-produced share is the number to watch; the raw read-back ratio mostly reflects whether the output was reproducible. The earlier segment had 376 replaced / 7 searches (0.02), so the shape is stable across the continuation. Read-back is 0 for both historical segments because access marking starts with schema v3; the re-produced count is backfilled from content hashes, so it already reflects the whole history.

**A/B on the merge paragraph (2026-12-11).** Eight subagent runs, two task classes (aggregate: count files and asserts; extract: pull specifics out of two large `git log` results), two runs per arm, `batchingGuidance` the only variable. Verdict: `ctx_batch` was called **0 times in 8 runs** — the earlier paragraph named a tool agents never reach for. In the extract class the guidance did shift behaviour, but toward `ctx_execute`: 5 / 5 script calls with 1 / 6 shell calls and 4.1 / 2.1 KB produced, against 0 / 1 script calls with 13 / 7 shell calls and 144.9 / 5.3 KB without it. So the paragraph was rewritten to name `ctx_execute` first and keep `ctx_batch` for its real case (raw output that must stay separate and searchable). Caveat recorded honestly: n = 2 per cell, within-arm spread (3–9 shell calls in the aggregate class) often exceeds the between-arm difference, so treat this as direction, not proof.

## 6. Limits and next steps

- [x] `git init` plus a remote — done: https://github.com/wzvx/dsh-context-mode.
- [ ] Publish to npm (currently `private: true`); installs are from a local path.
- [ ] No screenshot in the README (only `icon.svg`); add a real header-chip image when one exists — never reuse an outdated one.
- [ ] The only UI is the savings chip; a stats page is an optional enhancement (the data is already in `ctx_stats`).
### What to watch, and what would trigger a change

Every number below is one query away in `events` (`<DSH_HOME>/context-mode/projects/<hash>/context.db`); `ctx_stats` renders most of them. Review after ~10 real sessions, not per task.

| Indicator | Where | Today | Trigger → change |
|---|---|---|---|
| Shell calls per session (`fl_bash`/`pwsh`) | by-tool table | 3–13 per task | Above ~40 for two weeks → revisit `denyShellDump` (single-command shape, default off) |
| Shell share of produced bytes | by-tool table | 27% (117 KB of 428 KB) | Above 40% → the same revisit, as recorded under "Decisions not to port" |
| Retrieval read-back (`ctx_search` calls per replaced result) | `Retrieval:` line | 0.01–0.02 (2 / 209 and 7 / 376) | Above 0.5 → replacement is too aggressive: raise the threshold or return more chunks |
| Re-produced while unread (`duplicate_of` share of replaced) | `Retrieval:` / `Retrieval health:` line | 13 / 209 = 6.2% on the 2026-12-16 scan | At or above 10% → index is being bypassed: check preview size, pointer visibility, or whether the source is cheap to reproduce |
| Replaced results per session | `Retrieval:` line | 15–35 typical; 209 in one long survey | Doubling with no extra work → inspect chunk selection |
| Merged commands | `Batching:` line | 0 | Above 0 on real sessions → `ctx_batch` is finally used: do **B** (per-command digest) first, and **C** (per-command timeouts) only if failures appear |
| `ctx_batch` failures | `SELECT * FROM events WHERE kind='toolerr' AND tool='ctx_batch'` | none | Two or more in a week, or durations near the timeout → do **C** |
| Tokens kept out | last line of `ctx_stats`, net saved (not compression) | 60k+ per long session | Net saved below ~30% of capped produced over a week → find the dominant tool before changing any budget |

The order matters: **measure, then decide**. B and C exist only for `ctx_batch`, so they stay unbuilt until the counter says the tool is used; E2 (retrieval) exists so that the *replacement* side cannot quietly go wrong while nobody looks, and the read-back / re-produced split tells "never needed" apart from "needed but bypassed".

- [ ] Two DSH internals are relied on and must be re-checked after a DSH upgrade: `scrubbedParentEnv` (child env base) and the `shell` service passing `request.env` through.
- [ ] Upstream v2 major bump: walk the checklist at the end of `docs/UPSTREAM-V2.md`.
- [ ] Keep documentation to `docs/DEVELOPMENT.md` + `docs/UPSTREAM-V2.{md,zh.md}` + `CHANGELOG.md`; `docs/DETAIL.md` was merged here and deleted, do not recreate it.

## 7. Opening checklist for a new session

1. Read this file, then the top `CHANGELOG.md` entries (currently 0.5.1 and 0.5.0).
2. Run `node --test` and confirm 137 passed; a different number means local edits are pending.
3. Check the version in `package.json` and whether the plugin is installed in the profile (a reload may be needed).
4. Decide which area the task belongs to — hooks (policy/replace/journal/compact), storage (db/store/journal), retrieval (fts/search/select/state), tools, client/UI, or docs — and read the matching module before editing.
5. Read the relevant bullets in section 5 first; run the full suite after the change and update sections 1 and 6.
6. Behaviour changes get a `CHANGELOG.md` entry and a version bump; documentation-only changes just update the date at the top.
