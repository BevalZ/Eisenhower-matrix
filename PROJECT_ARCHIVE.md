# Eisenhower Matrix — 项目归档全景文档（v3.10.0）

> 本文档为 **Eisenhower Matrix** 截至 **v3.10.0** 的完整功能与代码归档基准。仓库内仅保留可复现、可直接打包的核心源码、配置、锁文件、测试与 CI/CD 工作流；后续可在任意环境直接 `git clone` → `npm ci` → 测试/打包，或在现有代码基础上继续演进，无需重写。
>
> **新 Agent 快速接手二开**：请优先阅读根目录的 **[`AGENT_HANDOFF.md`](AGENT_HANDOFF.md)**（含启动检查清单、改码路由表、7 条工程红线、CI 踩坑与标准发版命令）。

- **当前版本**：`3.10.0`（Tag：`v3.10.0`，Release：https://github.com/BevalZ/Eisenhower-matrix/releases/tag/v3.10.0）
- **技术栈**：Vue 3 + TypeScript + Vite（零 UI 框架、手写 CSS） · Tauri v2 + Rust + SQLite (`rusqlite`) · Node.js 22+ (`node:sqlite`) Agent Standalone / MCP / CLI
- **支持平台**：Windows (`x64` NSIS 安装版 / 便携版)、macOS (`aarch64` / `x64` `.dmg`)、Linux (`amd64` `.AppImage` / `.deb`)、Android (`aarch64` `.apk` / `.aab`)

---

## 一、全部功能清单

### 1. 四象限极简无感日常体验（Desktop & Android）
- **四象限核心看板**：Q1 重要且紧急 / Q2 重要不紧急 / Q3 紧急不重要 / Q4 不重要不紧急；象限级局部排序（分数 `priority` 与 ID 决胜）、拖拽跨象限重排、触屏长按拖拽与滑动防误触。
- **象限原地录入（`InlineQuickAdd.vue`）**：每个象限列内直接敲回车即建任务，无需打开弹窗；支持单行速记自然语言解析。
- **单行速记弹窗（`QuickCaptureModal.vue` · `quickCapture.ts`）**：全局快捷键 `N` / 悬浮球一键唤起，支持自然语言解析截止时间（`今天`/`明天`/`后天`/`下周一`/`3天后`/`HH:mm` 等）、象限标记（`#q1`–`#q4` / `!1`–`!4`）、重复周期（`每天`/`工作日`/`每周`/`每月`）与 `#标签` 无感提取（保留在标题内，自动过滤 `#q1`–`#q4`、纯数字 `#123` 与 URL `#fragment`）。
- **卡片视觉去噪与已完成折叠（`TaskCard.vue` · `DoneDrawer.vue`）**：隐藏冗余元信息，悬停或选中按需展开操作；已完成任务折叠收入抽屉并支持一键恢复或批量清理。
- **顶栏按需显隐与快捷过滤（`BoardFilterBar.vue` · `boardFilter.ts`）**：支持关键词与 `#标签` 大小写不敏感检索、仅看逾期/今日/周期任务/特定象限等组合过滤。
- **每日聚焦向导（`DailyTriageModal.vue` · `triage.ts`）**：汇总已逾期、今日截止、建议升级象限（Q2→Q1 / Q4→Q3）与 Q1 焦点任务，支持一键处理。
- **看板批量操作（`BatchActionBar.vue` · `useBatchActions.ts`）**：多选任务批量完成、跨象限移动、软删除与撤销恢复。
- **周期性重复任务（`recurrence.ts`）**：支持 `daily` / `weekdays` / `weekly` / `monthly`（月末自动钳位），勾选完成时按确定性 UID 自动且仅衍生一次下期任务。
- **大列表性能优化**：超过 200 行的象限自动切换虚拟滚动窗口（`QuadrantColumn.vue` + `virtualRows.ts`）；增量 Delta 同步拉取（`get_tasks_delta` + `taskDelta.ts` + `taskSnapshot.ts`）、刷新队列合并（`refreshQueue.ts`）与惰性分包加载。

