# Eisenhower Matrix — Agent 二开接手执行手册（AGENT_HANDOFF）

> **给后续接手的任意 AI Agent（Claude Code / Codex / Cursor 等）**：
> 你只需读完本文件，即可直接基于当前代码（基线 `v3.10.0`）继续二次开发、测试、提交与全平台打包，**无需重写既有模块，也无需全仓盲扫**。如需逐文件行数与接口明细清单，再按需查阅同目录的 [`PROJECT_ARCHIVE.md`](PROJECT_ARCHIVE.md)。

---

## 0. 接手启动协议（收到用户指令后先做这 3 件事）

1. **检查依赖状态（本仓库归档时已清掉本地缓存）**：
   - 归档状态不含 `node_modules/`、`dist/`、`src-tauri/target/`、`src-tauri/gen/`。
   - 若根目录缺少 `node_modules/`，先执行：
     ```bash
     npm ci
     ```
2. **确认当前代码基线**：
   - 最新正式版：`v3.10.0`（Windows / macOS arm64 & x64 / Linux / Android 全平台可打包）。
   - 分支约定：核心开发与发布均围绕 `main`；推送 `vX.Y.Z` Annotated Tag 自动触发 `.github/workflows/release.yml` 与 `.github/workflows/android.yml`。
3. **验证本机工具链**：
   - 运行 `which cargo || true`：如果本机**没有** Rust 1.90+ 工具链（本项目的常见开发机现状），**不要在本地浪费时间强行跑 `cargo`**；改完 Rust 代码后务必逐行做静态审查（结构体字面量、导入、借用、类型与 `#[test]`），最终由 GitHub Actions `ci.yml` 的 `rust-check`（`cargo check && cargo test`）实测兜底。
   - 前端与 Agent 集成测试可随时在本地通过 Node 22+ 跑完：`npm test && npm run test:agent && npm run perf:bundle`。

---

## 1. 架构速览（30 秒掌握全局数据流）

```text
[Vue 3 + TS 前端 src/]
   │  仅通过 invoke(...) 调 Tauri IPC（禁止前端直连 DB/网络）
   │  全局唯一状态源: src/composables/useTasks.ts
   ▼
[Rust / Tauri 后端 src-tauri/src/]
   ├── lib.rs       61 个 IPC 命令装配、窗口管理（主窗/悬浮球/Agent小窗）、每日自动快照
   ├── db.rs        SQLite (tasks / settings / feedback / sync_peers / task_events)
   ├── models.rs    全部前后端 & Agent 共享结构体
   ├── agent.rs     桌面内置 HTTP Bridge (127.0.0.1:47322, Bearer Auth, 25 组 /v1/* 路由)
   ├── openai.rs / jevai.rs / secrets.rs   多协议 AI 决策 + OS Keyring 密钥管理
   └── webdav.rs / sync.rs / updater.rs / binding.rs
        ▲
        │  同一份 SQLite tasks.db，100% 协议对等
        ▼
[Node 22+ Agent 运行时 agent/]（桌面未启动时自动接管）
   ├── db.mjs                 node:sqlite 完整对等实现
   ├── standalone-server.mjs  独立 HTTP Bridge + 弹窗静态页托管
   ├── bridge-client.mjs      优先复用桌面 Bridge，失败自动切 Standalone
   ├── mcp-server.mjs         MCP stdio（23 Tools / 8 Resources / 5 Prompts）
   ├── cli.mjs                26 个 CLI 子命令
   ├── ai.mjs / bind.mjs / updater.mjs / skill/SKILL.md
   └── agent.test.mjs         23 组端到端集成测试
```

---

## 2. 二开改码路由表（改什么需求 → 直接改哪几个文件）

