<p align="center"><img src="icon.svg" width="88" alt="dsh-context-mode"></p>

<p align="center">
  <img alt="Node" src="https://img.shields.io/badge/node-%E2%89%A524.15-339933">
  <img alt="License" src="https://img.shields.io/badge/license-ELv2-blue">
<img alt="Version" src="https://img.shields.io/badge/version-0.5.1-informational">
</p>

---

# dsh-context-mode

## 1. What it is

A plugin for DeepSeek Harness that keeps large tool output out of your agent's context window. It runs on your machine, needs no external service, and stores everything under `$DSH_HOME`.

What changes once it is installed:

- **A big file is not poured into the conversation.** One unranged `read` of a text file over 16 KiB is refused with the exact call to use instead.
- **A long result becomes a pointer.** Any tool result over 4 KiB is indexed whole; the model sees the matching parts plus one line like `Cut, 13,893 B: ctx_search(…, source:"s8")`. Nothing is discarded — the full text stays searchable.
- **A compaction no longer loses the thread.** After DSH compacts a session, one small state block comes back with what you were doing, what changed and what is still failing.
- **You can see the savings, both ways.** A small `ctx 97%` chip in the session header shows the compression ratio of the whole conversation: when DSH continues or compacts the thread into a new session id, the earlier sessions stay in that total. Click it and the panel forks the same raw output into two paths — what DSH's own tail truncation would have put in context (the rest spilling to files) and what the plugin actually put in context (the rest indexed and searchable) — with the net bytes saved, one row per tool, and how concentrated the volume is; `ctx_stats` prints the current-session and project breakdown as text.
- **Your data stays local.** One SQLite file per project under `$DSH_HOME/context-mode`; no telemetry; no network access except URLs you explicitly ask it to index.

## 2. What you will see

There is no dashboard to learn — the plugin works through five small artifacts:

| Where | What appears | What it means |
|---|---|---|
| Session header | `ctx 97.4%` | Compression ratio of this conversation's tool output: the share of raw bytes that never entered the context. After a continuation into a new session id, earlier sessions are matched back in; the tooltip starts with `本次对话累计 ·` and the panel names how many old sessions it includes. Hover for the exact figures. |
| The panel (click the chip) | `净节省 696.6 KB`, then a two-path fork | The same tool output under the native tail truncation (capped, the rest spilled to files) versus what the plugin injected (the rest indexed, one `ctx_search` away), plus one row per tool. When old sessions are included, a scope line and the current session's own calls/ratio appear above the rows. |
| Instead of a long result | `Cut, 13,893 B: ctx_search(…, source:"s8")` | The result was indexed; ask for the parts you need, or page the whole source |
| After a compaction | `<context_mode_state …>` block | What you were doing, changed files, open errors, recent decisions |
| `ctx_stats` | A table plus `Net saved` / `Distribution` / `Retrieval` lines | Produced / returned / saved bytes for the current session and the project, by tool, and what was saved against the per-result estimate caps (built-in shells follow the live DSH 终端 setting; `fl_bash` follows its own fl-bash plugin setting); the `Retrieval` block says how often replaced results were read back or re-produced, with a one-line health verdict |

## 3. Quick start

### 3.1 Requirements