### 2. 桌面悬浮球与到期提醒
- **置顶悬浮球（`FloatingBall.vue`）**：支持最小化为迷你状态球，实时展示 Q1/逾期数量与微交互动画，一键唤起单行速记或还原主窗口。
- **到期提醒与桌面通知（`useDueReminders.ts`）**：分钟级轮询仅对含截止时间的任务计算签名，结合本地去重记录触发原生桌面通知。

### 3. AI 决策分类与用户学习画像
- **AI 对话式五问向导（`TaskWizard.vue` · `wizard.ts`）**：输入任务标题与背景，自动打分（重要性 `0–4`、紧急性 `0–4`）并归入象限；无模型配置时自动降级本地启发式打分。
- **多协议动态模型配置**：支持 OpenAI 兼容协议（含本地 Ollama/LM Studio 任意端口与自定义 `base_url`）、Anthropic 协议、TypeSafe AI (`jevai`)，支持自定义自然语言偏好（`capabilities`）与模型连通性测试。
- **API Key 安全管理（`secrets.rs` / `agent/ai.mjs`）**：优先 OS Keyring（Windows Credential Manager / macOS Keychain / Linux Secret Service）与环境变量级联，支持可选跨设备同步密钥开关，所有接口永不回显明文 Key。
- **分类纠偏学习画像（`feedback` 表 · `StatsPanel.vue`）**：当用户手动修正 AI 分配的象限时自动记录纠偏样本，实时计算 AI 命中率、重要性/紧急性系统偏差与最近纠偏明细，同时向桌面端和 Agent 开放。

### 4. 数据安全、自动快照与多端同步
- **每日自动滚动备份**：启动时自动在本地备份目录生成 JSON 快照并滚动保留，支持一键导出/导入全量 JSON 与打开备份目录。
- **软删除回收站与恢复**：删除任务写入 `deleted_at` 软删除标记（保留 Tombstone 用于跨端同步），支持按 ID 恢复误删任务。
- **WebDAV 跨平台同步（`webdav.rs`）**：支持任意 WebDAV 网盘，结合 ETag 防并发覆盖，桌面端与 Android 端通用。
- **Tailscale / 局域网对等直连同步（`sync.rs`）**：仅桌面端，基于共享密钥 + LWW (`updated_at` 单调戳) 双向增量合并，支持多 Peer 一键同步。
- **应用内更新检查（`updater.rs` · `UpdateNoticeModal.vue` · `agent/updater.mjs`）**：对接 GitHub Releases，按终端系统/架构精确匹配安装包并强制校验 `SHA256SUMS.txt`。

### 5. Agent 深度协同体系（Rust Bridge 与 Node Standalone 100% 对等）
- **双通道本地服务**：桌面应用内置 Rust HTTP Bridge（`src-tauri/src/agent.rs`，默认 `127.0.0.1:47322`，Bearer Token 鉴权）；桌面端未运行时，MCP/CLI 自动无缝降级到 Node Standalone Server（`agent/standalone-server.mjs`），直连同一份 SQLite 数据库。
- **置顶迷你交互小窗口（`AgentPopup.vue` · `agentBridge.ts`）**：支持 4 种协同模式——`board`（浏览/速记）、`focus`（聚焦象限或任务）、`pick`（多选回传）、`review`（展示 Agent 整理的结构化提案，用户勾选/微调象限/写附言后一键落库并实时回传给 Agent）。
- **深度多维效率统计（`GET /v1/analytics`）**：
  - 自定义统计窗口（`days=1..365`）与积压阈值（`stale_days`）。
  - 返回新增/完成/净积压变化及上一周期环比、逐日新增与完成序列（`daily_series`）、周期耗时均值/中位数及各象限平均耗时、按时完成率（`on_time_rate`）、当前与最长连续完成天数（`streak`）、周一至周日高产分布（`weekday_completed`）、周期性任务统计、长期积压 Top 20（`stale_tasks`）与回收站计数。
- **零 Schema 破坏的 `#标签` 聚合与筛选（v3.10.0）**：
  - 从 `title` + `description` 实时提取小写去重 `#tags`，兼容全部历史同步与导出格式；Agent 创建/更新/批量写入支持 `tags: string[]` 自动追加缺失 `#tag`。
  - `GET /v1/tasks` 支持 `tag` / `tags` 过滤；`GET /v1/analytics` 输出 `by_tag` Top 30 项目/主题统计。
