# Changelog

All notable changes to `dsh-context-mode`. This package follows the version of
its own contract, not upstream context-mode's.

## 0.5.1 — 2026-12-17

- Net saved and the chip now follow DSH's live **终端** settings for built-in
  shells (`pwsh-sandbox` / `bash-sandbox`, `maxOutputBytes`, per stream). The
  default estimate for `pwsh` / `bash` is 64,000 B per stream, not the 256 KiB
  persistent-terminal default; explicit `injectionCapBytes` / `injectionCaps`
  still win. The chip explains the live cap and no longer calls shell
  `produced` bytes "pre-clipping raw output".
- `fl_bash` now follows its own dsh-flash-presets `fl-bash` setting
  (`maxOutputBytes`, default 30,000 B per stream), independently of the DSH
  终端 / `pwsh-sandbox` / `bash-sandbox` settings. The chip and `ctx_stats`
  label it as `fl-bash 插件设置` / `fl-bash 插件默认` (`fl-bash plugin
  setting` / `default`). The estimate cap for self-truncated shells
  (`pwsh` / `powershell` / `bash` / `fl_bash`) adds 64 KiB of result-format
  headroom on top of twice the per-stream cap, so rendered truncation notices
  and status markers are not clipped at the boundary; this also removes the
  256 KiB undercount when fl-bash's limit is raised. Other third-party shell
  plugins are not auto-detected: their actual produced/returned bytes remain
  accurate, and `injectionCaps` can supply a real per-result limit.
- The Chinese chip footnote now states the default estimate caps in one short
  line: `净节省估算上限:DSH默认终端(pwsh/bash)每流64KB; fl_bash默认每流30KB;持久终端256 KB - read 50KB - web 200 K字符`.
  The English footnote keeps its live-cap wording; `ctx_stats` still reports
  live values in both languages.

## 0.5.0 — 2026-12-16

- Retrieval accounting. A `ctx_search` hit or ordered read now marks its source
  (`sources.access_count`, refreshed `accessed_ts`), so the report can say what
  was actually read back; the same refresh turns retention and cap eviction into
  true LRU instead of insertion order. The replace hook hashes each source
  (`chunksHash`) and links a new result to an existing unread identical source
  (`duplicate_of`), which exposes content the model re-produced instead of
  retrieving. Schema v3 adds `sources.origin`, `access_count`, `content_hash`
  and `duplicate_of`; existing databases are migrated in place and their origin,
  hash and duplicate links are backfilled. Read-back only counts retrievals
  recorded after this version (historical sessions start at 0); re-produced is
  backfilled from stored content.
- The `Pointer use:` line is replaced by two retrieval lines in `ctx_stats`:
  `Retrieval: N ctx_search calls for M replaced results (P per pointer); K of M
  replaced sources read back; R re-produced while an unread indexed copy
  existed.` and `Retrieval health: ...` (`OK`, `high read-back` above 0.5
  searches per pointer, `bypassed` at ≥10% re-produced). `ctx_index` rows no
  longer count as replaced results. The JSON `pointers` object keeps `searches`,
  `replaced`, `perPointer` and gains `readBack`, `rederived`.
- Tests: v2→v3 migration/backfill, access marking on hits and ordered reads,
  duplicate detection in the replace hook, and the retrieval health verdicts
  (122 cases); README and `docs/DEVELOPMENT.md` describe the new indicators.
## 0.4.0 — 2026-12-16

- The header chip now follows the conversation across DSH continuations and
  compactions. When DSH gives the thread a new session id, the plugin opens the
  current session read-only, takes the structural call ids from its inherited
  event prefix, and matches them to `events.call_id` in the project database to
  recover the earlier session(s). No DSH change and no schema migration. The
  chip's totals, per-tool rows, and per-call list span the chain; the panel shows
  `本次对话累计 · 含 N 个旧会话` and a separate current-session calls/ratio line
  (English: `conversation cumulative · including N old sessions`). Single-session
  chips keep the previous layout.
