# 开发交接（HANDOFF）

> **维护规则（每次改动都必须做，别只写日志）**
>
> 1. 每完成**一轮**开发或修改，在文末「变更日志」**追加**一条：轮次、提交号、做了什么、验证到什么程度、遗留了什么。
> 2. 同时**更新**上面的「当前状态」「待办与已知问题」「易踩的坑」——状态区必须反映最新事实，不能只追加日志。
> 3. 只在**远程 CI 才能暴露**的坑（构建环境、签名、平台差异）尤其要写进「易踩的坑」，不要只留在提交信息里。
> 4. 本文件是给"下一个接手的人（或下一个 agent 会话）"看的：写事实、写命令、写链接，别写感想。

---

## 0. 当前状态

**[桌面版 v3.15.0](https://github.com/BevalZ/Eisenhower-matrix/releases/tag/v3.15.0)**　集成坚果云条件写入修复 `a06b588`、Mac Tailscale 状态修复 `61da474`、WebDAV 自动同步和设置页改进。升级时保留原地址，在「设置 → WebDAV」点「与 WebDAV 同步」或「重试同步」，不要覆盖本机未上传的修改。发布前验证见第 26、27 轮。

**WebDAV 自动同步**　默认关闭，间隔默认 60 分钟。启动和本机变更各有独立开关。应用退出后停止，外部每小时同步与 Tailscale 定时器未改动。见第 7 节的 10 步提交和 CI 记录。第 25 轮新增双端落盘冒烟，使用独立临时库和本机回环服务。

**[桌面版 v3.14.0](https://github.com/BevalZ/Eisenhower-matrix/releases/tag/v3.14.0) 新增 CLI 阅读视图，独立小窗与桌面 Agent 共用样式和审核规则。** 远端附注标签、CI 和 Release 均指向 [`067bceb`](https://github.com/BevalZ/Eisenhower-matrix/commit/067bceb3272529f0c4dde42beb87f9687c76ddab)。在终端查看简报可用 `node agent/cli.mjs triage --brief --pretty`。脚本继续使用默认 JSON。

本版验证见第 22 轮。操作示例见[终端阅读视图](docs/agent-integration.md#终端阅读视图)和[独立小窗截图](docs/agent-integration.md#独立小窗)。[恢复提案](docs/agent-integration.md#从回收站恢复任务)与旧版兼容性见第 21 轮，审核和历史拆分见第 19 轮及[性能对照](docs/performance.md#审核与历史拆分复测)。

| 核对项 | 结果 |
|---|---|
| [CI 52895446951](https://github.com/BevalZ/Eisenhower-matrix/actions/runs/52895446951) | 前端 121 项、Agent 93 项、凭据扫描器 9 项、Rust 126 项，共 349 项通过。1 项手动性能基准按设计跳过。凭据扫描、类型检查、生产构建、首屏预算和 `cargo check` 均通过。 |
| [Release 52895786218](https://github.com/BevalZ/Eisenhower-matrix/actions/runs/52895786218) | 2026-12-31 03:55:41 UTC 完成。构建计划、4 个平台构建和校验任务首次运行均成功。 |
| [SHA256SUMS.txt](https://github.com/BevalZ/Eisenhower-matrix/releases/download/v3.14.0/SHA256SUMS.txt) | Windows x64 安装版和便携版、macOS arm64 和 x64 的 DMG、Linux amd64 的 AppImage 和 deb 共 6 个包均通过 SHA-256 校验。含清单在内的 7 个文件，大小和摘要均与 GitHub 记录一致。 |

**所有编译仅在 GitHub Actions 上运行。** Linux 两种包已在隔离的虚拟显示器下通过原生小窗审核和旧库升级测试。未在系统中安装应用。Windows 和 macOS 仅做静态检查。Android 本轮未构建，双设备同步仍待实测。

**接手入口** · 先读 [Agent 开发手册与下一步建议](AGENT_HANDOFF.md)，查接口示例看 [Agent 接入指南](docs/agent-integration.md)，查测量方法看 [性能报告](docs/performance.md)。[PROJECT_ARCHIVE.md](PROJECT_ARCHIVE.md) 保留 v3.10.0 历史快照，接口和构建流程以当前代码为准。

---

## 1. 项目速览

| 层 | 技术 | 位置 |
|---|---|---|
| 前端 | Vue 3 + TypeScript + Vite（无 UI 框架，手写 CSS） | `src/` |
| 后端 | Rust + Tauri 2.12 + rusqlite(SQLite) | `src-tauri/src/` |
| 平台 | Windows / macOS / Linux / **Android**（同一套代码） | — |
| 同步 | WebDAV（跨平台）+ Tailscale 直连（**仅桌面**） | `webdav.rs` / `sync.rs` |
| AI | TypeSafe AI（JevAI）或任意 OpenAI 兼容接口 | `jevai.rs` / `openai.rs` |
| Agent | MCP、CLI、本地 HTTP Bridge、审核小窗 | `agent/`、`src-tauri/src/agent.rs`、`src/components/AgentPopup.vue` |

主看板通过 `invoke(...)` 调 Rust 命令，`useTasks` 管理任务状态。小窗通过 `src/agentBridge.ts` 使用 Tauri IPC 或本机 HTTP Bridge。桌面 Bridge 由 Rust 提供，独立模式由 Node 提供，默认共用同一份 `tasks.db`。

---

## 2. 开发环境

正式安装包由 GitHub Actions 构建。本轮 Linux 工作区可用 Node 22.23.5、npm 10.9.9、Cargo 1.101.0 和 `gh`。换机器先查 `node --version`、`cargo --version` 和 `gh --version`。CI 使用 Node 22 和 Rust stable。`package-lock.json` 与 `src-tauri/Cargo.lock` 均已入库。

早期 Windows 环境遇到过 Rust 1.88 低于依赖要求、缺少 MSVC `link.exe`、Node 未加入 PATH 和缺少 Android SDK 等问题。按实际报错处理，勿把早期机器的代理、绝对路径或跳过版本检查的参数当作通用配置。

---

## 3. CI/CD 全景

所有工作流都在 `.github/workflows/`：

| 工作流 | 触发 | 产物 | 备注 |
|---|---|---|---|
| [CI](.github/workflows/ci.yml) | push 或 PR 到 `main` | 检查结果 | 凭据扫描、`npm ci`、类型检查、前端和 Agent 测试、生产构建与体积预算、Rust 检查和测试 |
| [Desktop Build](.github/workflows/build.yml) | push 到 `feat/**`、`ci/**` 或手动。只改 Markdown 或 LICENSE 时跳过自动触发 | Windows、Linux 和两种 macOS 架构的测试包，保留 14 天 | 构建前先跑测试 |
| [Release](.github/workflows/release.yml) | 推送 `v*` 标签，或手动指定 `tag` 与 `target` | 桌面安装包及 `SHA256SUMS.txt` → GitHub Release | `target` 可选 `all`、`linux`、`windows`、`macos-arm64`、`macos-x64` |
| [Android](.github/workflows/android.yml) | 仅手动 `workflow_dispatch` | `android-<sha>` 下的 arm64 APK，正式签名时另含 AAB | 仅以标签为运行引用时尝试附加到对应 Release |

`android.yml` 要点：

- runner 用**镜像自带的 Android SDK**（`/usr/local/lib/android/sdk`），`sdkmanager` 由脚本自己调用；**不要**再用 `android-actions/setup-android@v3`——它在本仓库跑许可协议交互时 `exit 1`（见第 8 节第 3 轮）。
- NDK 版本**自适应探测**（优先 27.0.12077973，再退到列表里最新可用版本），并写入 `NDK_HOME` / `ANDROID_NDK_HOME`。
- `gen/android` **不入库**（`.gitignore` 已忽略 `src-tauri/gen`），由 `npx tauri android init --ci --skip-targets-install` 在 CI 里生成。
- 只构建 **arm64（aarch64）**。要加 armv7/模拟器 x86_64：改 `android.yml` 里 `ABI_TARGET`、rust targets 列表，以及 `--target` 参数。
- 输入名 `release` 容易误读。当前 `release=true` 会强制调试 APK。默认 `false` 且已配置签名材料时才打正式 APK 和 AAB。签名历史见第 6 轮，轮换说明见 [README](README.md)。使用 `ci/signing-selftest` 分支自检时也需手动运行，产物仅供测试。

---

## 4. 远程观察构建

**先区分 CI、标签和发布资产。** 推送 `main` 跑 CI，本地标签还需要单独推送才能触发 Release。以下命令可只读复核本次发布。换版本时先查该标签对应的运行编号，手动补跑还要核对所用的 `tag` 输入。

```bash
git rev-parse 'v3.14.0^{commit}'
git ls-remote origin 'refs/tags/v3.14.0*'
git show v3.14.0:src-tauri/src/binding.rs | grep -Fc 'include_str!("../../agent/'
gh run view 52895446951 --log
gh run list --workflow release.yml --branch v3.14.0
gh run view 52895786218 --json attempt,status,conclusion,headSha,jobs
gh release view v3.14.0 --json tagName,isDraft,isPrerelease,assets,url
```

**发布页和校验清单都可能提前出现。** v3.14.0 发布页于 03:47:55 UTC 公开，最后一个 DMG 于 03:54:37 上传，校验清单于 03:55:39 上传。交接前逐项确认 4 个构建任务、6 个桌面包和清单里的 6 个文件名，再逐包核对摘要。

v3.13.1 [首次构建](https://github.com/BevalZ/Eisenhower-matrix/actions/runs/52886486855/attempts/1)时，GitHub 未能分配 macOS ARM 运行器，该任务被取消。`checksums` 仍成功上传了只有 5 项的清单。[单独重跑 macOS ARM 构建](https://github.com/BevalZ/Eisenhower-matrix/actions/runs/52886486855/job/163740077990)后，清单才包含六个包。补跑步骤见 [Agent 开发手册](AGENT_HANDOFF.md#5-验证和发布)。

没有 `gh` CLI，就用这个（只用标准库 + git 已保存凭据 + 代理）：

```bash
python scripts/ci.py runs main android.yml        # 最近几次运行
python scripts/ci.py watch main android.yml       # 轮询到结束，失败时直接打印失败步骤日志
python scripts/ci.py steps <run_id>               # 每步结论
python scripts/ci.py artifacts <run_id>           # 产物名字/大小
python scripts/ci.py fetch <artifact_id> out.zip  # 下载产物（APK 等）
python scripts/ci.py log <job_id> "错误|error"     # 过滤日志
```

环境变量：`HTTPS_PROXY`（默认 `http://127.0.0.1:7890`）、`GITHUB_TOKEN`（默认取 GCM 凭据）、`GITHUB_REPO`（默认从 origin 推断）。

---

## 5. 代码地图与易踩的坑

### 前端 `src/`

| 文件 | 职责 |
|---|---|
| `App.vue` | 窗口判定（主窗口 vs 悬浮球）、看板/统计切换、全局快捷键、启动加载与主题 |
| `components/QuadrantBoard.vue` | 四象限看板（网格、表头、快捷计数）、落点/键盘移动的编排、拖拽 ghost；每象限渲染一个 `QuadrantColumn` |
| `components/QuadrantColumn.vue` | 单个象限的列表：全量渲染或在 200 行以上开窗口渲染；注册给看板的拖拽几何与 `ensureVisible` |
| `components/TaskCard.vue` | 卡片渲染、键盘操作、截止时间徽标；**`touch-action: none` 是触屏滚动手势实现的前提**；`enter` 关闭入场动画 |
| `components/TaskWizard.vue` | AI 对话式新建（五问 + 本地兜底估算） |
| `components/TaskEditDialog.vue` / `StatsPanel.vue` / `SettingsDialog.vue` / `FloatingBall.vue` / `AgentPopup.vue` / `ToastHost.vue` | 编辑 / 统计 / 设置（常规·数据·WebDAV·多端·Agent）/ 桌面悬浮球 / Agent 迷你交互小窗 / 提示条 |
| `agentBridge.ts` | Agent 迷你窗双传输层（Tauri IPC / HTTP Bridge）、筛选、提案规范化、Markdown 上下文格式化与 MCP 配置生成 |
| `composables/useTasks.ts` | **全局状态唯一入口**：所有 `invoke` 封装、增量游标、乐观更新与回滚、象限分组的 computed |
| `composables/useBoardDrag.ts` | 指针拖拽 + 触屏手势（滑动滚动 / 长按后拖动）、ghost 动画；窗口列由 `geometry` 回调给落点 |
| `composables/usePlatform.ts` | 平台判定（`platform` 命令），手机端隐藏桌面专属 UI |
| `composables/useDueReminders.ts` | 分钟时钟 + 截止提醒（去重记录在 localStorage，只对有截止时间的任务算签名） |
| `ordering.ts` / `due.ts` / `wizard.ts` / `types.ts` | 纯逻辑：排序与落点、`touchIntent`、截止时间解析、向导选项、类型与象限元数据 |
| `refreshQueue.ts` / `taskSnapshot.ts` / `taskDelta.ts` | 刷新合并与读写互斥 / 全量快照的对象复用 / 增量结果合并（`full` 时回落到快照） |
| `virtualRows.ts` | 虚拟列表的纯几何：偏移前缀和、可视窗口、落点二分、行高估算与默认值 |

坑：
- **恢复提案**　桌面小窗、独立服务和 MCP 共用 [提案动作表](agent/proposal-actions.json)。只有省略 `action` 时才默认新增。未知动作和带 `task_id` 的新增必须拒绝。恢复提案传原任务的整数 `task_id`，预演展示原任务的标题和层级编号。提案附带的标题只供识别。
- **小窗入口**　[独立服务](agent/standalone-server.mjs)优先加载 `dist/index.html`。要复测[内置页面](agent/standalone-popup.html)，把测试实例的 `distDir` 指向空目录。独立服务启动时会把样式和审核模块嵌入页面，修改后需重启服务。
- **审核展示**　桌面和独立小窗共用 [popup-review.mjs](agent/popup-review.mjs) 和 [preview-labels.mjs](agent/preview-labels.mjs)。这两个模块需保持无外部导入。改选后清除旧预演。删除来源用预演前的编号，恢复用预演后的编号。来源可能在前一页，查找时要保留已读页。
- `useTasks().tasksByQuadrant(q)` 返回的是**内部数组**（只读，别原地改）；象限分组只在数据变化时算一次，别再在模板里反复 filter。
- **增量游标**：`get_tasks_delta` 的水位是「表内最大 `updated_at`」，前端只在启动、每 20 次增量、以及批量命令（导入/恢复/同步/清除已完成）后取全量；新写入路径走 `Db::next_stamp` 取严格递增的戳——**不要再把写入时间戳改回 `max(updated_at+1, now)` 或裸墙钟**，同一毫秒内的连续写入会因此被增量查询漏掉。批量重写整表或带入对端时间戳的路径（`import_backup`、`merge_remote`）必须 `bump_generation()` + `reseed_stamp()`。
- **虚拟列表**：阈值在 `virtualRows.ts` 的 `WINDOW_FROM`（每象限 200 行）。`LIST_PADDING`/`CARD_GAP` 与 `.q-body` 的 padding、`.task-card` 的 margin-bottom 是硬耦合，改 CSS 必须同步改常量；`.q-list` 不能设 `position: relative`，否则卡片 `offsetTop` 的基准变了，全量模式的 DOM 落点会整体偏一个 padding。行高靠已挂载卡片实测 + 未挂载行估算，窗口尺寸变化时清空实测缓存。
- 触屏：卡片是 `touch-action: none`，所以列表滚动由 `useBoardDrag` 手工实现；判断逻辑在 `ordering.ts::touchIntent`（有单测），改阈值先改那里。
- 乐观更新要成对写：先改本地、失败回滚（`useTasks` 里已有模式，新增写操作请照抄）。
- `useTasks` 不再隐式注册事件；主窗口与统计页用 `useAppEvent` 管理生命周期。任务写入经过队列保持顺序，拖拽/写入用刷新 hold 防止旧快照覆盖。
- 看板 `.grid` 的 `min-height: 0` 和 `minmax(0, 1fr)` 必须保留，否则长列表会把网格撑到数万像素高，象限内滚动失效。拖拽节点缓存只缓存节点，DOM 更新后失效。
- 键盘移动后要聚焦的卡片可能不在窗口里（窗口模式），走 `columns[q].ensureVisible(id)` 滚动后再聚焦，别直接 `querySelector(...).focus()`。

### 后端 `src-tauri/src/`

| 文件 | 职责 |
|---|---|
| `lib.rs` | 所有 `#[tauri::command]`、`setup`（解析数据目录并打开数据库、迁移凭据、恢复监听）、`platform` 命令 |
| `db.rs` | SQLite 访问、迁移（`ensure_sync_columns` → `prune_tombstones`）、统计、按 uid 合并同步数据、导入导出校验 |
| `planning.rs` / [`agent/planning.mjs`](agent/planning.mjs) | 关系、等待项、循环校验与预演差异。两端共用 [`task-edges.sql`](agent/task-edges.sql) 和 [关联任务测试数据](agent/fixtures/linked-tasks.json) |
| `binding.rs` | 把 Node 运行时和 Skill 嵌入桌面应用。新增运行时模块或 SQL 文件时同时更新嵌入清单 |
| `sync.rs` | Tailscale 状态读取、TCP 同步服务（`POST /v1/sync`，Bearer 密钥）、HTTP 请求解析 |
| [webdav/schedule.rs](src-tauri/src/webdav/schedule.rs) | 运行期调度与退避。应用启动只注册一次，手动和自动共用 `webdav::run` 与 `AppState.webdav_lock` |
| `agent.rs`、[agent/](src-tauri/src/agent/) | 本地回环 Agent Bridge、审核小窗与事件队列。子模块分管读取、历史、增量、交接、审核结果和权限，独立服务中的对应模块见 [Agent 交接](AGENT_HANDOFF.md) |
| [webdav.rs](src-tauri/src/webdav.rs) | WebDAV 下载、条件写入、冲突重试及进度缓存。见 [HTTP 回归测试](src-tauri/src/webdav/tests.rs) |
| `jevai.rs` / `openai.rs` | 两家 AI 的分类调用与解析（共用 `classification()` 做偏置校准） |
| `secrets.rs` | 凭据存储：桌面走系统凭据库，**Android/iOS 走应用数据库并标记为明文** |
| `http.rs` | 共享 `reqwest::Client`（连接池/TLS 复用），WebDAV 用不跟随跳转的那个 |
| `models.rs` | 数据结构与校验阈值（象限 2.5、同步 schema 版本） |

坑：
- **数据目录**：桌面沿用 `dirs` 的历史路径（老数据不能丢），手机用 `app_data_dir`；改这里等于迁移用户数据，先想清楚。
- **迁移顺序**：`ensure_sync_columns` 里先补 uid/时间列 → 修重复 uid → 再建唯一索引；索引建失败会让 `Db::open` panic。
- **同步合并**　`merge_workspace` 对普通任务按每 2000 条一个事务处理。带关系、任务组或备注的载荷在同一事务内合并。`remote_schema < 1` 时保留本地 `due_at`。
- **Mac Tailscale**　[官方客户端](https://tailscale.com/docs/reference/tailscale-cli?tab=macos)兼作图形应用和命令行工具。仅给查询状态的子进程设置 `TAILSCALE_BE_CLI=1`。成功退出仍需解析出带 `BackendState` 的完整 JSON，空输出或无效数据才换路径。已停止或未登录是有效状态。测试用虚构设备，不依赖真实 tailnet。
- **WebDAV 并发**　首次创建用 `If-None-Match: *`，替换已有文件时用本轮下载的强 ETag 或下述坚果云版本号。只有手动同步首次下载时完全缺少 ETag 才用 `If-Match: *`，这只能验证文件存在，需避免并发写入。412 后重新下载、合并并重试一次。版本不可用或再次冲突时停止上传。
- **坚果云 ETag**　仅对 `https://dav.jianguoyun.com/dav/` 下的文件接受单个无引号版本号（ASCII 字母、数字、下划线和连字符）。按原值发送 `If-Match`，补引号可能导致 412。该值不进游标，下次仍读完整文件。弱标签、通配符、重复字段和空值都不能授权替换。见[回环测试](src-tauri/src/webdav/tests.rs)和[坚果云条件请求实测记录](https://github.com/yetone/magpie/issues/4927#issuecomment-6608356823)。
- **WebDAV 进度**　`webdav_cursor_v2` 只记录已上传或与远端逐项核对过的快照。任务、删除记录、备注、组和时间戳在同一 SQLite 读事务中获取。导入或合并旧时间戳的记录时，在写事务内更新 `webdav_revision`。上传后读到的新版本仅用于标记待上传和安排补传。只有匹配的强 ETag 游标能发起条件下载。
- **WebDAV 状态**　`webdav_last_success_at` 表示本机上次成功时间。`webdav_last_version` 记录当时核对过的版本，和当前任务、备注、组及 AI 配置的版本比较以识别待上传。`webdav_last_error` 只保存错误类别。切换地址或账号时清空本机状态并关闭自动同步。覆盖恢复始终单独手动确认。
- **WebDAV 重试**　启用后间隔可设 1 至 1440 分钟。启动触发延迟 3 秒。启用变更触发后，每 2 秒采样一次已提交版本，观察到变化后静默 5 秒再合并。暂时性网络错误和 HTTP 408、429、500、502 至 504 最多追加 3 次自动重试，分别等待 15、60、300 秒。等待时释放锁，每次重读远端。手动同步和改设置会中断等待。
- **双端验证隔离**　[落盘冒烟](src-tauri/src/webdav/tests.rs)在随机临时目录下新建 `a/tasks.db` 和 `b/tasks.db`，两端关闭 AI 密钥发送。重开数据库时保留已存目标，重复保存目标会清空 ETag 游标。服务端仅绑定 `127.0.0.1` 随机端口，测试结束回收临时目录。
- **任务关系**。API 使用本地数字 ID，`tasks.links` 和同步协议 v3 使用稳定 UID。旧协议更新普通字段时保留关系。关系或被引用任务变化可触发全量刷新，详见 [性能报告](docs/performance.md)。
- **子任务编号**　`display_id` 按字符串处理，`14.10` 和 `14.1` 是两个任务。备份查询可能走优先级索引，不能按返回行顺序重新编号。整库恢复时在同一事务中清空 `task_child_slots`、预留备份里的序号，再插入任务。合并时只给版本较新的记录预留空闲号，原有映射优先，缺号或冲突交给 [共享触发器](agent/workspace.sql) 续号。
- **Agent 查询**　看板内部的 `get_tasks_delta` 与 Agent 的 `get_changes` 各有自己的位置。后者由 [SQLite 触发器](agent/workspace.sql)记录本机变更，按稳定 UID 合并。分页期间遇到 `STALE_CURSOR` 丢弃旧页，增量遇到 `reset_required` 重建基线。即使没有写入，跨日也须重新计算到期项。指定任务组的概览自动使用简报。
- **预演和审核**　单批最多 100 条操作。每页最多 40 项影响，预演回滚。用同一选择沿 `next_cursor` 核对至末页，累计数应等于 `affected_count`，只用末页条件和原 `ref` 提交一次。多页预演和计算下次周期的单页预演沿用首屏时间，超过 15 分钟或看板版本改变后需重新预演。任务写入与最小回执一起提交。旧的逐项审批可能部分成功，按 `result.outcome` 和 `failed_indices` 核对。重启后可按原会话编号查 30 天内的摘要。
- **安装包**　新增 SQL、脚本、样式或 HTML 时同步更新 [binding.rs](src-tauri/src/binding.rs) 的 `BUNDLED_FILES`。检查 `bundled_agent_includes_runtime_scripts_and_queries`，并在只含内置文件的临时目录验证 CLI、MCP 和独立小窗。
- **内置版本号**　桌面端写入的 `.bundle-version` 形如 `3.14.0-agent-<64 位十六进制摘要>`。旧版后缀是数字。用不含 `package.json` 的目录验证 [更新器](agent/updater.mjs) 和 MCP 都返回应用版本。直接在源码目录测试会优先读到包版本，掩盖同版升级误报。
- **包间比对**　Tauri 将包类型写进主程序。Windows 便携版的 `UNK` 在 NSIS 安装版中为 `NSS`。Linux 的 `DEB` 和 `APP` 也有差别，AppImage 还带有库搜索路径。按包分别校验摘要，再对照架构、代码段和内置文件。Windows 内置文本用 CRLF 换行。
- **接入权限**　同库的新版桌面和独立服务共用设置，默认 `direct` 且不限组。限制读取时在同一事务中建立临时视图，结束后回滚。写操作持有写锁后再查权限。组外前置只标记 `blocked_outside_scope`，更新此字段时检查快照合并、筛选和可推进判断。权限变更后重新查询并重开审核。
- **远程 CI**　Node SQLite 能运行的排序子查询，在桌面 SQLite 上可能报 `no such column: midnight`。在子查询内显式引入参数表，见 [digest.sql](agent/digest.sql)。增加任务关系字段时更新 `taskSnapshot.ts` 的字段清单。Rust 测试给闭包传查询条件时先绑定局部变量，避免借用临时值引发 E0716。
- **连接信息**。普通弹窗结果已移除带令牌的链接。`serve` 的启动输出及 `agent-bridge.json` 含连接凭据，勿粘贴至交接文档或共享日志。
- **更新选包**。[桌面端](src-tauri/src/updater.rs) 和 [Agent 更新器](agent/updater.mjs) 按架构匹配 DMG，找不到对应架构时会回退到其他 DMG。复核发布时需检查选中的文件名和架构。严格校验模式下，缺少清单时 Agent 不会保存安装包。
- 新增平台相关代码请用 `#[cfg(target_os = "android")]` 之类的 cfg 分支，在 GitHub Actions 分别验证对应平台。

---

## 6. 怎么验证

本地只做无需编译的检查。只改文档时核对链接、示例和凭据扫描，可从仓库根目录运行以下命令。

```bash
npm run check:secrets
git diff --check
```

涉及 Agent 时可另跑 `npm run test:agent`。**`npm run test:secrets` 仅在远程运行**，其中的 [WebView 用例](scripts/check-secrets.test.mjs) 会调用 Vite 构建临时页面。前端测试、类型检查、生产构建、首屏预算、`cargo check` 和 `cargo test` 也交给 [GitHub CI](.github/workflows/ci.yml)。用 `gh run list --workflow ci.yml --commit "$(git rev-parse HEAD)"` 查对应提交的运行记录。

Agent 示例使用隔离数据库，见 [Agent 开发手册](AGENT_HANDOFF.md)。已安装 Playwright 和 Chromium 时，运行 `node --test scripts/check-agent-popup.mjs` 复测内置小窗。桌面 CI 未运行这组浏览器测试。

`node scripts/benchmark-agent.mjs` 在内存库复测万条任务，断言结果、内部流量和回滚。时间只用于同机对照。浏览器和 IPC 夹具见 [性能报告](docs/performance.md)。Android 需要另行手动触发工作流，桌面 CI 不覆盖 Android 构建或真机交互。

---

## 7. 待办与已知问题

**WebDAV 自动同步清单已完成 10 步。** 已补充两个独立 SQLite 库的回环冒烟。下一步待用独立测试文件核对真实服务的强 ETag 和过期条件写入，再做双设备验证。Android 真机、签名与全仓精简继续暂停。

| 步骤 | 改动 | 提交 | CI |
|---|---|---|---|
| 1 | 上次成功时间，随交接 a45352f 推送 | [`15fb49f`](https://github.com/BevalZ/Eisenhower-matrix/commit/15fb49faed702d20667eb471f29359e1afda6447) | [52932892124](https://github.com/BevalZ/Eisenhower-matrix/actions/runs/52932892124) |
| 2 | 结构化状态及上传期间的新修改 | [`4baab1e`](https://github.com/BevalZ/Eisenhower-matrix/commit/4baab1e485e15ea6e2fa1c3222b2c8954f15d780) | [52933543231](https://github.com/BevalZ/Eisenhower-matrix/actions/runs/52933543231) |
| 3 | 设置页显示状态和合并重试入口 | [`2d51f3a`](https://github.com/BevalZ/Eisenhower-matrix/commit/2d51f3a87ac25f3d12915c744f2f8b375a9d3a88) | [52933794887](https://github.com/BevalZ/Eisenhower-matrix/actions/runs/52933794887) |
| 4 | 保存在本机的开关、间隔与触发偏好 | [`89204ce`](https://github.com/BevalZ/Eisenhower-matrix/commit/89204ceffa0605beb6762196a35ddb29771a79d6) | [52934011238](https://github.com/BevalZ/Eisenhower-matrix/actions/runs/52934011238) |
| 5 | 自动写入已有文件需要强 ETag | [`cbd7b69`](https://github.com/BevalZ/Eisenhower-matrix/commit/cbd7b69eb238e6e9a7f606ae1af2a4054a181e3f) | [52934465045](https://github.com/BevalZ/Eisenhower-matrix/actions/runs/52934465045) |
| 6 | 统一合并入口与窗口刷新 | [`6988898`](https://github.com/BevalZ/Eisenhower-matrix/commit/6988898b3a1d72d210c80fce2c93645e71b941bf) | [52934745796](https://github.com/BevalZ/Eisenhower-matrix/actions/runs/52934745796) |
| 7 | 可取消的间隔计时 | [`a538427`](https://github.com/BevalZ/Eisenhower-matrix/commit/a538427a518e270dbe71f05e39a4ce7ea03448f2) | [52935016008](https://github.com/BevalZ/Eisenhower-matrix/actions/runs/52935016008) |
| 8 | 启动触发 | [`689067c`](https://github.com/BevalZ/Eisenhower-matrix/commit/689067c22721578036ae51be892fb6bcc60fc531) | [52935287889](https://github.com/BevalZ/Eisenhower-matrix/actions/runs/52935287889) |
| 9 | 已提交变更防抖及补传 | [`51cd90b`](https://github.com/BevalZ/Eisenhower-matrix/commit/51cd90b626c5fe42cd9177875416217b2033467f) | [52935600918](https://github.com/BevalZ/Eisenhower-matrix/actions/runs/52935600918) |
| 10 | 暂时性错误的有限退避重试 | [`6fa9809`](https://github.com/BevalZ/Eisenhower-matrix/commit/6fa980973d3d2ed2d5bfc032dd31ce939851c429) | [52935847719](https://github.com/BevalZ/Eisenhower-matrix/actions/runs/52935847719) |

| 领域 | 当前边界及后续验证 |
|---|---|
| Agent 接续 | Linux 两种包升级后已验证旧回执、同组交接和恢复子任务后的增量。继续核实跨日、权限变化和整库恢复。权限、审核摘要、交接和变更位置不随设备同步。整库恢复后旧游标和回执失效。 |
| 旧版恢复提案 | v3.13.0 桌面小窗可能将带标题的 `restore` 预演为「新增」。遇到时请取消。v3.13.1 的 MCP 和 CLI 在旧服务缺少 `restore_proposals` 时会返回 `UNSUPPORTED`。升级并重启桌面、独立服务和外部 Agent 后，重新查回收站并[提交恢复提案](docs/agent-integration.md#从回收站恢复任务)。不要自动改成直接写入。 |
| Agent 小窗 | Linux 原生小窗和 Chromium 内置页面已验证缺失前置和跨页改选。仍需核对跨页改号、改名副本的前置选择、跨周期确认和审核中途切换权限。直接关闭浏览器可能没有取消回执，先查原会话和任务。 |
| Agent 入口 | `--pretty` 供阅读，省略提交条件。自动化使用默认 JSON，按[预演与确认规则](docs/agent-integration.md#确认冲突与迟到的回复)核对末页 `preconditions`。独立页面支持勾选、查重和确认。要编辑单条提案的标题、象限或优先级，请用桌面小窗。 |
| 层级编号 | 两台设备离线时分别给同一父任务添加子项，恢复连接并双向同步。检查各自原有编号不变、同库内无重号、按编号能找到正确任务。旧备份无法还原未记录的历史序号。 |
| 实机回归 | 在目标平台安装桌面包，检查中文输入、跨页选取历史步骤、版本冲突后重新预演和多选移组。Android 本轮未构建，仍需检查冷启动、触屏拖拽、横屏、移动网络下的 AI 和 WebDAV。 |
| Mac 多端同步 | 从访达打开应用后在「设置 → 多端」刷新设备，验证官方客户端和命令行工具的连接、停止和重新登录。实机测试应避免分享包含真实设备信息的状态 JSON。 |
| 工作区同步 | 用独立文件和虚构任务实测坚果云返回的版本号，确认过期版本被拒绝，重新合并后两端都能读到各自新增的子项和备注。另查归档组恢复和删除撤销。已有文件缺少可用版本号时不会自动上传。无 ETag 时如需手动同步，应先确认其他写入方已停。 |
| 隐私与备份 | `sync_ai_key` 默认开启时，AI 密钥可随同步写入 WebDAV 明文文件。可在设置里关闭发送。Android 凭据仍存应用私有数据库，后续评估系统密钥库。正式签名备份应单独保管，历史说明见第 6 轮。 |
| 同步与历史 | 桌面对等同步已有按设备水位增量和全量回退，`sync_all_peers` 仍串行。全量传输要关注 16 MiB 限制与已完成墓碑增长。WebDAV 整库恢复可能重排本地 ID，恢复后重新查询再操作。 |
| 启动失败 | 桌面启动在创建 WebView 前预注册 `AppState`，首次打开数据库失败会在 `setup` 重试。两次均失败时仍需设计可恢复的错误提示，保留启动顺序以免重现窗口抢跑。 |
| Mac 选包 | v3.14.0 的两个 DMG 均已发布。用发布列表分别模拟缺少一种架构时，[Agent 更新器](agent/updater.mjs)会选择另一种架构。下载前核对 Apple Silicon 的 `*_aarch64.dmg` 或 Intel 的 `*_x64.dmg`。后续可在匹配的包缺失时提示等待。 |
| 发布维护 | 本次构建出现 `actions/checkout@v4` 和 `actions/setup-node@v4` 的 Node 20 弃用提示，运行器已使用 Node 24 执行动作。后续单独验证动作升级，项目自身 CI 的 Node 版本由 `setup-node` 配置。 |

---

## 8. 变更日志（新的一轮追加在最上面）

### 第 27 轮 · 2027-01-02 · Mac Tailscale 状态与桌面版 v3.15.0

- 旧版桌面程序在虚拟显示器中能列出模拟设备，给同一份状态 JSON 加一行提示后设备消失。[`61da474`](https://github.com/BevalZ/Eisenhower-matrix/commit/61da474774aacae919b6f4cc023f3b75887a1446) 修复 macOS 子进程模式、状态解析和无效输出时的路径回退。保留 5 秒超时和 100.64.0.0/10 地址限制。新增解析及子进程测试。
- [旧版三平台对照](https://github.com/BevalZ/Eisenhower-matrix/actions/runs/53276911122)使用 v3.14.0 原有业务代码，仅在独立验证分支更换测试和构建步骤。新版包含第 26 轮坚果云修复和默认关闭的自动同步。未连接真实网盘或 tailnet。

### 第 26 轮 · 2027-01-02 · 坚果云 WebDAV 条件写入

- [修复前测试 4edadd1](https://github.com/BevalZ/Eisenhower-matrix/actions/runs/53272780902) 中，`jianguoyun_matches_the_bare_version_and_remerges_after_a_race` 复现「版本号无法保护写入」，其余 136 项 Rust 测试通过，1 项忽略。[a06b588](https://github.com/BevalZ/Eisenhower-matrix/commit/a06b588e9065903924fe821d06882b1e16101ccf) 将版本号识别限定到坚果云官方 WebDAV 地址。手动、自动同步共用条件写入和一次冲突重试。
- [Desktop Build 测试](https://github.com/BevalZ/Eisenhower-matrix/actions/runs/53273328666/job/164978881628) 通过前端 123 项、Agent 93 项和 Rust 139 项，另有 1 项手动性能基准按设计忽略。回环测试断言收到 412 后重新下载、重新合并、用新版本号重试，两端先后的三项修改全部保留。下次自动同步使用新下载的版本号。另测官方地址识别、无效和重复版本号。
- [Mac 构建](https://github.com/BevalZ/Eisenhower-matrix/actions/runs/53273328666/job/164980860130) 的两份 ZIP 与 Actions 记录的 SHA-256 一致。两份 DMG 均通过完整性检查，已核对应用标识、Mach-O 架构、46 份内置文件和坚果云匹配规则。对照同版本正式包，确认该正式版不含修复。测试阶段未改远端 `main`、标签或 Release。未在 Mac 实机或真实坚果云账号上验证。
- 用 [Linux 测试包](https://github.com/BevalZ/Eisenhower-matrix/actions/runs/53273328666/job/164980860193)和 v3.14.0 正式包共用一份隔离的临时库。普通回环服务器返回无引号版本号时复现旧版报错，新版保留原配置和三条任务。改用强 ETag 后，点击「重试同步」遇到一次 412，重新合并后两端都有四条任务。连续两次 412 后停止上传，重启再试，两端七条任务一致。启动自动同步时拒绝弱 ETag，恢复有效版本后由本机修改触发同步，十条任务一致，SQLite 完整性检查通过。坚果云专用的无引号写入由上面的 Rust 测试覆盖。

### 第 25 轮 · 2026-12-31 · WebDAV 双端落盘冒烟

- [`3704ee0`](https://github.com/BevalZ/Eisenhower-matrix/commit/3704ee04cd5baadeb210c86d349f4ea7e8328f0a) 增加 `webdav::tests::two_disk_boards_resume_a_failed_automatic_upload_after_restart`，由 main CI 的 Rust 测试运行。按第 6 节查询本轮推送提交，核对该测试行的 `ok`。本地检查 Rust 格式、差异和依赖锁，软件包版本未变。
- 两端从同一父任务各建一个本地编号为 1.1 的子项，并各写一条备注。B 合并后上传遇到 503。重开 B 核对原游标、失败状态和合并数据，再按新 ETag 补传。两端再次打开后检查 3 个任务的 UID、2 条备注和各自的 1.1、1.2 编号。后两次同步只允许条件 GET。远端为回环模拟，未连接真实网盘或用户数据库。

### 第 24 轮 · 2026-12-31 · WebDAV 自动调度与状态

- `4baab1e` 至 `6fa9809` 完成第 2 至 10 步。入口见[设置页](src/components/SettingsDialog.vue)，后端见[同步](src-tauri/src/webdav.rs)和[调度](src-tauri/src/webdav/schedule.rs)。原有 Tailscale 监听开启后约 3 秒开始，随后每轮间隔 45 秒，独立运行。
- 本地定向验证了 5 种显示状态、重试绑定、6 个间隔边界和窗口事件绑定。10 步的 main CI 均通过前端和 Rust 检查，见第 7 节。测试覆盖 [WebDAV 回环服务](src-tauri/src/webdav/tests.rs)、调度单测和[状态文案测试](src/webdavStatus.test.ts)。未启动真实网盘同步或发版，未改版本和标签。

### 第 23 轮 · 2026-12-31 · WebDAV 本机上次成功时间

- `15fb49f` 在上传成功、无需上传、304 核对成功后记录时间，设置页复用 `get_settings` 显示。失败或覆盖恢复不推进时间，重新保存相同目标保留记录。尚未接入自动触发。
- 本地通过设置页模板解析、4 种显示状态冒烟、两份 Rust 文件格式检查和 `git diff --check`。[回环测试](src-tauri/src/webdav/tests.rs)新增成功和目标变更用例，补充连续 412 与 503 断言。按第 6 节用本轮推送的 main 提交查询 CI。未使用真实网盘或设备。

### 第 22 轮 · 2026-12-31 · v3.14.0 终端阅读视图与审核小窗

- [`cc92975`](https://github.com/BevalZ/Eisenhower-matrix/commit/cc9297552e3f020cdf93896492996763504172aa) 新增 `--pretty`，让桌面和独立小窗共用样式、缺失引用检查和预演分页规则。`e79b7c8` 补充截图、示例和[需求术语速查表](docs/requesting-changes.md)。`067bceb` 更新版本、锁文件和发布说明。[CI](https://github.com/BevalZ/Eisenhower-matrix/actions/runs/52895446951) 通过 349 项测试，另跳过 1 项手动基准。
- 从[公开发布页](https://github.com/BevalZ/Eisenhower-matrix/releases/tag/v3.14.0)下载六个包和校验清单，逐包核对摘要、版本、主程序架构及 46 份内置文件。用实际文件和网页列表回放更新流程。v3.13.1 能发现更新，v3.14.0 不重复提醒。模拟清单缺失、缺项、下载失败和摘要不符时，两版的严格模式均拒绝写入。
- 在隔离的 Xvfb 和临时库中分别运行 Linux deb 主程序和 AppImage。AppImage 使用 `--appimage-extract-and-run`。随包 CLI 支持 `--pretty` 的 7 个命令均通过验证。另用伪终端核对四种象限颜色，设置 `NO_COLOR=1` 或重定向时输出纯文本。默认 JSON 保留预演条件。
- 在两个 Linux 包的原生小窗和 320 像素宽的 Chromium [独立小窗](scripts/check-agent-popup.mjs)中验证改选。预演 41 条新增后，取消被引用的前置任务，两边均指出缺少的引用并禁用确认。重新全选、取消最后一条后，旧预演清除。重新预演并确认后，数据库和回执均为 40 条。另在 360 像素宽的独立小窗验证查重、仅改标题和任务已变化时拒绝预演。
- 用 v3.13.1 的 deb 主程序建立测试库，再分别用两个新版 Linux 包打开。恢复 `#1.10` 后，原编号、备注、标签和任务关系保留。旧回执、组内交接可读，两端沿旧游标查出的增量一致。在「仅提案」且限定任务组时验证了取消和确认。另用随包 MCP 恢复 `#42.1`，分三页核对 83 项影响，81 份副本均恢复来源。
- 未在系统中安装应用。Windows 和 macOS 仅做静态检查。Android 本轮未构建，真机交互和双设备同步见第 7 节。

### 第 21 轮 · 2026-12-31 · v3.13.1 恢复提案与桌面发布

- [`15c3832`](https://github.com/BevalZ/Eisenhower-matrix/commit/15c383263cbd7148db87e1d8d7d48de562f6e591) 统一 11 种提案动作，支持 `restore`，拒绝未知动作和带目标编号的新增。新版 CLI 连到旧版桌面时，恢复提案被拦截，原审核会话保留。`d5a36e9` 更新版本、锁文件和发布说明。
- 首次发布缺少 Apple Silicon 包，原因见第 4 节。补发的 DMG 于 03:06:59 UTC 上传完成，[校验任务](https://github.com/BevalZ/Eisenhower-matrix/actions/runs/52886486855/job/163744158204) 于 03:07:43 UTC 上传了六项清单。两个公开下载链接均已复核。标签未移动，原有五个包的文件 ID、大小、更新时间和摘要未变。
- 静态核对六个包的版本、主程序架构和 41 份内置文件。用实际发布数据、下载文件和网页列表回放两版 [Agent 更新器](agent/updater.mjs)。v3.13.0 能发现更新，v3.13.1 不重复提醒。两版均能选对六个包。模拟清单缺失、缺项、下载失败和摘要不符时，严格模式均拒绝写入。
- 在隔离的 Xvfb 和临时库中运行 Linux deb 主程序和 AppImage（`--appimage-extract-and-run`）。两者均通过 41 项跨页新增、取消及桌面和独立服务互读回执测试。旧页面把恢复误传成带 `task_id` 的新增时，预演和提交均被拒绝。
- 用随包 MCP 送审历史来源 `#42.1`。删除和恢复各显示 40、40、3 项影响，81 份副本逐项核对。无标题恢复提案取消后仍在回收站。带提示标题的提案确认后，原任务 ID、UID、层级编号、标题、状态和完成时间不变，任务总数不变。
- 用 v3.13.0 的 deb 主程序创建测试库，再分别用两个新版 Linux 包打开，内置文件从 40 份更新到 41 份。恢复 `#1.10` 后，备注、标签、任务组、上级、前置和关联均保留。旧回执和组内交接可读，旧游标查出的增量在两端一致。两个包的原生小窗和 320 像素宽的 Chromium 独立小窗均在「仅提案」且限定任务组的测试库通过取消和确认。
- 未在 Windows 和 macOS 上运行应用，系统安装升级、Android 和真实双设备同步仍待验证，见第 7 节。

### 第 20 轮 · 2026-12-31 · v3.13.0 桌面发布与校验

- `0df2c05` 更新版本、锁文件和发布说明。`03de0bb` 修复内置 Agent 误把文件摘要当作预发布后缀的问题。按桌面清单模拟安装后，MCP 和更新器均识别为 `3.13.0`。[CI 52880412478](https://github.com/BevalZ/Eisenhower-matrix/actions/runs/52880412478) 通过 344 项测试，另有 1 项手动基准跳过。[Release 52880671659](https://github.com/BevalZ/Eisenhower-matrix/actions/runs/52880671659) 的六个包均通过[摘要校验](https://github.com/BevalZ/Eisenhower-matrix/releases/download/v3.13.0/SHA256SUMS.txt)。
- 从六个包提取主程序，逐一核对架构和 [40 份内置文件](src-tauri/src/binding.rs)。用实际发布数据、网页文件列表和下载文件回放两版 [Agent 更新器](agent/updater.mjs)。3.12.0 能发现更新，3.13.0 不重复提醒。六种选包及严格校验通过。模拟清单缺失、缺项、下载失败和摘要不符，严格模式均拒绝写入。
- 在隔离的 Xvfb 和临时数据库中分别启动 deb 内的主程序与 AppImage（`--appimage-extract-and-run`）。用随包 CLI 提交 41 项创建提案，原生小窗第一页禁止确认，翻页后确认才写入 41 项。另一次预演后取消，任务数不变。桌面和独立 Node 服务均能读回对方的提交和取消回执。
- 删除历史来源时，原生小窗分三页列出来源、上级和 81 份副本，每份副本均标明来源将不可见。恢复提案的差异见第 7 节。取消该提案后，CLI 用 `preview` 核对 83 项影响，再用 `batch` 成功恢复原任务，任务总数不变。
- 未在系统中安装应用，未运行 Windows 和 macOS 程序。Android 和真实双设备 WebDAV 测试见第 7 节。

### 第 19 轮 · 2026-12-31 · 预演变更与历史拆分

- `3073cc2`、`44160cd` 和 `f86f0a0` 核对改号涉及的下级、预留序号、上级可见性、其他前置、来源和备注变化。`76f4317` 让单页确认沿用预演时刻计算下次周期，覆盖确认跨过截止点的情形。
- `90eced3` 和 `bfffc6f` 在写入时核对实际父项下的同名步骤，补齐桌面内置查询。草案能识别改过名、已完成或位于已取消上级下的副本，排除已归档的前置候选。看板、新旧 Bridge 使用相同用例核对。后端 [CI 52873215345](https://github.com/BevalZ/Eisenhower-matrix/actions/runs/52873215345) 通过。
- `e880f35` 统一桌面与独立小窗的预演展示，前置建议标出当前标题和状态。Chromium 360 像素宽度下，两页 41 份副本的来源提示由 0 条变为 41 条。取消未写入，新增下级后旧确认失效。320 像素宽度下，删除和恢复来源各分三页核对 81 份副本。按桌面清单复制 40 个文件后，CLI 内存库预演通过。
- [CI 52874063315](https://github.com/BevalZ/Eisenhower-matrix/actions/runs/52874063315) 通过前端 120 项、Agent 89 项、凭据扫描器 9 项和 Rust 126 项，1 项手动基准忽略。类型检查、生产构建、首屏预算和 `cargo check` 通过。[万条任务复测](docs/performance.md#审核与历史拆分复测)中，单项优先级预演的 P95 中位数从 12.16 ms 降到 3.24 ms。未发布，原生窗口、Android 和真实双设备 WebDAV 仍待验证。

### 第 18 轮 · 2026-12-30 · Agent 接续、审核和性能

- `fe965d6`、`a777461`、`45cc41e` 新增简报、一致分页、稳定 UID 查询、持久回执与分页预演。验证重启、缓存淘汰、部分失败、回滚、迟到确认、重复回复和超过 100 项影响的整批审核。
- `ae2ca3e`、`415b66c` 优化历史检索、草案范围、日报和桌面筛选。[CI 52790810552](https://github.com/BevalZ/Eisenhower-matrix/actions/runs/52790810552) 暴露桌面 SQLite 排序参数作用域问题，`4820910` 修复并通过 [CI 52791322181](https://github.com/BevalZ/Eisenhower-matrix/actions/runs/52791322181)。`554da05`、`561c184` 加入本机净变化和组内交接。
- `181eb46`、`d9228a5` 加入阻塞链、相似待办与三种接入模式。[CI 52796455465](https://github.com/BevalZ/Eisenhower-matrix/actions/runs/52796455465) 发现前端阻塞字段遗漏和 Rust 查重测试临时借用问题，`63b36a9` 已修复并通过 [CI 52796883992](https://github.com/BevalZ/Eisenhower-matrix/actions/runs/52796883992)。`e9fd713` 在事务内复核权限，按当前范围重放回执并补基准脚本。
- `1758679` 将历史来源和各页复用备注绑定到同一版本，指定组时自动用组内简报。`741438d` 为无前端构建的独立小窗补查重，关闭待审核的异步提案时记录取消。用 Chromium 验证了 360 像素宽的新增、仅改标题和跳过，390 像素宽的 86 项影响分 3 页确认、改选和版本冲突。
- [CI 52800023003](https://github.com/BevalZ/Eisenhower-matrix/actions/runs/52800023003) 通过前端 117 项、Agent 67 项、凭据扫描器 9 项和 Rust 119 项，另有 1 项手动性能基准按设计忽略。类型检查、生产构建、首屏预算和 `cargo check` 通过。独立服务万条任务简报为 3,776 字节，P95 为 46.03 ms，详见[复测报告](docs/performance.md#agent-万条任务复测)。未在本地编译，未打标签或发布。未验证原生桌面窗口、Android 和真实双设备 WebDAV。

### 第 17 轮 · 2026-12-30 · WebDAV 并发写入与同步进度

- `45ea686` 修复首次建文件和冲突重试时可能覆盖其他设备修改的问题。下载时发生的编辑按任务、备注和组的 UID 与版本核对，上传时的新编辑留到下一次同步。上传失败后看板重新读取已合并的本地数据，并保留原始错误。见 [CI 52768554976](https://github.com/BevalZ/Eisenhower-matrix/actions/runs/52768554976)。
- `d47d1b7` 增加待上传修改提示和强 ETag 检查。[CI 52769714550](https://github.com/BevalZ/Eisenhower-matrix/actions/runs/52769714550) 通过前端 114 项、Agent 46 项、凭据扫描器 9 项和 Rust 107 项测试，另有 1 项手动性能基准按设计跳过。类型检查、生产构建、首屏预算、凭据扫描与 `cargo check` 通过。
- 新增 14 项 Rust 测试和 1 项前端测试。回环 HTTP 服务与内存 SQLite 覆盖连续冲突、旧缓存、503 后补传、离线同号子任务、并发备注、任务组归档恢复及删除撤销。未接入真实网盘，未做桌面与 Android 真机验证，未打标签或发布。

### 第 16 轮 · 2026-12-30 · 推送编号修复并完成 CI 验证

- 将修复提交 `cb142af` 和交接提交 `4910435` 推送到远端 `main`。未创建标签，未触发发布。
- [CI 52709067983](https://github.com/BevalZ/Eisenhower-matrix/actions/runs/52709067983) 的 `frontend-check` 和 `rust-check` 均成功。前端凭据扫描、类型检查、测试、Agent 测试、生产构建和包体积检查通过，Rust `cargo check` 与 `cargo test` 通过。
- 运行日志有 GitHub Actions 对 `actions/checkout@v4` 和 `actions/setup-node@v4` 使用 Node 20 的弃用提示。动作实际由 Node 24 执行，提示不影响本轮结论。真机交互和双设备同步仍未验证。

### 第 15 轮 · 2026-12-29 · 子任务层级编号与备份恢复

- `2d090d0` 增加持久的同级序号、按完整编号查找和子树换父任务预演。看板、CLI、MCP 和小窗使用 `display_id` 展示编号，现有整数写入接口和同步 UID 保持兼容。
- [CI 52560195231](https://github.com/BevalZ/Eisenhower-matrix/actions/runs/52560195231) 通过前端 113 项、Agent 46 项、凭据扫描器 9 项及生产构建。Rust 87 项通过、1 项忽略、1 项失败，原因为备份恢复后 `1.1` 与 `1.2` 互换。
- `cb142af` 在备份、WebDAV 和对等同步中携带可选的 `child_slot`。本地备份另存仍在导出范围内的历史父子编号，旧备份按原 ID 补号。新增 5 项 Rust 回归测试，覆盖乱序恢复、号段空缺、历史号、旧备份、并发占号、回收站和事务回滚。
- 本地 Agent 46 项、凭据扫描及差异检查通过。用内存 SQLite 和项目 SQL 模拟 200 次乱序恢复、30 轮双库合并，每库最终 876 项，原编号稳定且同库内唯一。修复后的 Rust 编译与测试已由 [CI 52709067983](https://github.com/BevalZ/Eisenhower-matrix/actions/runs/52709067983) 验证通过。未发布新版本，未做双设备实测。

### 第 14 轮 · 2026-12-29 · v3.12.0 桌面发布与校验

- **版本** · [`0e637cd`](https://github.com/BevalZ/Eisenhower-matrix/commit/0e637cd4c34e12ceaeefd2561089ee3f8cab76e6) 更新版本号、锁文件及发布说明。[v3.12.0](https://github.com/BevalZ/Eisenhower-matrix/releases/tag/v3.12.0) 远端标签、[CI 52548200547](https://github.com/BevalZ/Eisenhower-matrix/actions/runs/52548200547) 和 [Release 52550325733](https://github.com/BevalZ/Eisenhower-matrix/actions/runs/52550325733) 均指向该提交。
- **交付** · 已下载并校验 6 个桌面包，检查包内主程序架构。用实际 GitHub 发布数据和下载文件回放 [Agent 更新器](agent/updater.mjs)，验证从 3.11.0 发现更新、同版本不提醒、6 种选包及严格 SHA-256 校验。
- **范围** · 未运行安装程序，未发布 Android 包。真机交互和双设备回归见第 7 节。核对文档时误跑扫描器测试，Vite 在本机临时目录构建了测试页，测试结束已清理。应用构建产物未变，后续按第 6 节区分扫描和测试。

### 第 13 轮 · 2026-12-29 · 任务工作区实现（GitHub Actions 已通过）

- **工作区数据** · 新增任务状态、任务组、归档时间、来源任务、可复用备注和同步/备份 schema 4。旧 `done` 数据迁移为 `done` 状态，备注和组按 UID 独立合并。
- **Agent 与审核** · MCP、CLI、独立 Bridge 与 Rust Bridge 对齐任务组、备注、历史拆分/复用、真实预演、版本前置条件和持久幂等回执。创建组、任务、关系及来源在一个事务内提交，冲突会整批回滚。
- **前端** · 增加任务详情备注时间线、六态选择、任务组面板、历史复用对话框、依赖处理和预演摘要。任务组筛选会传递给看板及新增任务入口，非首屏组件按需加载。
- **验证** · `npm test` 111 项、`npm run test:agent` 44 项、凭据检查 9 项及 CLI 预演冒烟通过，`git diff --check` 通过。[GitHub CI 52542030123](https://github.com/BevalZ/Eisenhower-matrix/actions/runs/52542030123) 的类型检查、前端构建、包体积门禁、Rust `cargo check` 和 Rust 测试均通过。Node 20 弃用提示来自 GitHub Actions 的 `checkout@v4` 与 `setup-node@v4`，不影响结论。
- **遗留** · 未做桌面/Android 真机交互和双设备 schema 4 同步回归。实现提交为 `2b7664b`，交接提交为 `af79b42`，后续发布见第 14 轮。

### 第 12 轮 · 2026-12-29 · v3.11.0 桌面发布与 Agent 交接

- **基线** · 在 `v3.10.0`（`2fff999`）和交接手册 `d84baaf` 之后，[`5263872`](https://github.com/BevalZ/Eisenhower-matrix/compare/v3.10.0...v3.11.0) 加入父子、前置和双向关联，支持等待筛选、批内引用、预演与审核，Agent 可精简分页调研并在小窗按任务给出理由。另优化看板、悬浮球和增量读取，增加凭据扫描与同步范围说明。
- **发布与验证** · `main` CI 通过后推送已有的 `v3.11.0` 附注标签。4 个平台构建和校验任务全部成功。6 个桌面包均已下载并校验，见 [CI 52465718016](https://github.com/BevalZ/Eisenhower-matrix/actions/runs/52465718016)、[Release 52469921469](https://github.com/BevalZ/Eisenhower-matrix/actions/runs/52469921469) 和 [v3.11.0 校验清单](https://github.com/BevalZ/Eisenhower-matrix/releases/download/v3.11.0/SHA256SUMS.txt)。
- **交接** · 更新本文件与 [AGENT_HANDOFF.md](AGENT_HANDOFF.md)，记录当前接口、运行时边界和后续验收场景。未执行 Android 发布或各平台安装测试。后续优先验证审核超时后能否取回实际提交结果。

### 第 11 轮 · 2026-12-21 · Agent 友好改造（迷你交互小窗 + 本地 Bridge + MCP Server + CLI）

- **Rust 桌面原生 Agent 能力**：新增 `src-tauri/src/agent.rs`，桌面启动后默认在 `127.0.0.1` 启动本地 Agent Bridge（Bearer Token 鉴权，发现文件写入 `<data_dir>/agent-bridge.json`，Unix `0600`）；提供完整 `/v1/context`、`/v1/tasks`、`/v1/stats`、`/v1/popup`（支持 `wait: true` 阻塞等待用户交互结果）、`/v1/popup/submit`、`/v1/events` 等接口；`tauri.conf.json` 新增 `agent-popup` 独立迷你窗口（移动端由 `tauri.android.conf.json` 与 `lib.rs` cfg 隔离）；支持 `--popup`/`--mini`、`--agent-port`、`--agent-payload` 启动参数。
- **前端 Agent 迷你交互小窗**：新增 `src/components/AgentPopup.vue` 与 `src/agentBridge.ts`，由 `main.ts` 按 `label === "agent-popup"` 或 `?mode=agent-popup` 懒加载，不影响主窗与悬浮球首屏预算；支持 `review`（审核并微调 Agent 提案后一键落库并回复）、`board`/`focus`（紧凑列表与 2×2 四象限切换、快速勾选/移象限/速记）、`pick`（多选任务 + 附言回传 Agent）以及「复制给 Agent」；`App.vue` 标题栏新增迷你窗入口，`SettingsDialog.vue` 新增「Agent」配置页。
- **跨平台零依赖 MCP Server & CLI（`agent/`）**：新增 `agent/mcp-server.mjs`（标准 MCP JSON-RPC 2.0 over stdio，11 个 Tools + 3 个 Resources + 2 个 Prompts）、`agent/cli.mjs`、`agent/bridge-client.mjs`、`agent/standalone-server.mjs`、`agent/db.mjs`（Node 22 内置 `node:sqlite` 直接读写同一份 `tasks.db`，无桌面进程时自动提供同协议本地服务并用浏览器 `--app` 模式弹出迷你窗）；新增 `.mcp.json` 与 `docs/agent-integration.md`，`ci.yml` 增加 `npm run test:agent`。
- **验证**：`vue-tsc --noEmit` 0 错误、`npm test` 77/77 通过（新增 `src/agentBridge.test.ts` 5 项）、`npm run test:agent` 4/4 端到端通过（含真实 SQLite + HTTP 鉴权 + MCP stdio + `wait: true` 弹窗回传流）、`npm run perf:bundle` 通过（主窗 JS 140,093 / 143,360 B，悬浮球 JS 102,232 / 112,640 B）、`agent/cli.mjs` 实测通过。
- **未验证**：本机未安装 `rustc`/`cargo`，`src-tauri` 的 `cargo check` / `cargo test` 及 Android 构建需交由 CI 验证。

### 第 10 轮 · 2026-10-29 · 增量刷新 + 看板虚拟列表（工作区，未发布）

- **增量任务刷新**：新增 `get_tasks_delta(generation, watermark)`，前端只取水位之后写入的行与已删除 id；首次加载、每 20 次增量、以及导入/恢复/同步/清除已完成之后取全量。为让「大于水位」不漏行，本地写入改用 `Db::next_stamp`（墙钟与上一个戳 +1 取大者，严格递增），导入与合并后 `reseed_stamp` 跟随表内最大时间戳；`import_backup`、`merge_remote` 变更时 `bump_generation()`。Rust 新增 4 个用例覆盖首次全量、只带变更、批量重写回落全量、对端时钟超前。
- **看板虚拟列表**：`QuadrantBoard` 拆出 `QuadrantColumn`，每象限独立渲染；超过 200 行才开窗口（只挂载视口附近的行 + 上下占位块），200 行以内行为与原来完全一致。拖拽时只有指针所在列重渲染，落点改由列的前缀偏移二分（含占位高度补偿）计算，`useBoardDrag` 通过 `geometry` 回调取用；键盘移到窗口外的行先 `ensureVisible` 再聚焦；滚动时挂载的行不重放入场动画。
- **提醒时钟**：签名只包含有截止时间的任务，避免每次任务变化都拼 1 万条字符串。
- **验证**：前端 110 项测试、类型检查、构建、包体积预算（主窗口 JS 138,985 / 143,360 B）通过；`cargo check --all-targets` 通过，Rust 测试交 CI（本机仍缺 MSVC 链接器）。Edge 生产构建：1000 任务下窗口模式挂载 36 张卡片、滚到底部可达第 1000 张、深处卡片可拖出、远端单行改动经增量就地更新、100 次事件 0 DOM 变更；120 任务的小列表全部挂载无占位块。1 万任务对比第 9 轮构建：首屏 16.8s → 3.2s、挂载卡片 10,000 → 36、`.board` 元素 163,380 → 638、滚动每步 133–146ms → 23–26ms。数据见 [性能报告](docs/performance.md)。
- **未验证**：Android 真机；真机上触屏拖拽在虚拟列表里的手感（自动滚动 + 长按拖动没在真机跑过）。

### 第 9 轮 · 2026-10-25 · 性能机制与回归预算（提交 `4a135a3`）

- 基线 `b373c96`。增加刷新合并/过期快照丢弃、任务对象复用、批量移动 ID 索引、写入队列、拖拽二分几何读取与节点缓存；修复大列表网格高度约束。
- 分离悬浮球入口，弹窗/统计按需加载；异步监听可靠释放，隐藏窗口延后刷新并停止提醒时钟，提醒缓存按当前任务清理。
- SQLite 批量语句复用、同步只读取冲突元数据、分批释放锁、导出序列化移出锁；任务/统计/设置读取及导入导出移到工作线程；添加活跃排序索引。
- 增加 `npm run perf`、`npm run perf:bundle` 和 CI 资源预算，浏览器夹具在 `scripts/performance/`；测量细节和范围见 [性能报告](docs/performance.md)。
- 验证：61 项前端测试、类型检查、生产构建和预算通过；Edge 1000 卡片的刷新、切页、拖拽、键盘、编辑通过；悬浮球 100 事件任务读取由 100 降到 0，Android UA 旧窗口标签回退通过。Rust 全部源码和测试 metadata 类型检查通过，完整测试因缺 MSVC 链接器未执行。未发布、未修改真实任务数据。

### 第 8 轮 · 2026-10-07 · 真机反馈四项修复（版本 3.4.2）

用户真机测试后提的四点，逐条处理：

1. **工具栏与状态栏抢位置** → 手机端把 `.titlebar` 用 `order: 2` 挪到屏幕底部（`.content` 为 `order: 1`），`.app` 加 `padding-top/bottom: env(safe-area-inset-*)`，上方留白避开状态栏与下拉手势、下方留白给系统手势条；手机端仍隐藏品牌名与轴标签。注意：Android 15+ 强制 edge-to-edge，所以必须靠 safe-area 内边距把内容让开。
2. **去掉点击输入、点空白处新建** → 删掉每个象限的「+ 快速添加」按钮与内联输入框（连带 `createTask/DEFAULT_PRIORITY/UNSCORED/useToast` 的引用与 `.q-add`/`.quick-add` 样式），改成 `.q-body` 上的点击处理：目标是容器本身或 `.empty` 占位块时 `emit("new-task")`，由 `App.vue` 打开 AI 向导。用户确认过语义：**一律走 AI 向导，但结尾仍可手动微调象限/优先级/截止时间**。
3. **WebDAV 同步 AI Key** → `SyncEnvelope` 增加可选 `ai: SyncAiSettings{provider, base_url, model, api_key?, saved_at}`（旧对端不认识会忽略，向后兼容）；`secrets.rs` 新增 `ai_sync_snapshot` / `apply_remote_ai`，`db.rs` 新增 `sync_ai_key_enabled` / `set_sync_ai_key` / `ai_config_snapshot` / `mark_ai_saved` / `adopt_remote_ai`（**按 `saved_at` 比较新旧，旧设备不会覆盖新配置**）。WebDAV 同步、覆盖恢复、多端直连三条路径都带上并合并；保存 API Key / AI 配置时会记 `ai_saved_at`。默认开启同步，设置 → WebDAV 里有开关（提示 Key 是明文写进 WebDAV 文件的）。
4. **手机端恢复 Tailscale** → 之前移动端直接返回「不支持」，现在改成 `local_tailscale_ip()`：UDP connect 到 `100.100.100.100:53`（不发包，只让系统按路由表挑源地址）拿到自己的 `100.x` 地址，无需任何新依赖。手机端 `peers` 为空 → 界面在「多端」里显示本机地址 + 手动填对方地址同步；`sync_one` 的成员校验改成「只有拿得到设备列表时才校验」，`exchange` 仍要求目标是 Tailscale 地址。

**验证**：`cargo test` 26/26（新增 2 个：AI 配置按新旧采纳、开关读写）、`vue-tsc` 0 错误、`vitest` 38/38；版本 3.4.2。
**未验证**：手机端 safe-area 实际留白效果、点空白新建的手感、手机 ↔ 手机/桌面 Tailscale 直连（需要两台在线设备）、WebDAV 带回 Key 的实际效果 —— 都需要真机复测。

### 第 7 轮 · 2026-10-06 · 修复真机「停在悬浮球界面」+ 全新应用图标（版本 3.4.1）

- **真机问题**：安卓装上后打开停在悬浮球界面、进不去看板。原因：配置里有两个窗口，Android 会把第二个（`floating-ball`）也建成 activity 并推到前台，而前端按 `window.label === "floating-ball"` 就渲染球。三层修复：
  1. 新增 `src-tauri/tauri.android.conf.json` 平台覆盖配置，Android 只保留 `main` 窗口（Tauri 会按平台自动合并 `tauri.<platform>.conf.json`）；
  2. `lib.rs` 的 `setup` 里在 Android/iOS 上主动 `close()` 该窗口兜底；
  3. `App.vue` 用 UA 同步判断，手机端永不渲染球（避免 platform 命令返回前先闪一下）。
- **应用图标**：接入用户提供的分平台 SVG，放进 `src-tauri/icons-src/`（`icon-manifest.json` 指明 `default`=windows.svg、`android_bg`/`android_fg` 为自适应图标两层、`android_fg_scale=100`）。生成了全新 `src-tauri/icons/**`：通用/Windows 用小圆角方形、macOS 的 `icon.icns` 与 `ios/**` 用全出血版、Android 含 `mipmap-anydpi-v26/ic_launcher.xml` + 各密度前景/背景层；`android.yml` 在 `tauri android init` 之后加了一步 `tauri icon src-tauri/icons-src/icon-manifest.json` 把图标渲染进生成的 Android 工程。
- **验证**：像素采样确认四个象限配色与用户配色一致（左上粉橙 / 右上天蓝 / 左下薄荷绿 / 右下淡紫）；Android 分层尺寸 108/162/216/324/432 与官方要求一致；`cargo check` 通过（移动端那段代码用「临时去掉 cfg 编译一次再还原」的方式验证过，因为本机没有 Android target）；`vue-tsc` 0 错误；`vitest` 38/38。
- **发布**：版本 3.4.1，`release.yml` 文案改为「本次更新」（修复 + 图标 + 功能一览）。
- **发布结果（已验证）**：[Release v3.4.1](https://github.com/BevalZ/Eisenhower-matrix/releases/tag/v3.4.1) 已发布，8 个资产：`Eisenhower-Matrix_3.4.1_android-arm64-release.apk` 18.1MB（签名）+ `..._android.aab` 7.7MB、Windows 安装版 3.8MB + 便携版 14.6MB、macOS 两个 dmg（5.4/5.5MB）、Linux deb 7.1MB + AppImage 81.4MB。`Release`（四平台）与 `Android` 两个工作流均 success；Android 日志确认：「Apply the app icons to the Android project」创建了各密度 `ic_launcher_foreground/background/round/launcher`、`Keystore type: PKCS12`、签名证书指纹 `a358fa49…` 与配置的密钥一致。
- **APK 内图标已核对**：release APK 的资源名被 AGP 缩短（如 `res/FS.png`），按尺寸 + 像素抽样找到 96×96 启动图标，四个象限颜色与配色一致（左上粉橙 / 右上天蓝 / 左下薄荷绿 / 右下淡紫），说明新图标确实打进了安装包。
- **三层修复的确定性说明**：`tauri.android.conf.json` 依赖 Tauri 的平台配置合并语义（数组按替换处理），日志不会打印合并结果；但 `App.vue` 的 UA 同步判断是确定性的——手机端无论窗口标签是什么都不会渲染悬浮球，所以「打开即看板」不依赖配置合并的结果。
- **未解决/说明**：Android 12+ 的系统启动画面（短暂显示应用图标 + 主题底色）是系统行为，无法完全移除；如需进一步弱化观感，要改 `gen/android` 的主题文件，而 `gen/android` 不入库，需在 CI 里打补丁（未做，等需求确认）。

### 第 6 轮 · 2026-10-06 · 配置 Android 正式签名（提交 `c9dfec0`）

- **密钥已生成并配置**：本机 Python（`cryptography` + `pynacl`，不需要 JDK）生成 PKCS12 上传密钥，别名 `upload`，有效期 10000 天；4 个 Secrets（`ANDROID_KEY_BASE64` / `ANDROID_KEY_ALIAS` / `ANDROID_STORE_PASSWORD` / `ANDROID_KEY_PASSWORD`）已写入仓库。密钥与口令只落在本机备份目录 `D:\Github_repos\Hydens\android-signing\`（`eisenhower-upload.p12` + `凭据与说明.txt` + 生成脚本），**没有**打印到对话或日志里。
- **证书指纹（可公开）**：`A3:58:FA:49:0A:FC:44:7D:F0:FC:35:50:1C:64:D4:C8:B3:79:11:86:A7:3A:F5:D3:9E:A6:2C:48:8E:91:62:A9`
- **工作流加固**：签名步骤先探测密钥库格式（JKS / PKCS12）再按扩展名改名（apksigner 靠扩展名判类型），签名后执行 `apksigner verify --print-certs` + `jarsigner -verify`，并把密钥库条目列表与证书指纹打进日志，方便核对；密钥库读不出来会给出明确报错。
- **端到端验证**：推 `ci/verify-signing` 分支触发真实签名构建（[run 37555424774](https://github.com/BevalZ/Eisenhower-matrix/actions/runs/37555424774) ✅）：`Build release APK + AAB` 与 `Sign APK and AAB` 均 success，日志里 `Keystore type: PKCS12`、证书主题 `CN=Eisenhower Matrix Upload Key`、以及与上文完全一致的 SHA-256 指纹；产物 `Eisenhower-Matrix_c9dfec0_android-arm64-release.apk` 18.0MB + `..._android.aab` 7.6MB。验证完把工作流改动快进合并到 `main`（`c9dfec0`）并删掉临时分支。
- **v3.4.0 Release 资产已更新**：用签名版（18.0MB APK + 7.6MB AAB，上传后 GitHub 返回的 sha256 与本地一致）替换掉原来的 174MB 调试包，并同步改了 Release 说明里的 Android 文件名与签名描述。注意：APK 是用**同一份应用代码**构建的（与 tag 的差异只在 CI 工作流文件），所以没有重新打版本号。
- **后续行为**：Secrets 存在时，`Android` 工作流默认走 release + 签名路径（不再产出 174MB 的调试包）；`release.yml` 的说明文案也已同步为「正式签名」。

### 第 5 轮 · 2026-10-06 · 发布 `v3.4.0`

- 版本号 3.3.1 → 3.4.0，三处文件同步修改。
- `release.yml` 的 Release 说明重写为本轮 feat：Android 端、同步容量修复（>5000 条不再永久失联）、密钥安全（同步密钥按需读取 + 明文存储提示）、性能（统计 SQL 17→3、同步去重 O(n²)→哈希、共享 HTTP 客户端）、启动稳定性（重复 uid 修复）、触屏与窄屏；安装表格补上 Android 与「当前为调试签名」的说明。
- `android.yml`：产物改名为 `Eisenhower-Matrix_<版本|短SHA>_android-arm64-<debug|release>.apk` 与 `..._android.aab`；「附加到 Release」**不再自己 create**（会与 tauri-action 抢同一个 release），改为最多等 10 分钟等 `release.yml` 建好再 `gh release upload`，超时只在 Artifacts 保留并给 warning。
- 发布方式：`git push origin main` → `git tag v3.4.0` → `git push origin v3.4.0`，`Release`（桌面四平台）与 `Android`（APK）两个工作流并行；Android 的 APK 会等到 Release 建好后挂上去。
- **发布结果（已验证）**：[Release v3.4.0](https://github.com/BevalZ/Eisenhower-matrix/releases/tag/v3.4.0) 已发布（非 draft），共 7 个资产：`Eisenhower-Matrix_3.4.0_android-arm64-debug.apk`（174MB，调试签名）、Windows `x64-setup.exe` 3.8MB + `v3.4.0_x64_portable.exe` 14.7MB、macOS `aarch64.dmg` 5.3MB / `x64.dmg` 5.5MB、Linux `amd64.deb` 7.1MB / `amd64.AppImage` 81.4MB。`Release` 工作流四个平台全部 success，`Android` 工作流 success 且成功等到 Release 后再上传（新逻辑生效，没有与 tauri-action 抢 release）。release 正文校验通过（新功能 / 安装 / 首次使用三段齐全，含 Android 安装说明）。
- **注意**：调试签名 APK 有 174MB（未剥离调试符号）；配置签名密钥后走 release 构建约 19MB，且可用于上架。
- 顺带修复：`scripts/ci.py` 的重试集合补上 `IncompleteRead`/半截 JSON（本轮被代理截断过一次响应）。

### 第 4 轮 · 2026-10-06 · 交接文档与 CI 脚本（提交 `d44d265`、`28b8933`）

- 新增本文件 `HANDOFF.md` 与 `scripts/ci.py`（把上一轮临时用的 CI 观察脚本正式收进仓库，加了网络重试）。
- README 增加指向本文件的入口与 `scripts/ci.py` 用法；`.gitignore` 忽略 `__pycache__/`；`android.yml` 的 `paths-ignore` 增加 `scripts/**`、`.gitignore`（纯脚本/文档改动的提交不再跑 APK 构建）。
- 未改任何业务代码；验证：`vue-tsc` / `vitest` / `cargo test` 结果与第 3 轮一致，且 `main` 上 Android [37462398269](https://github.com/BevalZ/Eisenhower-matrix/actions/runs/37462398269) 与 CI [37462398442](https://github.com/BevalZ/Eisenhower-matrix/actions/runs/37462398442) 两个工作流均通过（产物 `android-28b8933…` 47.1MB）。

### 第 3 轮 · 2026-10-06 · Android 端 + 远程打包（提交 `33aa17b` → `0dd4531`，已快进合并进 `main`）

- **代码适配**：数据库路径改由 Tauri 解析（桌面沿用原目录，老数据不受影响；手机用应用私有目录）；`keyring`/`dirs` 改为桌面专属依赖，Android 无凭据库时密钥存应用数据库并由设置页提示明文保存；手机端没有 `tailscale` 命令，多端直连返回明确提示，界面隐藏「多端」标签并引导用 WebDAV；新增 `platform` 命令，手机端隐藏悬浮球。
- **触屏与窄屏**：卡片保持 `touch-action: none`，滑动改为手势滚动列表，长按 0.26 秒后再拖动才是移动卡片（判定抽成可单测的 `ordering.ts::touchIntent`）；窄屏下 2×2 看板紧凑化、对话框占满宽度、安全区内边距、`dvh`。
- **CI**：新增 `.github/workflows/android.yml`；签名自检分支 `ci/signing-selftest`。
- **踩过的坑**：①`android-actions/setup-android@v3` 在本仓库许可协议交互 `exit 1` → 改用 runner 预装 SDK 的 `sdkmanager`；②NDK 版本写死有风险 → 改为探测；③产物下载走 Azure blob 时必须去掉 `Authorization` 头（否则 401）；④本机 git 必须用 `http.sslBackend=openssl` + 代理才能连 GitHub。
- **验证**：Rust 24/24、前端 38/38、`vue-tsc` 0 错误；Android 调试包构建成功（run 37441422009，产物含 `lib/arm64-v8a/libeisenhower_matrix_lib.so`、v2/v3 签名块）；签名自检成功（run 37443294373，release APK 19MB + AAB 7.7MB）；桌面 Test Build 仍通过（run 37441421969）。
- **遗留**：Android 真机未验证；正式签名待配置；只构建 arm64。

### 第 1–2 轮 · 2026-10-06 · 代码优化与同步/密钥问题修复（与第 3 轮同一个提交 `33aa17b` 入库）

> 注意：这两轮的改动当时未单独提交，最后和第 3 轮一起进了 `33aa17b`，该提交信息只写了 Android 部分。

- **第 1 轮（性能与健壮性）**：`get_stats` 由约 17 条 SQL 压到 3 条并加索引；`newest_by_uid` 从 O(n²) 改哈希索引；迁移先修重复 uid 再建唯一索引（否则 `Db::open` panic）；`tailscale status` 改 `tokio::process` + 5 秒超时 + `kill_on_drop`（原先阻塞 runtime，且状态命令跑在主线程）；一轮同步只读一次 Tailscale 状态；请求读取失败回 400 而不是直接断连；请求头结束符改增量查找；AI/WebDAV 共用 `reqwest::Client`；导出对话框与写盘挪到 `spawn_blocking`；前端象限分组改一次性 computed、`updateTask` 回滚补齐 `due_at`、启动加载用 `allSettled`、`useToast` 清理被挤出项、错误文本统一 `errorText()`。
- **第 2 轮（三项遗留修复）**：同步超 5000 条会永久失败的硬限制改为分块合并（2000/事务，安全上限 20 万）；未完成任务墓碑 180 天后清理（已完成墓碑保留以维持统计历史）；对端请求体上限 2MB→16MB 并给出可操作提示；`PeerSyncStatus` 不再下发同步密钥，改为 `secret_set` + 按需 `reveal_sync_secret`（保存空密钥=保留原值）；系统凭据库不可用时写入 `secrets_plaintext` 标记，设置页显示明文警告。
- **验证**：Rust 24/24（新增 3 个用例）、前端 38/38、`vue-tsc` 0 错误、`cargo check --all-targets` 通过。