- **隐式行为轨迹与拖延诊断（`task_events` · v3.10.0）**：
  - 本地自动记录 `due_postponed`（截止日顺延）、`quadrant_moved`（跨象限移动）、`reopened`（完成后重启），180 天滚动自动清理。
  - `GET /v1/analytics` 暴露 `postpone_events_in_window`、`q2_to_q1_escalations_in_window`、`reopen_events_in_window` 与按 `postpone×3 + reopen×2 + move` 加权排序的 `procrastination_tasks` Top 15。
  - `GET /v1/tasks/:id/events` / MCP `eisenhower_get_task_history` / CLI `history <id>` 支持单任务轨迹溯源。
- **原子批量混合写操作（v3.10.0）**：
  - `POST /v1/tasks/batch` / MCP `eisenhower_batch_mutate` / CLI `batch`：单次 SQLite 事务内最多执行 100 条混合操作（`create`/`update`/`move`/`complete`/`delete`/`restore`），任一校验失败整批自动回滚，支持周期任务完成自动衍生与行为轨迹写入。
- **Token 友好的浓缩 Digest 简报（v3.10.0）**：
  - `GET /v1/digest?period=daily|weekly&days=...` / MCP `eisenhower_get_digest` / CLI `digest`：一次返回精简 `summary`、`focus_top` (Top 5)、`completed_highlights` (Top 15)、`risk_watch`（积压/拖延/待升级）、`top_tags` (Top 8) 与 `learning`。
- **一键宿主绑定与升级（`binding.rs` / `agent/bind.mjs`）**：自动向 Claude Code、Codex、Cursor 等宿主写入 MCP 配置与 `SKILL.md`，升级时不覆盖既有环境变量与密钥。

---

## 二、完整代码地图（全部核心文件清单）

仓库共计核心代码/配置/工作流约 **3.4 万行**，按层次完整映射如下：

### 1. 前端应用（`src/` · Vue 3 + TypeScript）

#### 入口、样式与全局类型
| 文件 | 行数 | 职责 |
|---|---:|---|
| `index.html` | 15 | Vite 单页入口 HTML |
| `src/main.ts` | 38 | Vue 应用挂载、主题初始化与入口引导 |
| `src/App.vue` | 446 | 主窗口/悬浮球/Agent 弹窗路由分发、全局快捷键、看板/统计切换与懒加载协调 |
| `src/style.css` | 414 | 全局设计 Token（浅色/深色主题）、基础排版与响应式布局 |
| `src/types.ts` | 364 | 全部前后端共享 TypeScript 类型定义与四象限元数据 |
| `src/env.d.ts` | 6 | Vite / Vue 模块类型声明 |