| 你要做的改动 | 必改文件（按顺序） | 必须同步检查的事项 |
|---|---|---|
| **新增前端交互 / 弹窗 / 面板** | `src/components/<New>.vue`、`src/App.vue`（用 `defineAsyncComponent` 懒加载）、`src/types.ts`、`src/composables/useTaskMutations.ts` | 跑 `npm run perf:bundle` 确认 `main` JS 不超 `143,360 B`（当前 `142,857 B`，仅余 **503 B**！） |
| **修改主看板核心逻辑（速记/过滤/排序/拖拽/虚拟列表）** | `src/quickCapture.ts` / `src/boardFilter.ts` / `src/ordering.ts` / `src/triage.ts` / `src/virtualRows.ts` 及对应 `*.test.ts` | 纯逻辑保持在 `src/*.ts` 并配 Vitest 单测；`TaskCard.vue` 必须保留 `touch-action: none` |
| **新增或修改任务数据字段** | `src-tauri/src/models.rs` → `src-tauri/src/db.rs`（幂等迁移 + `TASK_COLUMNS` + `read_task` + 导入导出）→ `src-tauri/src/agent.rs` → `agent/db.mjs` → `src/types.ts` → UI 组件 | 同步保证 WebDAV/Peer 同步向后兼容；`grep` 检查所有 Rust 结构体字面量（含 `#[cfg(test)]`） |
| **新增 Agent API / MCP Tool / Resource / Prompt / CLI** | `src-tauri/src/models.rs` → `src-tauri/src/db.rs`（加 Rust `#[test]`）→ `src-tauri/src/agent.rs` → `agent/db.mjs` → `agent/standalone-server.mjs` → `agent/mcp-server.mjs` → `agent/cli.mjs` → `agent/skill/SKILL.md` & `.claude/skills/eisenhower-matrix/SKILL.md` → `agent/agent.test.mjs` | 1. Rust 与 Node 响应字段必须 100% 同名同型<br>2. 增减 MCP Prompt 时务必同步修改 `agent/agent.test.mjs:287` 的 `prompts.length` 断言（当前为 `5`） |
| **新增 Tauri IPC 命令** | `src-tauri/src/db.rs` → `src-tauri/src/lib.rs`（实现并注册进 `tauri::generate_handler![...]`）→ `src/composables/useTasks.ts` 或 `useTaskMutations.ts` / `useSettingsActions.ts` | 前端统一经 Composable 调用，不在组件里散落裸 `invoke` |
| **修改 AI 模型协议或密钥逻辑** | `src-tauri/src/{openai,jevai,secrets,models}.rs` + `agent/ai.mjs` | 严禁明文输出/回显 API Key；保留多 provider 独立 profile 记忆 |
| **修改打包或 CI 流水线** | `.github/workflows/{ci,release,android,build}.yml` | `release.yml` 保持 `macos-x64` 使用 `macos-15-intel`、`checksums` 容错与 `workflow_dispatch` 单平台补跑能力 |

---

## 3. 截至 v3.10.0 已具备的核心功能（勿重复开发）

- **极简四象限日常流**：象限原地录入 (`InlineQuickAdd.vue`)、单行速记 (`QuickCaptureModal.vue` + `quickCapture.ts`，自然语言日期/象限/重复周期/`#标签`)、卡片视觉去噪、已完成折叠抽屉 (`DoneDrawer.vue`)、快捷过滤 (`BoardFilterBar.vue`)、看板批量操作 (`BatchActionBar.vue`)、每日聚焦 (`DailyTriageModal.vue`)、>200 行虚拟滚动 + 增量 Delta 刷新。
- **周期任务与数据安全**：`daily`/`weekdays`/`weekly`/`monthly`（月末钳位 + 确定性 UID 防重复衍生）、软删除回收站与一键恢复、每日自动滚动本地备份、WebDAV (ETag) 与 Tailscale/局域网对等同步。
- **桌面增强与 AI 学习**：置顶悬浮球微交互、到期原生桌面通知、五问 AI 向导与多协议动态模型配置、用户纠偏学习画像（命中率与重要性/紧急性偏差）。
- **Agent 深度协同（Rust & Node 双端对等）**：
  - 置顶迷你交互小窗（`board` / `focus` / `pick` / `review` 人机确认闭环）；
  - 深度统计 `GET /v1/analytics`（自定义窗口环比、逐日序列、周期耗时、按时率、Streak、星期分布、长期积压、`by_tag` Top 30、`procrastination_tasks` Top 15）；
  - 零 Schema 破坏 `#标签` 无感提取与筛选（自动忽略 `#q1..#q4`、纯数字与 URL 锚点）；
  - 隐式行为轨迹表 `task_events`（180 天滚动记录 `due_postponed` / `quadrant_moved` / `reopened`，支持 `GET /v1/tasks/:id/events`）；
  - 原子批量混合写操作 `POST /v1/tasks/batch`（单事务最多 100 条，失败整批回滚）；
  - 低 Token 浓缩晨报/周报 `GET /v1/digest?period=daily|weekly`（含对应 MCP Resources 与 `weekly-digest` Prompt）。

---

## 4. 不可违反的 7 条工程红线

1. **首屏包体积硬门禁（`scripts/check-bundle.mjs`）**：
   - `main` JS ≤ `143,360 B`（当前 `142,857 B`，仅余 503 B）、CSS ≤ `24,576 B`（当前 `16,303 B`）。
   - `floating-ball` JS ≤ `112,640 B`（当前 `104,342 B`）、CSS ≤ `10,240 B`（当前 `7,981 B`）。
   - **所有新增非首屏组件与工具逻辑必须懒加载**，禁止直接同步导入 `App.vue` / `TaskCard.vue`。