| Requirement | Why |
|---|---|
| DeepSeek Harness with Node 24.15 or newer | The plugin uses the built-in `node:sqlite` with FTS5 and the trigram tokenizer |
| `bash` (DSH's own shell) | Only for `ctx_execute({language:"shell"})` and `ctx_batch` |
| `node`, `python3`/`python`, `pwsh` | Optional, only if you run those languages |

### 3.2 Install

This project is **not published to npm**: the registry name `dsh-context-mode` belongs to an unrelated project (`52sujiu/dsh-context-mode`), so `dsh plugin add dsh-context-mode` would install that one instead. Install from a clone:

```sh
git clone https://github.com/wzvx/dsh-context-mode.git
dsh plugin --profile <profile> add ./dsh-context-mode
```

or, without git, from a release tarball:

```sh
curl -L https://github.com/wzvx/dsh-context-mode/archive/refs/tags/v0.5.1.tar.gz | tar xz
dsh plugin --profile <profile> add ./dsh-context-mode-0.5.1
```

The bundle patch registers the plugin as `context-mode` automatically; no config file editing is needed.

### 3.3 First run

Nothing has to be configured: every limit has a clamped default. Restart DSH (or refresh the Web UI) after installing, then ask your agent for `ctx_stats` — a table means the storage is live.

### 3.4 Verify it is working

1. Ask for `ctx_stats` and check that the call counts grow as you work.
2. Ask the agent to read a file larger than 16 KiB in one call — it should be refused with a hint to use `offset`/`limit`.
3. Run something noisy (a test suite, a big `grep`) and confirm the reply ends with a `Cut, N B` line.

## 4. Design trade-offs

- **It fails open, never closed.** If storage is unavailable or a hook errors, the call goes through untouched. The plugin may stop saving, but it never stops you.
- **The read gate is deliberately narrow.** Only an unranged `read` of a large text file is refused; ranged reads, images, skill/rule files and any storage problem pass. Shell commands are not blocked before they run — they run, and their output is indexed afterwards, so a wrong guess cannot break your work.
- **Nothing is silently truncated.** A reduced reply always names the source it came from, and the full text can be paged back byte by byte.
- **State is per project, not per app.** All worktrees of one Git repository share a database; different repositories never mix.
- **The chip is per conversation, not per project.** When DSH moves a thread to a new session id, the old session is linked by the tool-call ids preserved in the new session's inherited history; unrelated sessions in the same project and side/subagent chats are never folded in. If the link cannot be established, the chip shows the current session only rather than a project total.
- **No second surface to maintain.** The only UI is the header chip and the panel behind it; everything else is a tool call your agent already makes.

## 5. Uninstall and rollback

```sh
dsh plugin --profile <profile> remove dsh-context-mode
```

Local data lives in `$DSH_HOME/context-mode` (`projects/<hash>/context.db` plus a small `pending/` spool). Removing the plugin leaves it in place; delete that folder to reclaim the space. To go back to an earlier version, install that version again — the databases are forward compatible and are rebuilt automatically if one is ever unreadable.

## 6. FAQ

**Does it send anything to a server?**
No. The only network access is the URL you pass to `ctx_index` (and the plugin refuses private/internal addresses).

**Why was my read refused?**
It was a single un-ranged read of a file over 16 KiB. Retry with `offset`/`limit`, or let the agent search the file instead — that is the whole point of the gate.

**Where did the tool output go?**
Into the project index. The `Cut, N B` line names the source; `ctx_search` with that source pages it back, or you can search it by words.

**Does the state block replace my own notes?**
No. It is a small deterministic summary (last request, changed files, open errors, decisions) rebuilt from the journal after a compaction; it does not summarize or rewrite anything.

**Why did the chip reset after compaction or continuation?**
It should not. DSH gives the continued thread a new session id, so the plugin matches the earlier session through the tool calls preserved in the new session's inherited history and adds its stats to the same chip. If earlier sessions contributed, the panel shows `本次对话累计 · 含 N 个旧会话` and a separate current-session line. Sessions in the same project that are not part of this continuation, and side/subagent chats, are excluded; if no match can be established the chip shows the current session only. `ctx_stats` still reports the current session and the project.

**Does it work on Windows?**
Yes. Shell execution goes through DSH's own executor (`bash` or `pwsh`); script languages run from a temporary file.

**Is it on npm?**
Not yet — install from a local checkout for now (section 3.2). The plugin is self-contained, so there is no build step.

**How much does it actually save?**
Ask for `ctx_stats`. In a real session on this project: 2.7 MB produced, 197 KB returned — about 93% compressed. The table also reports **net saved**: each call is clipped at its per-result estimate cap first. Built-in `pwsh` / `bash` follow the live DSH **终端** setting `maxOutputBytes` (default 64,000 B per stream — stdout and stderr separately). `fl_bash` from dsh-flash-presets does **not** use those executors: it has its own `fl-bash` setting `maxOutputBytes` (default 30,000 B per stream). The journal combines both streams, and the final rendered result adds truncation notices, headers and status markers, so the estimator uses twice the per-stream cap plus 64 KiB of formatting headroom; the actual `produced` bytes are already post-truncation. The 256 KiB fallback covers persistent-terminal and unknown plugin-side terminal estimates (`terminal` / `shell` / `ctx_execute`), not the built-in shell executor or `fl_bash`.

**Which cap is authoritative?** The DSH **终端** settings page edits `pwsh-sandbox` / `bash-sandbox`, so it only controls built-in `pwsh` / `bash`. `fl_bash` follows its own `fl-bash` plugin setting and is unaffected by the DSH terminal cap. Other third-party shell plugins have no common config contract and are not auto-detected: their produced and returned bytes are still measured from the actual tool result, but if a result exceeds the fallback estimate cap, set `injectionCaps: { <tool>: <bytes> }` to the plugin's real per-result limit (`injectionCapBytes` / `injectionCaps` always take precedence). The chip labels a cap as `跟随 DSH 终端设置` / `DSH 默认` for built-in shells, or `fl-bash 插件设置` / `fl-bash 插件默认` for `fl_bash`.

**What does the `Retrieval` block in `ctx_stats` mean?**
It checks the other half of the design: the full text that was kept out stays reachable. `Retrieval:` counts `ctx_search` calls against replaced results, how many replaced sources were actually read back, and how many were re-produced while an unread copy was already indexed. `Retrieval health:` is `OK` by default; `high read-back` (above 0.5 searches per pointer) means replacement was too aggressive, and `bypassed` (10% or more re-produced) means the index was ignored. Low read-back is normal — for output that can be re-read from disk or re-run cheaply, the ~1 KB preview usually answers the question and the index is insurance; the number that would be a problem is re-produced content, not the reuse ratio.

## 7. License

Elastic License 2.0. This package is a derivative work of [context-mode](https://github.com/mksglu/context-mode) by Mert Koseoglu; see [NOTICE](NOTICE) for what was reused and what was rewritten.

Maintainer notes: [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md) (handoff and design decisions), [CHANGELOG.md](CHANGELOG.md), and the alignment with upstream in [docs/UPSTREAM-V2.md](docs/UPSTREAM-V2.md).