#### 核心组件（`src/components/`）
| 文件 | 行数 | 职责 |
|---|---:|---|
| `src/components/QuadrantBoard.vue` | 370 | 四象限看板网格、键盘跨象限导航、拖拽落点编排与 Ghost 渲染 |
| `src/components/QuadrantColumn.vue` | 321 | 单象限任务列（>200 行自动启用虚拟窗口）、集成 `InlineQuickAdd` 与 `DoneDrawer` |
| `src/components/TaskCard.vue` | 272 | 任务卡片（去噪极简展示、勾选、截止徽标、触屏拖拽 `touch-action: none`） |
| `src/components/InlineQuickAdd.vue` | 112 | 象限原地极速录入输入框（回车直建 + 自然语言速记解析） |
| `src/components/DoneDrawer.vue` | 119 | 象限内已完成任务折叠抽屉与恢复/清理交互 |
| `src/components/QuickCaptureModal.vue` | 249 | 单行速记弹窗（实时高亮解析结果：象限、截止时间、周期、`#标签`） |
| `src/components/BoardFilterBar.vue` | 256 | 主看板快捷搜索与过滤条（关键词/`#标签`/逾期/今日/周期/象限） |
| `src/components/BatchActionBar.vue` | 225 | 看板多选批量操作浮动栏（批量完成/移动/删除） |
| `src/components/DailyTriageModal.vue` | 427 | 每日聚焦弹窗（逾期、今日截止、建议升级象限、Q1 焦点） |
| `src/components/TaskWizard.vue` | 725 | AI 对话式五问新建向导（支持本地兜底估算与纠偏反馈） |
| `src/components/TaskEditDialog.vue` | 194 | 任务详情编辑弹窗（标题、描述、象限、截止时间、重复周期） |
| `src/components/StatsPanel.vue` | 458 | 统计与 AI 学习画像面板（完成趋势、象限分布、纠偏命中率） |
| `src/components/SettingsDialog.vue` | 1203 | 设置中心（常规/主题/提醒、AI 决策模型、数据导入导出/自动快照、WebDAV、Tailscale 多端、Agent 桥接与宿主绑定） |
| `src/components/FloatingBall.vue` | 207 | 桌面置顶悬浮球微交互窗口 |
| `src/components/AgentPopup.vue` | 1372 | Agent 双向协同迷你小窗口（`board` / `focus` / `pick` / `review` 四模式） |
| `src/components/ToastHost.vue` | 97 | 全局轻提示与撤销动作条（懒加载） |
| `src/components/UpdateNoticeModal.vue` | 178 | 新版本发布提醒与更新弹窗 |

#### 组合式状态（`src/composables/`）
| 文件 | 行数 | 职责 |
|---|---:|---|
| `src/composables/useTasks.ts` | 221 | 全局任务状态唯一入口（IPC 封装、Delta 游标、乐观更新与回滚、象限分组） |
| `src/composables/useTaskMutations.ts` | 108 | 懒加载写操作封装（创建、更新、切换完成、批量删除、恢复、带撤销提示） |
| `src/composables/useBoardDrag.ts` | 426 | 指针拖拽与触屏长按/滑动手势识别、Ghost 跟随与落点计算 |
| `src/composables/useDueReminders.ts` | 146 | 到期提醒分钟时钟、签名去重与原生桌面通知派发 |
| `src/composables/useBatchActions.ts` | 28 | 看板多选状态与批量动作协调 |
| `src/composables/useSettingsActions.ts` | 127 | 设置读写、WebDAV/Peer 同步与备份动作封装 |
| `src/composables/useToast.ts` | 53 | Toast 消息队列管理 |
| `src/composables/usePlatform.ts` | 26 | 运行平台识别（Desktop vs Android） |
| `src/composables/useAppEvent.ts` | 18 | Tauri 全局事件监听统一封装 |

#### 纯逻辑引擎与测试（`src/*.ts` & `src/**/*.test.ts`）
| 模块 | 测试文件 | 职责 |
|---|---|---|
| `src/quickCapture.ts` (98行) | `src/quickCapture.test.ts` (53行) | 单行速记解析（象限、自然语言截止日、周期、`#tag` 静默提取） |
| `src/boardFilter.ts` (64行) | `src/boardFilter.test.ts` (68行) | 看板搜索（含 `#tag` 大小写无关匹配）与多维过滤谓词 |
| `src/triage.ts` (98行) | `src/triage.test.ts` (74行) | 每日聚焦分组算法（逾期/今日/待升级/Q1 Top） |
| `src/recurrence.ts` (50行) | `src/recurrence.test.ts` (42行) | 重复周期规范化与文案格式化 |
| `src/due.ts` (46行) / `src/dueInput.ts` (94行) | `src/due.test.ts` (128行) | 截止时间解析、相对日期计算与状态分级 |
| `src/ordering.ts` (172行) | `src/ordering.test.ts` (197行) | 象限内优先级排序、插槽落点计算与触屏手势意图判断 |
| `src/virtualRows.ts` (109行) | `src/virtualRows.test.ts` (78行) | 虚拟列表前缀和偏移、可视窗口与二分落点 |
| `src/refreshQueue.ts` (52行) | `src/refreshQueue.test.ts` (83行) | 并发刷新合并与读写互斥队列 |
| `src/taskSnapshot.ts` (28行) | `src/taskSnapshot.test.ts` (47行) | 全量快照对象引用复用（零冗余重渲染） |
| `src/taskDelta.ts` (69行) | `src/taskDelta.test.ts` (54行) | 增量 Delta 合并与游标重置回落 |
| `src/wizard.ts` (150行) | `src/wizard.test.ts` (101行) | 五问向导题库、本地启发式评分与归类 |
| `src/agentBridge.ts` (361行) | `src/agentBridge.test.ts` (109行) | Agent 弹窗双传输层（IPC / HTTP Bridge）、提案规范化与 MCP 配置生成 |
| — | `src/performance.test.ts` (112行) | 10,000 任务刷新/增量合并/5,000 批量重排/拖拽几何性能回归基准 |
| — | `useTasks/useDueReminders/useAppEvent.test.ts` | 核心 Composable 单元测试 |

