# Eisenhower Matrix · Agent 开发交接

**[桌面版 v3.15.0](https://github.com/BevalZ/Eisenhower-matrix/releases/tag/v3.15.0)** 更新 [WebDAV](README.md#webdav-同步) 与 [Tailscale](README.md#tailscale-多端同步) 同步。内置 Agent 文件和接口沿用 v3.14.0。

**[桌面版 v3.14.0](https://github.com/BevalZ/Eisenhower-matrix/releases/tag/v3.14.0) 新增终端阅读视图，独立小窗与桌面 Agent 共用样式和审核规则。** 标签指向 `067bceb`。见[命令示例](docs/agent-integration.md#终端阅读视图)、[小窗截图](docs/agent-integration.md#独立小窗)和[需求术语速查表](docs/requesting-changes.md)。发布验证见 [HANDOFF.md](HANDOFF.md) 第 22 轮。

v3.13.1 修复了小窗把恢复提案误作新增的问题。先查回收站，再按[恢复提案示例](docs/agent-integration.md#从回收站恢复任务)传入原任务的整数 `task_id`。预演若显示「新增」，请取消并升级、重启桌面应用和相关 Agent 服务。

v3.13.0 新增[层级编号](docs/agent-integration.md#层级编号)。界面和 Agent 展示字符串 `display_id`，查询 `14.10` 时保留末尾的零。批量操作与小窗选择继续传本地整数 `id`。旧版 Bridge 缺少 `display_id` 时回退到 `id`。

## 0. 接手先做什么

在终端阅读结果时加 `--pretty`，格式由 [terminal.mjs](agent/terminal.mjs) 控制。脚本使用默认 JSON，保留提交所需的 `preconditions`。Vue 桌面小窗和[独立页面](agent/standalone-popup.html)共用[基础样式](agent/ui-base.css)、[小窗样式](agent/popup.css)和[审核规则](agent/popup-review.mjs)。独立服务优先使用已有的 `dist/index.html`。测试内置页面时需使用空目录作为 `distDir`。

**只在 GitHub Actions 编译。** 本地可运行 `npm run check:secrets` 和 `npm run test:agent`。`npm run test:secrets` 会用 Vite 构建临时 WebView 测试页，和前端测试、Rust 检查一起交给 [CI](.github/workflows/ci.yml)。

1. 运行 `git status -sb`、`git log -1 --oneline --decorate`，确认当前分支、工作区改动和版本。`main` 可能已领先发布标签。
2. 查看 [下一步开发建议](#下一步开发建议) 和 [现有接口示例](docs/agent-integration.md)。应用开发使用 Node 22 和 Rust stable，按本机情况检查 `node --version` 和 `cargo --version`。缺少依赖或锁文件变化时运行 `npm ci`。
3. 先用下面这条命令验证预演。`--db :memory:` 让本次 CLI 使用独立的内存数据库，退出后释放。省略它可能连到用户正在使用的看板。

```bash
node agent/cli.mjs preview --db :memory: --ops '[{"action":"create","ref":"qa","title":"验证"},{"action":"create","title":"部署","depends_on_ids":["@qa"]}]'
```

预期 `preview=true`、`affected_count=2`。在 `changes` 中核对两条记录的 `after.state`。“验证”为 `ready`，“部署”为 `blocked`。后者的 `after.plan.blocked_by_ids` 包含“验证”的临时编号。给同一条命令加上 `--pretty`，应看到“等待 #1 验证”和“仅预演，未写入”。

跨命令测试请让每次调用的 `--db` 指向同一份临时 SQLite 文件。正在等待的小窗依赖原 Bridge 进程，已提交的结果可在同库重启后查询。

## 下一步开发建议

**接下来重点验证真机交互和跨设备同步。** 先看 [任务组与历史复用](docs/task-workspace.md) 和 [接入示例](docs/agent-integration.md#任务组备注与历史复用)。[离线交互原型](docs/prototypes/task-workspace.html) 使用虚构数据。所有编译仅在 GitHub Actions 上运行。

| 已完成 | 开发和验证入口 |
|---|---|
| 备注、六态、归档与任务组 | `TaskEditDialog.vue`、`TaskNotes.vue`、`GroupPanel.vue`、`useWorkspace.ts`。看板按组筛选时，新增任务归入该组，归档任务从「已完成历史」查阅。 |
| 历史拆分与复用 | [草案](agent/history.mjs)供看板、MCP 和 CLI 共用。[范围查询](agent/history-scope.sql)要保留通向副本的中间层。[写入查重](agent/history-duplicate.sql)同时核对目标和实际父任务。前置候选可能改过名，重新选择步骤时清除先前的替换决定。 |
| 审核、冲突和重试 | [共享版本查询](agent/batch-versions.sql)、[Rust](src-tauri/src/batch_guard.rs) 与 [Node](agent/batch-guard.mjs) 必须对齐。组建、任务和关系一起提交。按 [共享夹具](agent/fixtures/workspace.json) 验证跨端重试和来源变化回滚。 |
| 简报和翻页 | [简报 SQL](agent/brief.sql)、[Node](agent/reads.mjs)、[Rust](src-tauri/src/agent/reads.rs) 共用[四任务样例](agent/fixtures/briefing.json)。区分 `attention_count` 与其中的 `ready_count`。沿 `next_cursor` 续页，`STALE_CURSOR` 时丢弃旧页重查。 |
| 审核回复和分页 | [Node 回执](agent/reviews.mjs)、[Rust 回执](src-tauri/src/agent/reviews.rs)、[两种小窗共用的审核规则](agent/popup-review.mjs)。小窗按最终勾选内容预演，核对完所有影响才能提交。用 `session <id>` 查结果，`recovered=true` 时按 `applied_task_ids` 重读。超时、未知和过期均不自动重发。 |
| 本机增量和交接 | [日志触发器](agent/workspace.sql)、[净变化查询](agent/changes.sql)、[组内交接](src/components/GroupHandoff.vue)。按 `task_uid` 合并，完成所有页后保存末页的 `change_cursor`。`reset_required` 时重建基线，跨日重读简报。 |
| 接入权限 | [设置](src/components/AgentAccessSettings.vue)、[独立服务](agent/access.mjs)、[桌面端](src-tauri/src/agent/access.rs)、[共享夹具](agent/fixtures/access.json)。检查权限切换、组外阻塞、旧提案和移组后的回执。 |
| 阻塞链与查重 | [匹配规则](agent/insights.mjs)供详情、小窗和 MCP 共用。普通关联不算等待项，取消的前置需要用户决定。仅更新标题时保留原任务版本，不复制其他字段。 |

### 下一轮建议

1. 在真实桌面与 Android 窗口检查长标题、中文输入法、软键盘和触屏拖动。重点检查历史步骤跨页选择、冲突后的重查，以及多选移组。
2. 用两台支持层级编号的设备和独立 WebDAV 测试文件复核[自动化场景](src-tauri/src/webdav/tests.rs)。先关闭测试设备的 AI 密钥发送开关，再使用虚构任务。离线添加同号子项和不同备注，轮流同步后检查双方旧号不变、冲突项续号、备注齐全。按 UID 核实同一任务，再查本机编号。若提示有待上传修改，请再次同步，避免使用覆盖恢复。
3. Linux 已验证同库升级后续读游标和同组交接。下一步在原生审核期间切到「仅提案」并限制任务组，核实旧审核失效、组外阻塞解除后可推进状态刷新。整库恢复后重新建基线，核实旧交接已清除。

### v3.14.0 验证记录

- `067bceb` 的 [CI 52895446951](https://github.com/BevalZ/Eisenhower-matrix/actions/runs/52895446951) 通过 349 项测试，跳过 1 项手动性能基准。[Release 52895786218](https://github.com/BevalZ/Eisenhower-matrix/actions/runs/52895786218) 的六个桌面包均通过摘要、版本和架构校验。[内置文件](src-tauri/src/binding.rs)由 41 份增至 46 份，新增终端格式化模块、独立页面、两份样式和审核模块。
- Linux deb 主程序和 AppImage 均用随包 CLI 验证了 `list`、`context`、`triage`、`preview`、`access`、`popup` 和 `session` 的 `--pretty` 输出。两种原生小窗和 Chromium 内置页面均在取消被引用的前置时禁用确认。41 条改选为 40 条后，重新预演并确认只写入 40 条。
- 两个 Linux 包均能读取 v3.13.1 的审核回执和组内交接。恢复子任务 `#1.10` 后，沿旧游标查询的增量在桌面和独立服务中一致。随包 MCP 恢复历史来源时，小窗分三页列出 83 项影响。

### 以往验证记录

- 发布提交 `d5a36e9` 的 [CI 52886208454](https://github.com/BevalZ/Eisenhower-matrix/actions/runs/52886208454) 通过前端 121 项、Agent 91 项、凭据扫描器 9 项和 Rust 126 项，另有 1 项手动基准跳过。[Release 52886486855](https://github.com/BevalZ/Eisenhower-matrix/actions/runs/52886486855) 补发 Apple Silicon 包后，六个包均通过摘要和架构校验，均含新增的 [proposal-actions.json](agent/proposal-actions.json) 等 41 份内置文件。
- Linux deb 主程序和 AppImage 均用随包 MCP 提交带标题的恢复提案。原生小窗显示原任务 `#42.1` 和原标题，三页列出 83 项影响，81 份副本均恢复来源。确认后 `applied_task_ids` 仅含原任务的整数 ID，未新增任务。无标题提案取消后仍在回收站。桌面和独立服务可互读提交、取消回执。
- 用 v3.13.0 的 deb 主程序建立测试库，删除子任务 `#1.10` 并保存组内交接。分别用 v3.13.1 两种 Linux 包打开旧库，核对旧回执、同组交接和恢复后的任务关系。沿旧游标查询时，桌面和独立服务的增量一致。
- 仅允许提案且限定任务组时，两个 Linux 包和 320 像素宽的 Chromium 独立小窗都通过恢复和取消测试。新版 CLI 连接 v3.13.0 桌面时拒绝恢复提案，保留正在审核的会话。见[渲染回归](src/reviewDisplay.test.ts)和[性能对照](docs/performance.md#审核与历史拆分复测)。
- `741438d` 的 [CI 52800023003](https://github.com/BevalZ/Eisenhower-matrix/actions/runs/52800023003) 通过前端 117 项、Agent 67 项、凭据扫描器 9 项和 Rust 119 项，另有 1 项手动基准按设计忽略。主窗 JS/CSS 为 136,245 / 18,484 B，悬浮球为 105,960 / 7,981 B。详见 [HANDOFF.md](HANDOFF.md) 第 18 轮。
- 本地可运行 `node scripts/benchmark-agent.mjs`。该脚本仅使用内存库和虚构任务。[万条任务复测](docs/performance.md#agent-万条任务复测)包含概览、查单项、筛选、预演、历史检索与空增量。另用 Chromium 验证了独立服务内置审核页的查重和 86 项影响跨 3 页确认。
- WebDAV 修复 `45ea686`、`d47d1b7` 已通过 [CI 52769714550](https://github.com/BevalZ/Eisenhower-matrix/actions/runs/52769714550)。14 项新增 Rust 测试覆盖并发冲突、同步期间本机写入、缓存恢复及双库合并。前端已验证上传失败时刷新已合并的任务并保留错误。真实网盘和两台设备仍待验证，见 [HANDOFF.md](HANDOFF.md) 第 17 轮。
- 编号提交 `2d090d0` 的 [CI 52560195231](https://github.com/BevalZ/Eisenhower-matrix/actions/runs/52560195231) 发现恢复时序号互换。修复提交 `cb142af` 已通过本地 Agent 46 项和内存 SQLite 模拟，并随 `4910435` 推送到 `main`。[CI 52709067983](https://github.com/BevalZ/Eisenhower-matrix/actions/runs/52709067983) 已验证前端与 Rust 检查通过。详见 [HANDOFF.md](HANDOFF.md) 第 16 轮和第 15 轮。
- 发布提交 `0e637cd` 的 [CI 52548200547](https://github.com/BevalZ/Eisenhower-matrix/actions/runs/52548200547) 通过前端 111 项、Agent 44 项、凭据扫描器 9 项和 Rust 87 项测试。另有 1 项手动性能基准按设计跳过。
- CLI `preview --db :memory:` 已确认新建任务和前置关系会返回 `affected_count=2`，第二项为 `blocked`。
- 类型检查、凭据扫描、生产构建、首屏预算及 `cargo check` 均已在 GitHub Actions 通过。

## 1. 架构与数据流

```text
主看板 → useTasks / useTaskMutations → Tauri IPC → Rust Db → SQLite
Agent → MCP / CLI → bridge-client.mjs
                     ├─ 桌面 Bridge      → agent.rs → db.rs + planning.rs
                     └─ 独立 HTTP 服务   → standalone-server.mjs → db.mjs + planning.mjs
桌面或 dist 小窗 → AgentPopup.vue → agentBridge.ts → Tauri IPC 或本机 HTTP
无 dist 的独立小窗 → standalone-popup.html → 本机 HTTP → standalone-server.mjs
```

- 默认共用 `tasks.db`。通过 [bridge-client.mjs](agent/bridge-client.mjs) 发现桌面服务，必要时启用独立服务。先核对 `/v1/health` 的能力标记，特别是 `agent_reads`、`preview_pages`、`durable_reviews`、`history_reads`、`change_feed`、`handoffs`、`duplicate_titles` 和 `access_policy`。恢复提案还需 `restore_proposals=true`。若收到 `UNSUPPORTED`，保留原会话，不要删参数重试或自动改走直接写入。
- Rust 与 Node 共用 [task-edges.sql](agent/task-edges.sql)。新增独立运行时文件时检查 [binding.rs](src-tauri/src/binding.rs) 的嵌入清单，确保安装版也有该文件。
- 工作区 MCP 提供 **35 个工具、8 个资源、6 个提示词**。v3.12.0 有 29 个工具。工具与示例见 [接入指南](docs/agent-integration.md)。`initialize` 返回的版本来自运行时，Bridge 能力以实际连接结果为准。

## 2. 按需求定位代码

| 改动 | 入口与相关检查 |
|---|---|
| 新增详情或筛选交互 | `src/components/TaskEditDialog.vue`、`TaskCard.vue`、`DoneDrawer.vue`、`BoardFilterBar.vue`，配合 `src/boardFilter.ts`、`src/types.ts` 和 `src/composables/useTaskMutations.ts`。保持按需加载。 |
| 看板排序、推荐与拖拽 | `src/ordering.ts`、`triage.ts`、`virtualRows.ts`、`taskSnapshot.ts`、`taskDelta.ts` 和对应测试。保留 `TaskCard.vue` 的 `touch-action: none` 与卡片高度重测。 |
| 任务字段或表 | `src-tauri/src/models.rs`、`db.rs`、`agent.rs`、`agent/db.mjs`、`src/types.ts`。检查迁移、查询列、反序列化、测试构造、备份、WebDAV 和对等同步。 |
| WebDAV | [同步逻辑](src-tauri/src/webdav.rs)、[数据库快照](src-tauri/src/db.rs) 和 [回环测试](src-tauri/src/webdav/tests.rs)。新增可同步实体时，检查合并、快照、版本比对和缓存失效。 |
| 关系与预演 | `src-tauri/src/planning.rs`、`agent/planning.mjs`、`agent/task-edges.sql`、`src/components/TaskLinksEditor.vue`。回归 [共享夹具](agent/fixtures/linked-tasks.json) 的等待顺序、循环和回滚。 |
| Agent 读写和审核 | `src-tauri/src/agent.rs`、`agent/standalone-server.mjs`、`bridge-client.mjs`、`mcp-server.mjs`、`cli.mjs`、`src/agentBridge.ts`、`AgentPopup.vue`。协议变动同步更新测试、接入指南和两份 Skill。 |
| 提案动作 | [动作表](agent/proposal-actions.json)、[Node 校验](agent/planning.mjs)、[Rust 校验](src-tauri/src/agent.rs)、[桌面小窗](src/components/AgentPopup.vue)。新增动作时同时检查 MCP 枚举、旧服务能力、预演与提交。删除回执用 `deleted_ids`，恢复回执用 `applied_task_ids`。 |
| Tauri IPC | `src-tauri/src/lib.rs` 注册 `tauri::generate_handler!`，前端经 `useTasks.ts`、`useTaskMutations.ts` 或 `useSettingsActions.ts` 调用。 |
| AI 与凭据 | `src-tauri/src/{openai,jevai,secrets,models}.rs`、`agent/ai.mjs`。检查多协议配置、密钥同步开关和脱敏。 |

## 3. 兼容 v3.12.0 的调用

下面保留旧版行为，供排查版本差异。新版优先用[一致分页](docs/agent-integration.md#精简简报和一致分页)和[完整预演](docs/agent-integration.md#确认冲突与迟到的回复)。

- **日常看板** · 原地录入、自然语言速记、标签、过滤、批量操作、已完成抽屉、每日聚焦、悬浮球、截止提醒与 AI 分类纠偏。超过 200 行时按象限开启虚拟列表。
- **数据** · 支持 `daily`、`weekly`、`monthly` 和 `every:N`（1–365 天），周期任务用确定性 UID 防止重复衍生。软删除可恢复，提供本地快照、WebDAV 和桌面对等增量同步。`clear_done` 会软删除完成项，工作区已将日常入口改为归档。
- **调研** · `compact=true` 每页默认 30、上限 100。沿 `next_offset` 查到 `null`，再按 `ids` 读完整描述。`plan.blocked_by_ids` 是直接等待项，可跨页。需要核实延期、移动、重开时读 `/v1/tasks/:id/events`。`task_events` 有 180 天保留期限。另有 `digest`、`analytics` 和学习画像。
- **展示与审核** · `board`、`focus`、`pick`、`review` 小窗支持按 `task_ids` 展示建议，`task_notes` 可注明理由。选择反馈和批准写入分开处理。超时后勿自动重提。
- **写入** · `/v1/tasks/preview` 与 `/v1/tasks/batch` 复用事务校验，每批最多 100 项。前者回滚，`changes` 最多 40 项，以 `affected_count` 判断是否截断。后者失败整批回滚。带关系或 `ref` 的审核整批应用，普通审核逐项处理。批量目标用 `id`，审核目标用 `task_id`。更新只传变化字段，关系列表整组替换。

## 4. 兼容性与工程约束

1. 新增非首屏功能优先懒加载。[v3.14.0 CI](https://github.com/BevalZ/Eisenhower-matrix/actions/runs/52895446951) 实测主窗 JS/CSS 为 137,971 / 18,484 B，悬浮球为 105,960 / 7,981 B。四项均与 v3.13.1 相同。预算见 [check-bundle.mjs](scripts/check-bundle.mjs)。
2. 两端对齐字段、默认值、错误与事务语义。任务默认查未完成。任务关系对外用本地 ID，存储和同步用稳定 UID。迁移要可重复，旧客户端省略新字段时保留现有数据。
3. 普通弹窗结果不含连接凭据。`serve` 的启动输出和发现文件含凭据，勿提交或转发。`sync_ai_key` 默认开启时当前 AI 密钥可随同步写入 WebDAV 明文文件。
4. 两份 Skill 路径为 `agent/skill/SKILL.md` 和 `.claude/skills/eisenhower-matrix/SKILL.md`，保持内容一致。新增提示词需更新 `agent/agent.test.mjs` 中 `prompts.length` 的断言。
5. 修改后端结构体时同时检查 `#[cfg(test)]` 下的构造点。桌面端在创建窗口前注册 `AppState`。Android 继续使用运行器自带 SDK 和 CI 生成的 `src-tauri/gen/android`。

## 5. 验证和发布

[HANDOFF.md](HANDOFF.md) 第 6 节列出本地检查和远程验证范围。针对 Agent 改动可先跑 `npm run test:agent`，再核对相同提交的 GitHub Actions 结果。

有 Playwright 和对应的 Chromium 时，用 `node --test scripts/check-agent-popup.mjs` 跑[独立小窗回归](scripts/check-agent-popup.mjs)。测试仅用内存库和虚构任务，覆盖 320 像素窗口、深浅主题、勾选顺序、键盘回复、缺失前置和跨页改选。日常 `npm run test:agent` 无需 Playwright。

验证内置 Agent 时，按 [binding.rs](src-tauri/src/binding.rs) 清单在独立目录准备文件和 `.bundle-version`。确保上级目录没有 `package.json`，也没有设置 `EISENHOWER_VERSION`。核对 MCP 的 `initialize` 与 [更新器](agent/updater.mjs) 返回相同的应用版本，并确认同版不提示升级。

发布新版本时，先用 `npm run release -- X.Y.Z --dry-run` 核对，再去掉 `--dry-run` 更新四个版本文件。脚本不更新 `package-lock.json`，需另核对锁文件根包版本和 `.github/workflows/release.yml` 中的 `RELEASE_BODY`。提交时仅暂存本次变更。

推送 `main` 只触发 CI。确认发布提交和 CI 后推送对应的 `vX.Y.Z` 附注标签。脚本的 `--tag` 只处理本地标签，不会推送。`release.yml` 构建桌面端，Android 仅手动触发。

若某平台确已失败或取消，先查该任务的注释和失败步骤。记录发布页现有文件的 ID、大小和摘要。修复原因后可用 `gh run rerun RUN_ID --job JOB_ID` 重跑该平台，依赖它的清单任务会随之重跑。正常排队时无需重复触发。也可用 `gh workflow run release.yml --ref vX.Y.Z -f tag=vX.Y.Z -f target=macos-arm64` 指定实际标签和平台。补跑后核对原有包未变、缺失包已上传、`SHA256SUMS.txt` 包含所有包且逐项校验通过。见 [HANDOFF.md](HANDOFF.md#4-远程观察构建)。
