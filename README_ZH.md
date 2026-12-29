# Butler (`agy-butler`)

[English](./README.md) | 中文

面向 **Google Antigravity** 的持久项目总管与并行编排插件，基于 **Bun 1.5+**、**TypeScript 7.1** 与原生 `bun:sqlite` 构建，零外部运行时依赖、无需 Node.js。

Butler 将分散在多个窗口里的 Agent 会话收口为长期在线的 **项目空间（Space）**：每个空间配备一位主聊总管、多条隔离 Git Worktree 后台执行线程、代码级强制护栏、两步独立核验门禁、短期工作账本与长期项目记忆、暂停感知的定时例行任务，以及支持分屏直跳会话的原生指挥台。

## 核心特性

- **持久项目空间（Space）**：为本地仓库目录生成 HMAC-SHA256 防篡改信任签名，绑定专属主聊、常驻规则、并发槽位上限、模型预设与暂停状态。
- **并行不打架的工作树编排**：自动为后台任务创建隔离的 `.butler-worktrees/<slug>` 分支；支持派单前 `writeScopes` 改动范围重叠预警、任务依赖（`dependsOn`）、等待人类决策时自动让出并发槽位，以及预留 `+1` 人工优先槽防饿死。
- **代码级生命周期护栏**：通过 6 类 Antigravity Hook（`SessionStart`、`PreInvocation`、`PreToolUse`、`PostToolUse`、`PostInvocation`、`Stop`）硬执行总管 `RoundBudget`、首轮重调研拦截、禁止 `sleep`/轮询、Worktree 写入边界、高风险操作确认门禁、6 信号 `RunawayGuard` 死循环拦截，以及按基线差分注入的 `<butler-state>` 以保护前缀 KV 缓存。
- **确定性验收与两步核验门禁（Verdict Gate）**：任务完成前由代码自动校验 `done_when` 断言（`file_exists`、`contains`、`not_contains`、`heading`、`command_exit_0`）并要求工作树提交干净；高风险或开启门禁的任务自动触发独立只读核验官（`butler-verifier`），须主聊显式认领核验结论后方可结单。
- **安全可控的 Git 合入交付**：在指挥台直接查看工作树真实代码差异，先做无损合并冲突预演，经人工确认后再按 squash 或 merge 合入目标分支并自动清理临时工作树与分支。
- **双层记忆与工作态账本**：短期纠偏、约束与待确认问题存入带 TTL 与覆盖链的 Working-State Ledger，并自动注入后续执行线程；长期知识以扁平 Markdown（`MEMORY.md`、`*.md`）存放并建立 SQLite FTS5 索引，支持 `forgotten.md` 存量清理与防复写。
- **原生双视图指挥台 + 后台 Watchdog**：单一 `sidecar_sdk` Bun 守护进程同时承载事务性 SQLite `effects` 出箱调度、数据库租约抢占、10 分钟停滞检测、支持 `CRON_TZ` 且暂停感知的定时例行、主聊空闲时合批唤醒，以及左侧全页（`/full`）与右侧伴生栏（`/`）双视图界面，支持分屏直跳任意任务对话。

## 组件一览

| 组件 | 路径 | 职责 |
| --- | --- | --- |
| **原生指挥台 + Watchdog** | `sidecars/butler/` | 左侧全页（`/full`）与右侧伴生栏（`/`）指挥台、JSON HTTP API 与后台调度守护进程 |
| **MCP 服务端（`agy-butler_core`）** | `mcp/server.ts` | 提供 26 个 stdio JSON-RPC 2.0 工具，覆盖空间、任务、差异与合入、核验门禁、账本、记忆、例行与备份 |
| **生命周期钩子** | `hooks.json`、`scripts/hook.ts` | 快速 fail-closed 护栏（Bun 冷启动中位数 ~18 ms）、增量状态注入与零上下文折叠状态卡 |
| **定制 Agent** | `agents/` | `butler`（主聊总管）、`butler-worker`（隔离执行器）、`butler-explorer`（只读侦察）、`butler-verifier`（独立只读核验官） |
| **技能（Skills）** | `skills/` | `/butler`（空间初始化、总览、派单、合入、轮换）与 `/send-to-butler`（经显式确认的结构化任务交接） |

完整架构设计与数据模型说明见 [docs/architecture.md](./docs/architecture.md)。

## 运行环境要求

- macOS 或 Linux（依赖 POSIX Shell 与 Git Worktree）
- [Bun](https://bun.sh) `>= 1.5.0`（原生执行 TypeScript、`bun:sqlite`、`bun build` 与 `bun test`，无需 Node.js）
- **Google Antigravity**（`>= hub-2.43`），且 `agy` CLI 在 `PATH` 中可用

## 安装方式

```bash
git clone https://github.com/reedchan7/agy-butler.git
cd agy-butler
make setup
make install
```

`make install` 会自动构建前端脚本、仅拷贝纯净运行时文件到 `~/.gemini/config/plugins/agy-butler`，并执行 `agy plugin validate --strict` 严格校验。

如需卸载（保留 `~/.gemini/antigravity/plugin_data/agy-butler` 下的持久数据库与项目记忆）：

```bash
make uninstall
```

## 快速上手

1. 从 Antigravity 左侧边栏打开 **Butler** 全页指挥台（`/full`），或在聊天中点击右侧伴生栏入口 `[Butler](sidecar://agy-butler/butler/)`。
2. 在指挥台为你的代码仓库新建一个 Space，或在任意工作区运行 `/butler` 初始化并绑定空间。
3. 将工程任务拆分并派发到隔离 Git Worktree 并行推进；需要你拍板、查看 Diff 或预演合入冲突时，直接在指挥台一站式完成。
4. 在普通零散会话中可使用 `/send-to-butler` 提炼上下文，经你确认后无缝交接进对应 Space 后台推进。

## 本地开发与测试

```bash
make help           # 查看分组命令说明
make typecheck      # 运行 TypeScript 7.1 严格类型检查（tsc --noEmit）
make test           # 构建前端并运行全部 23 项单元与集成测试
make validate       # 严格校验已安装的全局插件目录
make standalone-ui  # 启动独立预览指挥台（http://127.0.0.1:4789/full）
```

## 开源协议

[MIT](./LICENSE)