---

### 2. Rust / Tauri 后端（`src-tauri/`）

| 文件 | 行数 | 职责 |
|---|---:|---|
| `src-tauri/src/main.rs` | 5 | 桌面端二进制入口（转发至 `lib::run`） |
| `src-tauri/src/lib.rs` | 1744 | Tauri 应用装配、61 个 IPC 命令注册、多窗口（主窗/悬浮球/Agent 小窗）管理、每日自动备份与后台服务启动 |
| `src-tauri/src/models.rs` | 961 | 全量数据模型与序列化结构体（Task、Stats、Triage、Analytics、TagAnalytics、TaskEventRecord、ProcrastinationTaskInfo、DigestSnapshot、AgentBatchOp/Result、AI/Sync 配置等） |
| `src-tauri/src/db.rs` | 4440 | SQLite 持久层（WAL/PRAGMA/迁移/索引、CRUD、周期衍生、软删除与恢复、Delta 增量、多维 Analytics、`#tag` 提取、`task_events` 轨迹、Digest、原子 `execute_batch_ops`、导入导出与全套 Rust 单元测试） |
| `src-tauri/src/agent.rs` | 1951 | 本地 HTTP Bridge 服务器（Bearer 鉴权、25 个 `/v1/*` 路由、弹窗会话同步/长轮询、事件队列与桌面端联动） |
| `src-tauri/src/sync.rs` | 956 | Tailscale / 局域网对等 HTTP 同步服务端与客户端（共享密钥校验、双向 LWW 合并） |
| `src-tauri/src/webdav.rs` | 129 | WebDAV 上传/下载与 ETag 乐观锁同步 |
| `src-tauri/src/binding.rs` | 538 | 一键检测并绑定/解绑各 Agent 宿主的 MCP Server 与 `SKILL.md` |
| `src-tauri/src/updater.rs` | 365 | GitHub Releases 版本检查、缓存与平台资产解析 |
| `src-tauri/src/secrets.rs` | 341 | OS Keyring 密钥安全存储与环境变量级联 |
| `src-tauri/src/openai.rs` | 289 | OpenAI / Anthropic 兼容协议分类请求、重试与结构化响应解析 |
| `src-tauri/src/jevai.rs` | 142 | TypeSafe AI (`jevai`) 分类适配器 |
| `src-tauri/src/http.rs` | 39 | 共享 `reqwest` HTTP 客户端池 |
| `src-tauri/build.rs` | — | Tauri 构建脚本 |
| `src-tauri/Cargo.toml` / `Cargo.lock` | — | Rust 依赖与锁定版本 |
| `src-tauri/tauri.conf.json` / `tauri.android.conf.json` | — | 桌面与 Android 端打包配置 |
| `src-tauri/capabilities/default.json` | — | Tauri v2 窗口权限声明 |
| `src-tauri/icons/` & `icons-src/` | — | 全平台图标资源（Windows/macOS/Linux/Android/iOS）与 SVG 源文件 |

---

### 3. Agent 独立运行时、MCP Server、CLI 与 Skill（`agent/`）