2. **Rust / Node 双端 100% 对等**：
   - 任何 `/v1/*` 接口变更都必须同时落在 `src-tauri/src/` 与 `agent/`，保持字段名、类型、默认值与校验行为一致。
   - 默认任务查询始终**只返回未完成任务**（`done=false`），仅当调用方显式传 `include_done=true` / `done=true` / `completed_after` 时才返回已完成任务。
3. **SQLite 零破坏平滑升级**：
   - 仅允许幂等 `CREATE TABLE IF NOT EXISTS` 与安全的 `ALTER TABLE ADD COLUMN`；禁止破坏 3.x 既有表结构与跨设备导出/同步 JSON 协议。
4. **密钥与敏感文件零泄漏**：
   - 永不在日志、接口响应或对话中明文输出 API Key 或同步密钥；永不提交 `.env`、`*.keystore`、`*.jks`、`keystore.properties`。
5. **交互设计克制（做减法、无感日常）**：
   - 保持四象限界面干净轻量，不往主卡片和顶栏堆砌重型控件；非核心统计与重型功能优先走按需弹窗或 Agent 能力输出。
6. **Skill 双路径同步**：
   - 更新 `agent/skill/SKILL.md` 后必须保持 `.claude/skills/eisenhower-matrix/SKILL.md` 内容完全一致。
7. **四处版本号统一由脚本同步**：
   - 升级版本一律使用 `npm run release -- X.Y.Z`（自动同步 `package.json`、`src-tauri/Cargo.toml`、`src-tauri/Cargo.lock`、`src-tauri/tauri.conf.json`），禁止手工漏改。

---

## 5. 历次 CI 与跨平台高频踩坑清单

- **Rust 无本地 `cargo` 时的编译排雷**：
  - 每次修改 `src-tauri/src/models.rs` 的结构体字段后，务必执行 `grep -rn "<StructName>" src-tauri/src/` 核对每一处构造点（包括 `#[cfg(test)]` 内的测试代码），防止 CI `rust-check` 报缺字段编译失败。
- **Agent 测试 `prompts/list` 数量断言**：
  - `agent/agent.test.mjs:287` 硬断言了 `list.result.prompts.length`（当前为 `5`），新增或删除 MCP Prompt 时必须同步修改该数字。
- **macOS Release 队列取消处理**：
  - `.github/workflows/release.yml` 已将 `macos-x64` 切至 `macos-15-intel`，但 `macos-arm64`（`macos-latest`）高峰期偶发排队 15 分钟被 GitHub 自动取消（非代码问题）。遇到时只需补跑单平台即可（完成后会自动重新计算并覆盖完整 `SHA256SUMS.txt`）：
    ```bash
    gh workflow run release.yml -f tag=vX.Y.Z -f target=macos-arm64
    ```
- **Android 工作流注意点**：
  - `.github/workflows/android.yml` 使用 runner 镜像自带 Android SDK，**切勿**引入 `android-actions/setup-android@v3`（许可交互会直接 `exit 1`）。`src-tauri/gen` 不入库，由 CI 运行 `tauri android init` 自动生成。

---

## 6. 标准验证、提交与发版流程

### 本地全量验证（每次提交前必跑）
```bash
npm ci                                         # 首次接手或依赖变化时运行
npm test                                       # Vitest 前端单测（当前 16 files / 96 tests）
npm run test:agent                             # Node Agent 端到端测试（当前 23 tests）
npm run perf:bundle                            # vue-tsc + vite build + 首屏包体积门禁
```

### 发布新版本（如需发版）
```bash
# 1. 更新版本号（同步 4 处版本文件）
npm run release -- X.Y.Z

# 2. 更新 .github/workflows/release.yml 中的 env.RELEASE_BODY

# 3. 回归 Agent 测试（MCP initialize 会校验动态版本号）
npm run test:agent

# 4. 提交、打 Annotated Tag 并推送触发全平台构建
git add -A
git -c user.name="Eisenhower Matrix" -c user.email="dev@eisenhower.app" commit -m "feat: <改动说明> 并发布 vX.Y.Z"
git -c user.name="Eisenhower Matrix" -c user.email="dev@eisenhower.app" tag -a vX.Y.Z -m "Release vX.Y.Z"
git push origin main vX.Y.Z

# 5. 观察 CI 与 Release 直到全部通过（检查 7 项 Release 产物含 SHA256SUMS.txt）
gh run list --limit 5
```

### 阶段性收尾清理本地缓存（可选）
```bash
rm -rf src-tauri/target src-tauri/gen node_modules dist
git status --ignored -s   # 确认零残留
```