- This is a continuation chain, not project-wide totals: unrelated sessions in the
  same project and side/subagent chats are excluded. If lineage cannot be resolved
  (no `sessionData` service, no matching call ids, legacy rows without `call_id`),
  the chip falls back to the current session only. A current session with no rows
  yet resolves its project database through the header `cwd`, so the chip no
  longer shows zero while the first new call is pending. `ctx_stats` text and the
  `session`/`project` rows are unchanged.
- Tests: `test/lineage.test.js` plus new route, client, and report cases; README
  and `docs/DEVELOPMENT.md` describe the lineage and its limits.

## 0.3.0 — 2026-12-14

- The panel now shows **two alternative paths** instead of one ratio: the same raw
  output forks into what the Host's native tail truncation would have injected
  (`cappedProduced`; the remaining bytes go to spill files) and what the plugin
  injected (`returned`; the rest is searchable through `ctx_search`). The header
  pairs `net saved` with its number on the left and keeps the compression ratio as
  the large figure on the right; the folded chip shows that ratio (`ctx 97%`), with
  the full numbers in its tooltip.
- Net saved is `Σ max(0, min(produced, cap(tool)) − returned)`, where `cap` is the
  Host's own per-result limit (terminal 256 KiB / read 50 KiB / web 200 K chars /
  fs search 64 KiB), so one runaway 6 MB dump can no longer own the number. It is
  shown next to the distribution: top-call share, median per call (over calls that
  actually reduced something), and the count of calls above 1 MB. `ctx_stats` gains
  a `Net saved` column plus `Net saved`/`Distribution` lines; the post-compaction
  footer reads `saved: net … (raw … → … visible, N calls · P% compression)`. Old
  keys keep their old meaning. Caps are configurable via `injectionCapBytes` /
  `injectionCaps`.
- The `denyShellDump` reopen criterion now keys on **output size** (P95 above
  ~16 KB, or a shell share above 40% *with* a median call above 4 KB) instead of
  share alone. Measured: 41% share across 221 calls with a 379 B median is command
  volume, not a dump, and a share-only rule would have triggered on it.
- `ctx_search` now journals one lightweight row (`kind='decision'`), kept out of the
  byte tables, and `ctx_stats` prints `Pointer use: N ctx_search calls for M replaced
  results (R per pointer)`. That ratio is the guardrail on aggressive replacement:
  a rising value means pointers are being followed up, not absorbed.
- Schema **v2**: `events.batch_size` records how many commands one `ctx_batch`
  call merged. Existing v1 databases are migrated in place with `ALTER TABLE`
  (rows preserved); a database newer than the plugin still errors instead of
  being wiped.
- `ctx_stats` prints `Batching: N calls covered M commands (≈M-N round trips
  saved)` once a batch covers two or more commands. This is the measurement
  behind the batching guidance, not a claim about behaviour.