| 文件 | 行数 | 职责 |
|---|---:|---|
| `agent/db.mjs` | 1948 | Node (`node:sqlite`) 数据层，与 `src-tauri/src/db.rs` 保持 Schema 与算法 100% 对等（含 `#tag`、`task_events`、`getAnalytics`、`getDigest`、`executeBatchOps`、SQL 下推筛选与语句缓存） |
| `agent/mcp-server.mjs` | 959 | JSON-RPC 2.0 MCP stdio 服务器（23 Tools + 8 Resources + 5 Prompts） |
| `agent/standalone-server.mjs` | 842 | 独立 HTTP Bridge 服务（桌面端未启动时自动拉起，提供全部 `/v1/*` API 与弹窗静态资源托管） |
| `agent/ai.mjs` | 795 | Node 侧 AI 决策模型配置、多协议分类与 OS Keyring TTL 缓存读取 |
| `agent/updater.mjs` | 724 | 跨平台版本检查、安装包下载、`SHA256SUMS.txt` 防篡改校验与一键升级 |
| `agent/cli.mjs` | 516 | 统一命令行入口（26 个子命令，支持 JSON 输出与自定义 `--db`） |
| `agent/bind.mjs` | 267 | 终端侧 Agent 宿主自动绑定/解绑（保护既有环境变量与密钥） |
| `agent/bridge-client.mjs` | 257 | 智能桥接客户端（优先复用桌面 Rust Bridge，自动健康缓存与故障切换至 Standalone） |
| `agent/paths.mjs` | 36 | 跨平台数据目录与 SQLite 路径解析 |
| `agent/skill/SKILL.md` | 80 | Agent 协同技能说明书（已同步至 `.claude/skills/eisenhower-matrix/SKILL.md`） |
| `agent/agent.test.mjs` | 2187 | 23 组端到端集成测试（HTTP Bridge、MCP stdio、CLI、弹窗协同、周期任务、v3.9 统计、v3.10 标签/轨迹/Digest/原子批量、更新校验与安全绑定） |

---

### 4. 构建脚本、CI/CD 与工程文档

| 文件 | 职责 |
|---|---|
| `scripts/check-bundle.mjs` | 前端首屏包体积硬预算门禁（`main` JS ≤ 143,360 B / CSS ≤ 24,576 B；`floating-ball` JS ≤ 112,640 B / CSS ≤ 10,240 B） |
| `scripts/release.mjs` | 同步更新 4 处版本号（`package.json`、`src-tauri/Cargo.toml`、`src-tauri/Cargo.lock`、`src-tauri/tauri.conf.json`） |
| `scripts/ci.py` | 无 `gh` 环境下的 GitHub Actions 远端轮询与日志拉取脚本 |
| `scripts/performance/*.js` | 浏览器渲染与悬浮球对比基准脚本 |
| `.github/workflows/ci.yml` | `main` 推送/PR 自动校验（`frontend-check`：`vue-tsc` + `vitest` + `agent.test` + `build` + `check-bundle`；`rust-check`：`cargo check` + `cargo test`） |
| `.github/workflows/release.yml` | 打 `v*` Tag 或手动触发：并行构建 Windows / Linux / macOS arm64 / macOS x64 + 便携版 `.exe` + 自动汇总上传 `SHA256SUMS.txt` |
| `.github/workflows/android.yml` | Android arm64 签名 APK + AAB 构建并自动挂载到 Release |
| `.github/workflows/build.yml` | 非 `main` 分支测试构建工作流 |
| `README.md` / `AGENT_INSTALL.md` / `HANDOFF.md` / `docs/` | 使用手册、Agent 一键安装指引、历史交接记录与性能/接入专题文档 |

---

## 三、SQLite 数据模型与核心契约

数据库默认位于系统应用数据目录下的 `tasks.db`（WAL 模式 + `busy_timeout` + 复合索引）：

1. **`tasks`**：`id`, `title`, `description`, `quadrant (1..4)`, `priority`, `importance_score`, `urgency_score`, `done`, `created_at`, `completed_at`, `due_at`, `recurrence`, `uid`, `updated_at`, `updated_by`, `deleted_at`
2. **`settings`**：键值配置表（`device_id`、主题、AI 配置与各 provider 独立 profile、WebDAV 配置、提醒与自动检查更新开关等）
3. **`feedback`**：用户修改 AI 分类的纠偏样本（用于计算命中率、重要性/紧急性偏差）
4. **`sync_peers`**：Tailscale / 局域网对等节点列表与同步元数据
5. **`task_events`**：行为轨迹事件表（`id`, `task_id`, `kind` ∈ `{due_postponed, quadrant_moved, reopened}`, `old_value`, `new_value`, `created_at`），启动迁移时自动清理 180 天前记录

