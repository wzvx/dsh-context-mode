# 与 context-mode v2 的对齐表

上游在走，这张表逐项记录我们镜像了什么、刻意没做什么、以及为什么——这样"我们是不是漏了什么"不用每次重新审两个仓库。

上游基线：`context-mode` 2.2.x（`src/core`，约 1.8 万行 TypeScript）。

## 对齐矩阵

| 领域 | 上游 v2 | 本实现 | 状态 |
|---|---|---|---|
| 工具面 | 9 个：`ctx_execute`、`ctx_batch`、`ctx_index`、`ctx_search`、`ctx_resume`、`ctx_stats`、`ctx_doctor`、`ctx_upgrade`、`ctx_purge` | 7 个：同上，去掉 `ctx_doctor`/`ctx_upgrade` | 有意裁剪：安装/升级/健康归 DSH 插件管理器 |
| 内联脚本 | `ctx_execute` 的 `file` 参数、`ctx_batch` | 相同 | 已对齐 |
| URL 索引 | `ctx_index({url})` 单 URL + SSRF 防护 | 相同（另有 `path`/`folder`/`text`） | 已对齐；`folder` 是我们的扩展 |
| 多 URL + 并发 + TTL 缓存 | 仅 v1 的 `ctx_fetch_and_index`，v2 已删 | 无 | 有意保持 v2 口径 |
| 读取拦截 | `policy/` 解析 Bash/PowerShell 与 shell dump 命令，超阈值前置 deny | 只拦一次无范围的 `read`；带范围/媒体/自身指令文件/存储不可用一律放行 | 有意（理由见 README "Why shell parsing is not ported"） |
| 输出替换 | PostToolUse：>4 KiB 整段入索引，返回命中块 + 一个指针（`Cut, N B`） | 相同预算（trigger 4096 / chunk 256 / return 1024） | 已对齐 |
| 压缩状态块 | `compaction/`：`WEIGHT`、`DECAY`、`MAX_CANDIDATES` 85/340、`POINTER_MIN` 640、分区顺序 | `lib/state.js` 同常量 | 已对齐 |
| 召回排序 | BM25 + MMR（0.7 相关 / 0.3 冗余） | 相同（`lib/state.js` 的 `renderRecall`） | 已对齐（0.2.0） |
| 会话连续性 | journal + 压缩后状态块 + `ctx_resume` | 相同 | 已对齐 |
| 存储 | SQLite + FTS5（porter + trigram + fts5vocab），WAL，busy timeout | 基于 `node:sqlite`，相同令牌器 | 已对齐 |
| 坏库 | `ops/db-heal.ts`：隔离并重建 | `openStore` 改名 `context.db.corrupt-<stamp>` 后重建 | 损坏已对齐；stale schema 仍报错（不在升级时静默清库） |
| 写入 spool | `HOOK_SPOOL_DIR`、`SPOOL_CLAIM_STALE_MS` 30 s | `<project>/pending/events.jsonl`，claim + 30 s 回收 | 已对齐（0.2.0） |
| URL 抓取防护 | `sandbox/fetch.ts`：解析并校验每个地址、逐跳重定向、连接钉地址、Fake-IP 豁免 | `lib/fetch-guard.js` 同一模型 | 已对齐（0.2.0） |
| 子进程环境 | `sandbox/env.ts` 剥 preload 类变量 | `lib/env.js`：子进程路径 + shell 路径 | 已对齐（0.2.0） |
| 自身指令文件 | `policy/own-file.ts` 放行技能/规则文件 | `lib/own-file.js` + `ownFileExempt` | 已对齐（0.2.0） |
| 11 个宿主适配 | MCP server + 各宿主 hook 脚本 | 无，只有 DSH 原生插件 | 不适用 |
| 用户 deny/ask 规则、subagent 工具集解析 | 读各宿主配置 | 无 | 不适用（宿主策略） |
| 记忆文件合并 | 索引宿主自己的 memory 文件 | 无 | 不移植（DSH 没有该约定） |
| 后台执行 | 调用后保留进程句柄 | 无 | 不移植 |
| 安装器 / doctor / upgrade | `ops/*`、`cli` | 无 | 由 DSH 插件管理器替代 |
| Web 面板、i18n | 无 | 会话头部节省度胶囊、stats 路由、zh + en | 仅我们有 |
| 测试 | 宿主级 e2e + 单测 | 87 个 `node --test` 用例 | 仅我们有此形态 |

## 0.2.0 五项补丁的来源

| 补丁 | 上游 v2 出处 | 我们的文件 | 测试 |
|---|---|---|---|
| SSRF 防护 | `src/core/sandbox/fetch.ts` | `lib/fetch-guard.js` | `test/fetch-guard.test.js` |
| 坏库自愈 | `src/core/ops/db-heal.ts` | `lib/db.js`（`isCorruptError`、`quarantine`、`openOnce`） | `test/db-heal.test.js` |
| journal spool | `src/core/hooks/spool.ts`、`HOOK_SPOOL_DIR` | `lib/journal.js`（`spoolAppend`、`drainSpool`），在 `openStore` 补写 | `test/spool.test.js` |
| MMR 召回/状态块 | `src/core/compaction/recall.ts` | `lib/state.js`（`tokenSet`、`jaccard`、`maxSimilarity`） | `test/mmr.test.js` |
| preload 环境加固 | `src/core/sandbox/env.ts` | `lib/env.js`、`lib/exec.js` | `test/env.test.js`、`test/shell-env.test.js` |
| 自身指令文件豁免 | `src/core/policy/own-file.ts` | `lib/own-file.js`、`lib/hooks/policy.js` | `test/own-file.test.js` |

## 上游升大版本时的复核清单

1. 比对 `src/core/contracts/constants.ts` 与本表（`TOOL_ORDER`、`OUTPUT_CAP`、`REPLACE_*`、`STATE_BUDGET`、`WEIGHT`、`DECAY`、`MMR_*`）。
2. 看 `policy/read-deny.ts` + `decide.ts` 是否出现值得镜像的新 deny 形态。
3. 看 `ops/db-heal.ts`、`hooks/spool.ts`、`sandbox/fetch.ts`、`sandbox/env.ts` 是否新增失败模式。
4. 跑 `node --test`：87 个用例；任何 golden 输出变化都意味着预算被改过。

刻意差距的理由，以及"什么数据出现时应该反悔"，见 README 的 "Why shell parsing is not ported"。