- The merge paragraph now names `ctx_execute` first ("write one script instead of
  many shell calls") and keeps `ctx_batch` for raw output that must stay separate
  and searchable, after an 8-run A/B showed `ctx_batch` was never called while the
  script-first behaviour did follow the paragraph (see docs/DEVELOPMENT.md).
  `test/prompt.test.js` pins both halves plus a 1600 B ceiling, so the static
  section cannot grow quietly.
- NOTICE records that the agent-facing guidance adapts upstream
  `src/prompt/instructions.md`.
- The header chip is now a list, not a clipboard button: clicking opens a floating
  panel with the two-path comparison, the distribution and one row per tool
  (repeated `grep`/`run_code` calls are summed). Copying a `ctx_stats` hint into the
  composer spent context, which defeated the point of the chip.
- Chip copy follows the Host language: the dictionary is registered through
  `ctx.locale.bind`/`ctx.locale.register` inside `ctx.effect`, and a test
  renders the chip under an English Host to prove no Chinese literal is left.
- Session lookup on the stats route accepts both `session-<uuid>` and the bare
  uuid. A chip could stay at `ctx —` forever when the two surfaces disagreed
  about the id shape; a miss is now logged once and surfaced in the panel.
- The route is registered on whichever Web host the composition provides
  (`webServer` or `fetch`), and says so in the log instead of failing silently.

## 0.2.0 — 2026-12-11

Five gaps found by auditing context-mode v2 against this implementation, plus
the request-time and storage hardening below. Every patch keeps the same reply
budgets, so existing golden outputs are unchanged.

### Security

- **SSRF guard for `ctx_index({url})`** (`lib/fetch-guard.js`). The URL's own host
  is resolved in-process and every address is rejected when private, loopback,
  link-local, CGNAT, benchmark or reserved — IPv4, IPv6, and the IPv4 carried
  inside NAT64 (`64:ff9b::/96`) and 6to4 (`2002::/16`). Redirects are followed
  hop by hop (5 max) and re-checked, and the socket is pinned to the address
  that was checked, so DNS cannot rebind between check and connect. A Fake-IP
  DNS (Mihomo/Clash) is detected once per process and exempted for
  DNS-resolved names only. Fetches no longer use the global `fetch`.

### Reliability

- **Corrupt database self-heal** (`lib/db.js`). A database that fails to open as
  SQLite is renamed to `context.db.corrupt-<stamp>` (kept for post-mortem) and
  rebuilt, instead of failing the plugin with "delete the file". A stale schema
  still reports an error on purpose: an upgrade must not silently wipe history.
- **Journal spool** (`lib/journal.js`). A row whose insert fails (busy or
  momentarily broken database) is appended to `<project>/pending/events.jsonl`
  and replayed on the next store open. A claim left behind by a killed process
  is recovered after 30 s. `appendEvent` now fails open instead of throwing.

### Ranking

- **MMR for state blocks and recall** (`lib/state.js`). Selection scores with
  `0.7 × relevance − 0.3 × similarity` (Jaccard over word sets, CJK as character
  bigrams), so a bounded budget spends its bytes on new facts rather than
  repeated phrasings of one.

### Hardening

- **Preload-hardened child env** (`lib/env.js`, `lib/exec.js`). `NODE_OPTIONS`,
  any `NODE_*_OPTIONS`, `BUN_OPTIONS`, `DENO_OPTIONS` and `NODE_V8_COVERAGE` are
  neutralized on the subprocess path and on the shell path (DSH's own child env
  only removes credential-shaped names and `DSH_*`).
- **Own instruction/skill files stay whole** (`lib/own-file.js`, new
  `ownFileExempt` config, default on). `SKILL.md`, `AGENTS.md`, `CLAUDE.md` and
  anything under `<DSH_HOME>/skills` is exempt from the read gate.

### Docs and tests

- `docs/UPSTREAM-V2.md` / `docs/UPSTREAM-V2.zh.md`: item-by-item alignment with
  context-mode v2, provenance of each patch, and a bump checklist.
- README rewritten for users: seven numbered sections, only what you see and
  what you do. Configuration, data layout, live-session results, design rules
  and the shell-parsing rationale moved out.
- `docs/DEVELOPMENT.md`: a single English maintainer handoff (status,
  architecture map, tool contracts, configuration and budgets, design pitfalls,
  decisions not to port, evidence, next steps, opening checklist). The useful
  parts of the removed README sections and of `docs/DETAIL.md` /
  `docs/DETAIL.zh.md` are folded into those sections; both DETAIL files are
  deleted.
- `CHANGELOG.md` added; `package.json` version 0.1.0 → 0.2.0.
- Tests: 72 → 87 (SSRF 10, env 3, shell env 2, own-file 3, MMR 2, heal 2, spool 3).

## 0.1.0 — initial

Seven `ctx_*` tools, a read gate, post-result replace, a per-project FTS5 index,
journal-based compaction state and recall, the header savings chip, and zh/en
locale, on `node:sqlite` with no runtime dependencies.