**`#标签` 零 Schema 契约**：
- 提取规则：匹配文本开头或空白/中英文标点后的 `#([\p{L}\p{N}_\-/]{1,32})`，统一小写去重；自动排除 `#q1`–`#q4`、纯数字（如 `#123`）以及 URL 锚点（如 `https://a.com#sec`）。
- 写入规则：传入结构化 `tags: string[]` 时，仅把尚不存在于 `title + description` 的标签以 `#tag` 形式追加到 `title` 末尾。

---

## 四、完整接口矩阵

### 1. Tauri IPC 命令（61 个，注册于 `src-tauri/src/lib.rs`）
- **任务读写**：`get_tasks`、`get_tasks_delta`、`create_task`、`toggle_task_done`、`delete_task`、`delete_tasks_batch`、`update_task`、`reorder_tasks`、`clear_done_tasks`、`restore_tasks`、`get_stats`
- **设置与备份**：`get_settings`、`set_theme`、`set_daily_triage_prompt`、`set_desktop_notifications`、`export_data`、`export_to_file`、`import_data`、`get_auto_backup_info`、`open_backup_dir`
- **AI 与学习**：`set_api_key`、`save_ai_config`、`set_sync_ai_key`、`classify_task`、`record_feedback`、`get_learning_stats`、`clear_feedback`
- **同步（WebDAV & Peer）**：`save_webdav`、`get_webdav_config`、`sync_to_webdav`、`restore_from_webdav`、`tailscale_status`、`peer_sync_status`、`reveal_sync_secret`、`save_peer_sync`、`set_peer_sync_listening`、`sync_with_peer`、`sync_all_peers`
- **悬浮球与平台**：`minimize_to_ball`、`restore_from_ball`、`get_ball_summary`、`open_quick_capture_from_ball`、`platform`
- **Agent 桥接、弹窗与宿主绑定**：`get_agent_bridge_status`、`set_agent_bridge_enabled`、`open_agent_popup`、`close_agent_popup`、`expand_from_agent_popup`、`get_agent_popup_state`、`submit_agent_popup_result`、`set_agent_popup_always_on_top`、`get_agent_bindings`、`bind_agent_target`、`unbind_agent_target`
- **更新**：`get_pending_update`、`get_update_status`、`check_update_now`、`set_auto_check_update`、`dismiss_update`、`open_release_url`

### 2. Agent HTTP Bridge（25 组 `/v1/*` 路由，Rust & Node 100% 对等）
- **状态与摘要**：`GET /v1/health`、`GET /v1/context`、`GET /v1/stats`、`GET /v1/triage`、`GET /v1/analytics`、`GET /v1/learning`、`GET /v1/digest`、`GET /v1/update/check`
- **任务与批量操作**：`GET /v1/tasks`、`POST /v1/tasks`、`PATCH /v1/tasks/:id`、`DELETE /v1/tasks/:id`、`POST /v1/tasks/:id/toggle`、`GET /v1/tasks/:id/events`、`POST /v1/tasks/reorder`、`POST /v1/tasks/restore`、`POST /v1/tasks/batch`、`POST /v1/tasks/classify`
- **AI 配置与分类**：`GET /v1/ai/config`、`PUT|POST /v1/ai/config`、`POST /v1/ai/classify`
- **迷你交互弹窗与事件**：`GET /v1/popup/state`、`POST /v1/popup`、`GET /v1/popup/session/:id`、`POST /v1/popup/submit`、`POST /v1/popup/close`、`GET /v1/events`

### 3. MCP 接口清单（`agent/mcp-server.mjs`）
- **Tools（23 个）**：`eisenhower_get_context`、`eisenhower_get_triage`、`eisenhower_list_tasks`、`eisenhower_create_tasks`、`eisenhower_update_task`、`eisenhower_delete_task`、`eisenhower_reorder_tasks`、`eisenhower_get_stats`、`eisenhower_get_analytics`、`eisenhower_get_digest`、`eisenhower_get_task_history`、`eisenhower_batch_mutate`、`eisenhower_get_learning_stats`、`eisenhower_restore_tasks`、`eisenhower_open_popup`、`eisenhower_propose_changes`、`eisenhower_poll_events`、`eisenhower_close_popup`、`eisenhower_check_update`、`eisenhower_binding_status`、`eisenhower_get_ai_config`、`eisenhower_configure_ai_model`、`eisenhower_classify_task`
- **Resources（8 个）**：`eisenhower://context`、`eisenhower://tasks`、`eisenhower://stats`、`eisenhower://analytics`、`eisenhower://triage`、`eisenhower://learning`、`eisenhower://digest/daily`、`eisenhower://digest/weekly`
- **Prompts（5 个）**：`daily-triage`、`capture-from-chat`、`analytics-review`、`stale-cleanup`、`weekly-digest`

### 4. CLI 子命令（26 个，`node agent/cli.mjs <cmd>`）
- **数据与分析**：`context`、`triage`、`digest`、`list`、`add`、`update`、`toggle`、`delete`、`restore`、`batch`、`history`、`stats`、`analytics`、`learning`
- **协同与模型**：`popup`、`events`、`ai-config`、`classify`
- **运维与分发**：`mcp`、`serve`、`bind`、`unbind`、`binding-status`、`platform`、`fetch-app`、`upgrade`、`check-update`

---

## 五、后续复现、二次开发与直接打包指南

### 1. 从干净归档复现与验证
```bash
# 1. 安装前端依赖（严格按 package-lock.json 复现）
npm ci

# 2. 运行全量前端单测（16 files / 96 tests）+ Agent 集成测试（23 tests）
npm test
npm run test:agent

# 3. 类型检查 + 生产构建 + 首屏包体积预算校验
npm run perf:bundle

# 4. 如本机装有 Rust 1.90+ 工具链，可运行 Rust 检查与测试
cd src-tauri && cargo check && cargo test
```

### 2. 直接打包与发布新版本
- **本地桌面打包**（需本机具备 Rust 1.90+ 及对应系统 WebView 依赖）：
  ```bash
  npm ci
  npx tauri build
  ```
- **推荐：GitHub Actions 全平台自动打包发布**（Windows / Linux / macOS arm64 & x64 / Android + `SHA256SUMS.txt`）：
  ```bash
  # 1. 同步更新 4 处版本号
  npm run release -- 3.11.0
  # 2. 更新 .github/workflows/release.yml 中的 RELEASE_BODY
  # 3. 提交并打 Annotated Tag 推送即可自动触发全平台构建与 Release
  git add -A && git commit -m "chore: release v3.11.0"
  git tag -a v3.11.0 -m "Release v3.11.0"
  git push origin main v3.11.0
  ```
- **单平台补跑**：支持通过 GitHub Actions `Release` 工作流的 `workflow_dispatch` 手动指定 `tag` 与 `target`（`all` / `linux` / `windows` / `macos-arm64` / `macos-x64`）。

### 3. 后续改进必须守住的红线
1. **首屏包体积红线**：`main` JS 当前为 `142,857 / 143,360 B`（仅剩 503 B 余量），新增前端交互组件务必采用 `defineAsyncComponent` 或动态 `import()` 懒加载，勿直接塞入 `App.vue` / `TaskCard.vue` 同步路径。
2. **Rust / Node 双端对等**：新增或变更 `/v1/*` 协议字段时，必须同步更新 `src-tauri/src/{models,db,agent}.rs` 与 `agent/{db,standalone-server,mcp-server,cli}.mjs`。
3. **零明文密钥与无破坏迁移**：所有 API Key 与同步密钥禁止输出到回复/日志或提交入库；SQLite 新增表或列须通过幂等 `CREATE TABLE IF NOT EXISTS` / `ALTER TABLE` 保证从 3.x 任意版本无损升级。
