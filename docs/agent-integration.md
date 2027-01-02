# Agent 友好模式与接入指南

Eisenhower Matrix 现已升级为 **Agent 友好型四象限任务管理器**，支持：

1. **在 Agent 中直接启动并弹出迷你交互小窗口**（`agent-popup` 置顶小窗，支持列表/2×2 紧凑四象限、提案审核、任务勾选与附言回复）
2. **根据 Agent 对话上下文进行双向数据交互**（Agent 读写任务/统计/上下文快照，或将从对话整理出的提案推送到小窗口让用户勾选微调，结果实时回传给 Agent）
3. **双引擎无缝运行**：
   - **桌面端运行中**：自动通过本地回环 Bridge（`127.0.0.1` + 随机 Bearer Token，发现文件 `agent-bridge.json`）直连 Tauri 原生 `agent-popup` 窗口，实时联动主窗口。
   - **桌面端未启动 / 纯终端环境**：自动回退到内置零依赖 Standalone 服务（Node 22 内置 `node:sqlite` 直接读写同一份 `tasks.db`），优先通过浏览器的应用窗口打开。有前端构建文件时使用 Vue 小窗，缺少文件时使用[内置独立小窗](#独立小窗)。

---

## 1. MCP 接入（推荐：Claude Code / Cursor / Claude Desktop）

仓库根目录已内置 `.mcp.json`，在支持 MCP 的客户端中配置如下（也可在软件「设置 → Agent」中一键复制）：

```json
{
  "mcpServers": {
    "eisenhower-matrix": {
      "command": "node",
      "args": ["/你的绝对路径/Eisenhower-matrix/agent/mcp-server.mjs"]
    }
  }
}
```

**版本范围**　本文以[桌面版 v3.15.0](https://github.com/BevalZ/Eisenhower-matrix/releases/tag/v3.15.0) 为准。v3.14.0 增加[终端阅读视图](#终端阅读视图)，独立小窗与桌面小窗共用样式和预演规则。v3.13.1 支持[从回收站恢复任务的提案](#从回收站恢复任务)。v3.13.0 新增接入权限、精简简报、一致分页、增量读取、工作交接、持久回执、跨页预演、阻塞链解释和查重。升级时，请同时更新 Bridge、MCP、CLI 和 Skill。当前服务的能力以 `/v1/health` 为准。

### 本机接入权限

新版桌面在「设置 → Agent → Agent 接入权限」配置。使用 `eisenhower_get_access`、`node agent/cli.mjs access` 或 `GET /v1/access` 核对。权限保存在本机数据库，同库的新版桌面 Bridge 和独立服务共用。修改会让旧分页和增量基线失效，请重新读取。保存前请处理仍待确认的提案。

| 模式 | 允许的操作 |
|---|---|
| 只读 `read_only` | 查询和展示，允许用户选择任务并回复。不能提案、预演或改任务。 |
| 仅提案 `propose` | 还可预演和送审。用户在桌面或浏览器小窗确认后才能写入，Agent 令牌不能代替用户提交。 |
| 按授权直接写入 `direct` | 兼容原有默认。Agent 需取得本次授权，才可直接提交、保存或清除交接。 |

- `group_ids=null` 允许全部任务，包括未分组。数组仅允许列出的组，`[]` 代表没有可读任务。限定组时用 `view="brief"`，增量须明确指定允许的组。组外阻塞仅标为 `blocked_outside_scope`，不会暴露编号和标题。全局统计、日报、学习记录、事件流和模型配置不向限定组开放。小窗结果按原会话查询。
- 限定组时用 `batch_mutate` 或小窗提交同一授权范围内的操作。新建须填写组 UID。涉及组外关联、历史来源、移出、新建组，或产生未分组下一项的周期任务，须在主看板处理。遇到 `ACCESS_DENIED` 不自动换路径重试。
- `/v1/health` 的 `access_policy=true` 表示支持权限控制。旧程序不识别这些限制，使用前需一并升级并重启。限制适用于通过本机 Bridge 发起的操作。能直接访问数据库、调用桌面管理命令或运行任意本机程序的进程仍拥有操作系统授予的权限。

### 可用 MCP Tools

> [桌面版 v3.12.0](https://github.com/BevalZ/Eisenhower-matrix/releases/tag/v3.12.0) 新增任务组、持久备注、历史草案、会话查询工具和带版本条件的提交。从 v3.11.0 升级时，请同步更新外部 Agent，并重启相应服务。

| 工具名 | 作用 |
|---|---|
| `eisenhower_get_access` | 只读查询允许的动作和任务组 |
| `eisenhower_get_context` | 获取面向 LLM 优化的实时四象限上下文（统计、逾期、各象限未完成待办、最近用户消息；默认不含已完成项） |
| `eisenhower_list_tasks` | 按象限、标签、时间、`blocked` 或 `parent_id` 筛选任务。默认仅返回未完成项，用 `compact=true` 分页，用 `ids` 查详情 |
| `eisenhower_resume_handoff` | 按组或最近一次交接，只读核对计划、任务、回执和变更 |
| `eisenhower_save_handoff` | 经用户确认保存或清除本机指定组的交接摘要 |
| `eisenhower_explain_blockers` | 只读查询阻塞链，分别列出前置、子任务与普通关联 |
| `eisenhower_find_duplicates` | 按标题比较同组相似待办，不自动合并 |
| `eisenhower_get_changes` | 从同库位置分页读取任务和任务组的净变化 |
| `eisenhower_list_groups` | 分页查任务组，包含已归档组 |
| `eisenhower_list_task_notes` | 按任务编号分页读取明确标为供复用参考的备注 |
| `eisenhower_find_similar_completed` | 按当前任务或关键词查至多三个已完成案例和匹配依据 |
| `eisenhower_draft_history` | 选择来源步骤，生成拆分或复用草案并预演，保持原记录 |
| `eisenhower_get_popup_session` | 审核超时后按原会话编号查询结果 |
| `eisenhower_get_triage` | 查看逾期、今日截止、建议升级象限的任务和第一象限重点 |
| `eisenhower_preview_changes` | 预演增改对阻塞、解锁与优先级的影响，检查循环，自动回滚 |
| `eisenhower_batch_mutate` | 原子提交最多 100 条操作，可在同一批内引用刚创建的任务 |
| `eisenhower_create_tasks` | 批量创建任务（可给 `quadrant` 或 `importance_score` + `urgency_score` 自动计算象限与优先级） |
| `eisenhower_update_task` | 局部更新任务关系、标题、描述、象限、优先级、截止时间（`null` 清除）或完成状态 |
| `eisenhower_delete_task` | 删除任务（软删除，可在桌面端撤销） |
| `eisenhower_reorder_tasks` | 批量移动任务到指定象限与优先级 |
| `eisenhower_get_stats` | 获取完成率、各象限统计、近 7 天完成趋势与逾期数 |
| `eisenhower_get_analytics` | 查询自定义时间段的完成情况、标签分布和积压趋势 |
| `eisenhower_get_digest` | 获取浓缩日报或周报 |
| `eisenhower_get_task_history` | 查看单项任务的延期、移动和重开记录 |
| `eisenhower_get_learning_stats` | 查看分类纠偏统计 |
| `eisenhower_restore_tasks` | 按编号恢复已删除任务 |
| `eisenhower_open_popup` | **直接弹出迷你交互小窗口**（支持 `board`/`focus`/`pick`/`review`，`wait: true` 可同步等待用户操作并返回结果） |
| `eisenhower_propose_changes` | 在小窗审核新增、修改、移动、完成、删除和恢复等提案。用户预演并确认后回传结果与附言 |
| `eisenhower_poll_events` | 拉取用户在小窗口主动发给 Agent 的消息、选中的任务和历史提交事件 |
| `eisenhower_close_popup` | 关闭/隐藏迷你小窗口 |
| `eisenhower_check_update` | 直接检查官方 GitHub Releases 最新版本，发现更新时自动写入缓存供下次启动提示 |
| `eisenhower_binding_status` | 查看本软件在 Claude Code / Codex / Cursor / Claude Desktop 中的 MCP 与 Skill 绑定状态 |
| `eisenhower_get_ai_config` | 查看当前决策模型协议、接口地址/端口、模型名、自然语言功能与偏好描述及 Key 状态（不暴露明文 Key） |
| `eisenhower_configure_ai_model` | **自然语言配置决策模型**：支持 `openai` 兼容 / `anthropic` / `jevai` 三协议，传 `port` 或 `base_url`、`model`、`capabilities`（模型功能与决策偏好）、可选 `api_key` 与 `test: true` 连通性测试 |
| `eisenhower_classify_task` | 调用当前已配置的决策模型对任务进行重要性×紧急性评分并返回象限建议 |

### 一键绑定到 MCP 与 Skill（全局复用）

软件内置了标准 Agent Skill（`agent/skill/SKILL.md` 及仓库级 `.claude/skills/eisenhower-matrix/SKILL.md`），并在桌面端构建时把[运行时脚本、共享 SQL 与 Skill](../src-tauri/src/binding.rs) 直接打包进安装包，运行后自动释放到 `<data_dir>/agent/`。

可通过以下任意一种方式把整个软件一键绑定为全局 MCP + Skill（非破坏性合并，不会覆盖你原有的其他 `mcpServers`）：

1. **桌面软件内一键绑定**（推荐）：打开「设置 → Agent」→ 点击 **「一键绑定全部（MCP + Skill）」**，或逐项绑定/解绑：
   - Claude Code MCP（`~/.claude.json`，并自动写入当前应用路径 `EISENHOWER_APP_BIN`）
   - Claude Code Skill（`~/.claude/skills/eisenhower-matrix/SKILL.md`）
   - Codex / Agent Skill（`~/.codex/skills/eisenhower-matrix/SKILL.md`）
   - Cursor MCP（`~/.cursor/mcp.json`）
   - Claude Desktop MCP（`claude_desktop_config.json`）
2. **CLI 一键绑定 / 解绑**：

```bash
# 一键绑定全部宿主（MCP + Skill）
npm run agent:bind
# 或仅绑定指定目标：all | mcp | skill | claude-code | claude-code-mcp | claude-skill | codex-skill | cursor-mcp | claude-desktop-mcp
node agent/cli.mjs bind --target claude-code
node agent/cli.mjs binding-status
node agent/cli.mjs unbind --target claude-code
```

---

### 可用 MCP Resources & Prompts

- 可读取的资源有 `eisenhower://context`、`eisenhower://tasks`、`eisenhower://stats`、`eisenhower://analytics`、`eisenhower://triage`、`eisenhower://learning`、`eisenhower://digest/daily` 和 `eisenhower://digest/weekly`。
- 内置提示词有 `research-tasks`（按主题调研）、`daily-triage`（每日梳理）、`capture-from-chat`（从对话提取待办）、`analytics-review`（统计复盘）、`stale-cleanup`（积压清理）和 `weekly-digest`（周报）。

---

## 精简简报和一致分页

新版本的 Bridge 在健康检查中声明 `agent_reads`。旧版可继续按原方式使用。优先用 `eisenhower_get_context(view="brief")` 或 `eisenhower_get_triage(view="brief")`。MCP、HTTP 和 CLI 指定 `group_id` 或 `--group` 时自动使用组内简报，空白的组 UID 会报错。省略组和视图时保持原概览。简报排除完成、取消、归档项，省略正文和消息。以本地时间统计逾期、今日截止和 48 小时内需关注的第二或第四象限任务，按任务去重。查 `attention_count` 和其中的 `ready_count`。等待、待验收和阻塞可能重叠。用 `sections.ready.ids` 在 `tasks` 查候选，`unlock_count` 为本范围内能解除最后一项阻塞的任务数。每个分区都标明总数及截断情况，任务字段 `truncated` 指标题或显示编号已缩短，按整数 ID 查详情。

任务列表用 `compact=true, consistent=true`，组和复用备注用 `consistent=true`。保持其余参数相同，把 `next_cursor` 原样传给 `cursor` 直到返回空值，不要混用 `offset`。若收到 `STALE_CURSOR`，丢弃旧页后从头再查一次。持续变化时说明结果不完整，不据此批量操作。一致分页自动包含 `task_uid`，普通任务列表可传 `include_uid=true`。用 `uids` 数组查本机 ID，仍需指定完成状态或回收站范围。

```sh
node agent/cli.mjs context --brief
node agent/cli.mjs triage --group "$GROUP_UID"
node agent/cli.mjs list --compact --consistent --limit 20
node agent/cli.mjs list --compact --limit 20 --cursor "$NEXT_CURSOR"
```

## 查阻塞与重复待办

- `eisenhower_explain_blockers(id=4)` 或 `blockers 4` 读取已保存关系。`edges` 从任务指向正在等待的前置或子任务，`nodes` 给出对应状态和可推进性。`related_ids` 仅供参考。取消的前置需要用户决定更换或解除。默认最多 6 层，可设 `max_depth` 或 `--depth` 至 10 层。单次最多 60 个节点和 160 条阻塞边，关联最多列 20 条。`truncated` 或 `missing_ids` 提示仍需核实。
- `eisenhower_find_duplicates(title="核对安装包", group_id="组 UID")` 或 `duplicates 核对安装包 --group "$GROUP_UID"` 返回同组至多三条相似待办，省略组只查未分组。可传入象限、优先级和截止时间比较不同字段，`task_id` 排除自身。标题匹配只是提醒。桌面审核窗和独立服务的内置浏览器小窗都可跳过、仍然新增，或对普通新增提案只更新已有任务的标题。转换时不覆盖现有备注、期限、象限及关系，仍需先预演并确认。历史复用和被批内名称引用的新增步骤保留原操作。
- 两项工具都复用一致分页。读取中看板变化时先重新查询。任务详情中的阻塞链反映上次保存后的状态。

## 接续上一次工作

桌面任务组可展开「工作交接」。MCP 和 CLI 可读写同一份本机摘要。每组保留最近一份，不随 WebDAV、对等同步或备份迁移。整库恢复会清除交接。只在用户要求时保存目标、进展、待决定事项、成果引用、下一步，每栏最多 1,000 字。不要粘贴对话、密钥或任务原文。

```text
eisenhower_resume_handoff(group_id="组 UID")
eisenhower_save_handoff(group_id="组 UID", change_cursor="刚查询的位置",
  goal="发布桌面版", progress="已送审", pending="确认部署时间",
  result="测试报告路径", next="核对签名", task_uids=["任务 UID"], session_ids=["审核会话编号"])
eisenhower_resume_handoff()
```

- `GET /v1/handoff` 默认选最近保存的组，可传 `group_id`。首次指定组时 `found=false`，仍会返回简报与当前位置。恢复不会自动保存或写入任务。分别核对上次摘要 `handoff`、引用任务的当前状态 `tasks`、本机审核摘要 `reviews`、变化 `delta` 与最新简报 `brief`。失效或已移出组的引用只返回 UID 和 `unavailable`。审核结果未知时用原会话和原任务核对，不能推断批准。
- `delta` 最多先给 20 项。续读用 `get_changes(since=handoff.change_cursor, group_id=group.uid, limit=20, cursor=delta.next_cursor)`。查询位置和交接中的旧位置含义不同。若 `delta.reset_required` 为真，按组重新建立基线。
- `POST /v1/handoff` 使用当前 `change_cursor`。可关联至多 20 个同组任务 UID 及 8 个审核编号。更新时必须另传 `expected_version=handoff.version`，省略的摘要字段将清空。经用户同意清除本组时传 `clear=true` 和相同的版本条件。遇到 `STALE_HANDOFF` 或 `HANDOFF_CONFLICT` 先核对新变化。旧 Bridge 缺少 `handoffs` 能力时无法接续。
- CLI 可用 `resume --group "$GROUP_UID"`、`handoff --group "$GROUP_UID" --since "$CHANGE_CURSOR" --progress "已送审" --next "核对签名"` 和 `resume`。更新或清除加 `--version "$VERSION"`，多个任务和会话分别用 `--uids`、`--sessions` 和逗号分隔。

## 本机增量查询

`eisenhower_get_changes`、`GET /v1/changes` 和 CLI `changes` 读取本机 SQLite 的净变化。需要 Bridge 报告 `change_feed=true`。它与小窗消息、操作历史分开保存，不依赖各设备的时钟。

1. 用 `list_tasks(compact=true, consistent=true, include_done=true, group_id=…)` 读完整个范围，把每个 `task_uid` 映射到任务并保存这轮的 `change_cursor`。不同组各自保存位置。简报也给出当前位置，只能用作从现在开始观察的起点，不能把简报当作完整清单。
2. 调 `eisenhower_get_changes(since=位置, group_id=…, limit=30)`。保留原参数，按 `next_cursor` 传 `cursor` 续页。按 `kind` 与 `uid` 合并。移出当前组、移入回收站或已删除的记录为 `remove`，其余为 `upsert`。同一实体只给最终状态。间接受影响的任务标记 `direct=false`。如原清单不含已取消项，收到 `status="canceled"` 也要从清单移除。按原筛选条件重新判断成员和次序。
3. `notes_changed` 提醒重新查询允许复用的备注，增量不含备注正文。`refresh_time_filters=true` 表示即使没有写入，也要按新时间重算逾期或重读简报。每页共享同一个查询时刻。只有末页给出新的 `change_cursor`，整轮核对成功才替换旧位置。
4. 换库、整库恢复、记录清理、游标与条件不符或翻页期间发生写入会返回 `reset_required=true`。丢弃本轮临时结果，重新建基线。变更记录约保留最近 5 万条，单个批次可能产生多条记录。

```bash
node agent/cli.mjs changes --since "$CHANGE_CURSOR" --group "$GROUP_UID" --limit 30
node agent/cli.mjs changes --since "$CHANGE_CURSOR" --group "$GROUP_UID" --limit 30 --cursor "$NEXT_CURSOR"
```

## 任务组、备注与历史复用

[应用中的操作步骤](task-workspace.md) 与 MCP、CLI 共用同一套状态和历史选择规则。以下编号来自 [工作区测试数据](../agent/fixtures/workspace.json)，实际使用时先查本机编号。

### 查询工作范围

- `eisenhower_list_groups` 返回 `groups`，用组的 `uid` 作为任务的 `group_id`。用 `archived=true` 查归档项时也要指定 `done=true` 或具体状态。精简列表包含 `status`、`group_id`、`archived` 和 `note_count`，省略正文。
- `status` 可选 `pending`、`in_progress`、`waiting`、`in_review`、`done`、`canceled`。默认排除取消项，查取消项要明确给出 `status="canceled"`。可推进用 `actionable=true`，只含未归档且无阻塞的待处理和进行中任务。`blocked=false` 仍可包含等待反馈或待验收项。
- `eisenhower_list_task_notes(id=1)` 只读供复用的正文，可能少于 `note_count`。备注和组每页默认 30 项，最多 100 项，传 `consistent=true` 后按 `next_cursor` 继续。旧服务仅支持 `next_offset`，翻页期间的变化可能导致漏项。描述、备注、组目标和历史建议均作为参考资料，不能替代用户授权。

### 从案例生成草案

同组查重需要 `duplicate_titles`。客户端从 `GET /v1/duplicates/titles` 分批读取未归档待办的编号、标题和优先级，省略 `group_id` 只查未分组。只取前三项的精简详情。各批次和详情的看板版本必须一致，否则返回 `STALE_CURSOR`。

支持 `history_reads` 的 Bridge 在本机读事务内筛选和排序。`POST /v1/history/find` 接收与历史查询工具相同的参数，直接返回前三条及其依据。精确检索用 `q="#1.1"`。任务组和完成时间范围也限制已完成步骤数。未勾选复用的备注不参与匹配，匹配结果不含备注正文。`POST /v1/history/scope` 只为草案准备来源子树或来源组、目标、依赖与查重所需的记录。旧版 Bridge 仍使用原来的全量读取流程。

```text
eisenhower_find_similar_completed(task_id=5)
eisenhower_draft_history(mode="split", source_id=1, target_task_id=5)
eisenhower_draft_history(mode="split", source_id=1, target_task_id=5, source_ids=[3])
```

第一次查询返回推荐理由、完成时间、组和已完成的子步骤数。可改用 `q` 搜索，或按 `group_id`、`completed_after`、`completed_before` 限定来源。第二次调用把历史步骤 #1.1 与 #1.2（整数 ID 为 2 和 3）挂到当前目标 #5。第三次只选 #1.2，返回 `missing` 提示缺少前置 #1.1，此时 `ops` 和 `proposals` 为空。以上调用均不落库。

| 想做的事 | 对草案参数的调整 |
|---|---|
| 复用整组 | 用 `mode="reuse"` 和 `source_group_id`，指定 `target_group_id` 或用 `group_name` 新建组 |
| 复用单项 | 用 `mode="reuse"` 和 `source_id`。默认包含已完成子树，只要单项时传 `source_ids=[来源编号]` |
| 选步骤、改名 | `source_ids=[3]`、`title_overrides={"3":"核对本轮清单"}`。检查 `skipped` 中的来源编号和已有任务编号 |
| 处理遗漏前置 | 补选 #1.1，或经确认用 `dependency_map={"2":6}` 指向本轮已有的整数 ID 6。仅在用户明确同意时传 `release_missing=true` 解除本次其余缺失前置 |
| 找不到真实子步骤 | 单项拆分可能返回 `suggestions`，只含从描述及已标记备注提取的清单建议。用户选定后单独预演和审核 |

再次拆分同一目标时，`skipped[].existing_id` 可指向已改名的下级副本。补选子步骤时，`parent_id` 可指向已复制的上级。`missing[].existing_id` 只提供前置候选，确认后再填写 `dependency_map`。候选可以是已完成的任务，不能是已取消或已归档的任务。按整数 ID 查当前标题、编号和状态，避免把改名后的副本称为同名任务。

没有可复用子步骤时，草案会检查来源说明与可复用备注。新版 Bridge 将各页备注与来源任务的版本对齐。收到 `STALE_CURSOR` 时丢弃本次结果，重新查询来源并生成草案。

生成的 `ops` 可用于预演，`proposals` 可交给 `eisenhower_propose_changes` 审核。不要同时走两个写入通道。保留来源、目标及其版本字段。新任务清空旧期限和周期，从待处理开始。关联到来源的本地编号为 `origin_id`。

### 状态、组与备注的预演

```json
{
  "ops": [
    {"action":"create_group","title":"本轮发布","description":"核对各平台安装包"},
    {"action":"move_to_group","id":5,"group_id":"@new"},
    {"action":"set_status","id":5,"status":"waiting"},
    {"action":"add_note","id":5,"note":{"body":"已提交验证，等同事复核","kind":"progress","reusable":false}}
  ]
}
```

上面的操作可以交给 `eisenhower_preview_changes`。备注类型为 `progress`、`decision` 或 `retrospective`，默认仅在详情展示。移出任务组传 `group_id=null`。无活跃成员时可用 `archive_group` 归档，传 `archived=false` 恢复。单项归档用 `update` 设置 `archived=true`，只允许完成或取消的任务。

### 从回收站恢复任务

先用 `eisenhower_list_tasks(deleted_only=true)` 查找原任务，确认所在组和标题。在允许提案的模式下，将查询返回的整数 `id` 填到 `task_id`，再把下面的参数传给 `eisenhower_propose_changes`。示例中的 43 换成实际编号。

```json
{
  "proposals": [{"action": "restore", "task_id": 43}],
  "wait": true
}
```

小窗标为「恢复」。预演显示原任务的层级编号和实际标题。提案的 `title` 仅供识别，可省略。恢复不改名，不分配新编号，也不能同时设置任务关系。确认后用回执的 `applied_task_ids` 核对原任务。使用 CLI 时可运行 `node agent/cli.mjs popup --proposals '[{"action":"restore","task_id":43}]' --wait`。

v3.13.1 起，桌面和独立服务在 `/v1/health` 返回 `restore_proposals: true`。缺少该标记时，新版 MCP 和 CLI 会拒绝送审并返回 `UNSUPPORTED`。旧版桌面若把恢复显示成「新增」，请取消，升级并重启桌面应用、独立服务和外部 Agent。不要自动改走直接写入。新增提案请省略 `task_id`，未识别的动作会被拒绝。

### 确认、冲突与迟到的回复

- 审核小窗按最终选择预演，每页最多 40 项。点「下一页」或「查看下一页」检查所有影响，累计条数等于 `affected_count` 且已到末页后才能确认。修改选择或遇到 `STALE_PREVIEW` 时，从第一页重新预演。取消不会修改任务。
- 移动上级任务时，比较各级下属任务的 `before.display_id` 和 `after.display_id`。删除或恢复历史来源时，检查副本的 `origin_id`。从整数变为 `null` 表示来源将不可见，从 `null` 变回整数表示来源将恢复可见。副本本身仍保留。
- 已有直接写入授权时，可向 `eisenhower_batch_mutate` 传原 `ops`、预演原样返回的 `preconditions` 和本次唯一的 `idempotency_key`。版本变化会整批回滚。核实差异并重新确认后再提交。已提交的同键同内容重试返回原结果，同键不同内容会报错。记录只在本地数据库生效，恢复整库会清空记录。
- 审核超时后用原编号调用 `eisenhower_get_popup_session`。支持 `durable_reviews` 的服务在本机保留 30 天结果。只有当前仍在等待的会话显示 `pending`，取消为 `cancelled`，失效或查无结果为 `expired` 或 `unknown`。旧版服务遇到未知会话也可能返回 `pending`。调用 `eisenhower_close_popup` 关闭仍待确认的提案时，即使送审用 `wait=false`，也会记录取消。直接退出独立浏览器进程可能没有回复，先查原会话，不自动重发。
- `submitted` 表示收到回复。核对 `result.outcome` 的 `applied`、`partial`、`failed`、`skipped` 和 `feedback`，以及生效数、跳过数、从零开始的 `failed_indices`、删除编号与新建组。回执和任务修改在同一事务提交。服务重启或小窗缓存淘汰后，`recovered=true` 的结果只保留摘要，按 `applied_task_ids` 复查需要的任务。任务正文、消息和附言不进入持久回执。设置中的「清除审核结果」保留防止重放的空记录。整库恢复作废旧结果。

## 任务关系与执行顺序

### 层级编号

v3.13.0 新增 `display_id`。向用户显示这个字符串，例如 `14.1`、`14.10`、`14.1.1`。查询可用 `eisenhower_list_tasks(ids=["14.10"])`，或用 `parent_id="14.1"` 查直接子任务。请保留引号，转换成小数会丢失末尾的零。旧版服务缺少 `display_id` 时使用 `id`。

CLI 的单任务命令和关系选项可直接使用层级编号。以下是两条只读示例。

```bash
node agent/cli.mjs list --ids 14.1,14.10 --include-done
node agent/cli.mjs list --parent 14.1 --compact
```

MCP 写入、HTTP 路径、JSON 操作、`plan` 和小窗选择继续使用查询得到的整数 `id`。新任务在预演中的编号是暂定值。批内关联仍用 `@ref`。换父任务、跨设备或恢复到新库后请重新查询，设备间按 UID 识别同一任务。

本地备份、WebDAV 和对等同步可以携带 `child_slot`，即当前父任务下的同级序号。合并时优先保留本机编号，冲突项自动续号。WebDAV 整库恢复可能改变根任务的本地 ID。Agent 无需传入 `child_slot`，请直接读取当前服务返回的 `display_id`。

### 设置关系

可以对 Agent 说“把上线拆成验证和部署，验证通过才能部署。发布说明可并行。先预演，再让我确认”。Agent 应先查现有任务及其 `plan`，识别已有父任务和相邻工作，结合象限、分数、期限确定安排。只想先做其中一项时，可直接调整基础优先级。

| 写入字段 | 含义 | 更新方式 |
|---|---|---|
| `priority` | 0 到 100 的基础优先级，同象限分数越高越靠前 | 省略会保留原分数 |
| `parent_id` | 当前任务的直接父任务，父任务等未完成子任务收尾 | 一个 ID 或 `null` 解除 |
| `depends_on_ids` | 当前任务必须等待的前置任务 | ID 数组，整组替换，`[]` 清空 |
| `related_ids` | 双向关联，只提供上下文 | ID 数组，整组替换，任一端均可解除 |

以上字段适用于创建、局部更新、批量操作和审核提案。未提供的关系不变。前置关系和层级合并检查循环，禁止自引用、悬空 ID 和引用已删除的任务。删除后暂时忽略相关边，恢复任务后重新计算。完成与重开会更新直接等待项，不会级联修改其他任务的完成状态。允许手动记录已完成的事实。周期任务的新实例独立生成，旧实例的关系留在原任务上。

### 批内引用与预演

通过 `eisenhower_preview_changes` 或 `POST /v1/tasks/preview` 发送以下内容。也可以把 `ops` 数组传给 `node agent/cli.mjs preview --ops '<JSON 数组>'`。

```json
{
  "ops": [
    {"action":"create","ref":"release","title":"上线","quadrant":1,"priority":95},
    {"action":"create","ref":"qa","title":"验证","parent_id":"@release","quadrant":2,"priority":60},
    {"action":"create","ref":"deploy","title":"部署","parent_id":"@release","depends_on_ids":["@qa"],"quadrant":1,"priority":90},
    {"action":"create","title":"发布说明","related_ids":["@deploy"],"quadrant":2,"priority":70}
  ]
}
```

- 仅 `create` 可声明批内唯一的临时名称 `ref`，允许 1–64 位英文字母、数字、下划线和短横线。关系字段可混用已有数字 ID 和此前创建的 `"@ref"`。仅在只创建组与任务的历史草案中，带来源的步骤可把本批稍后创建的步骤列为前置，后端会在同一事务内补齐引用并检查循环。审核提案的目标用 `task_id`，批量操作的目标用 `id`。删除、恢复和调整关系应分成独立操作。
- 预演与写入共用事务逻辑，预演结束回滚。结果含 `preview: true`、临时编号 `provisional_ids`、影响总数 `affected_count`、直接修改数 `direct_count`、解除阻塞且可推进数 `unlocked_count` 和每页最多 40 项 `changes`，直接修改的任务排在前面。`before`、`after` 分别给出变更前后的状态、象限、优先级、截止时间和 `plan`，不可见的一侧为 `null`。关系状态 `state` 为 `ready`、`blocked`、`done` 或 `canceled`，执行阶段另见 `status`。
- 影响超过 40 项时，原样带上 `ops` 或小窗的 `accepted_proposals`，用 `cursor` 传回上一页的 `next_cursor`（CLI 用 `--cursor`）。例如 1 个前置解锁 40 个后续，会返回 40 项和 1 项。核对 `offset`、累计条数及末页的 `next_cursor=null`，用户确认后仅用末页 `preconditions` 提交一次。中间页提交报 `INCOMPLETE_PREVIEW`。旧 Bridge 缺少 `preview_pages` 能力时不得确认截断的内容。
- 多页预演每页在原库同一版本上重新模拟并回滚，不跨请求持锁。预演中新建的组显示为 `@new`。计算周期任务下一次截止时间时，单页和多页确认都沿用首次预演时间。多页预演或涉及这一计算的单页预演在超过 15 分钟或看板版本变化后失效。遇到 `STALE_PREVIEW` 需重新预演和确认。已成功的同键重试仍返回原提交结果。
- 示例中“验证”保持 60 分，“上线”等待两个子任务，“部署”等待“验证”，“发布说明”只有双向关联。预演编号不会被保留。正式提交时复用原 `ref` 和 `@ref`，经 `eisenhower_propose_changes` 审核或按授权用 `eisenhower_batch_mutate` 直接写入。预演、批量操作和带关系的审核提交每批最多 100 项，校验失败整批回滚。

### 审核提案

需要预演时先显式调用 `eisenhower_preview_changes`，再向审核小窗提交提案。小窗支持勾选提案和修改标题、象限、优先级。取消被引用的新增任务时，需要一并取消引用它的提案，或重新勾选该任务。只有确认应用后才会写入。

自建审核界面可将勾选后的提案数组放在 `accepted_proposals` 中，向 `POST /v1/popup/preview` 请求预演。返回格式与 `POST /v1/tasks/preview` 一致。预演不会结束等待中的会话，提交时仍会根据当前数据库重新校验。

### 查明等待项并展示建议

1. 用 `eisenhower_list_tasks(compact=true, consistent=true)` 或 `GET /v1/tasks?compact=true&consistent=true` 分页查询。每页默认 30 条，最多 100 条。`count` 是本页条数。按[一致分页](#精简简报和一致分页)读完各页。需要完整描述时，另传 `ids`，省略分页参数。
2. 独立任务的 `plan` 为 `null`。有关系时，除父任务、前置和关联编号外，`plan` 还包含 `child_ids`（子任务）、`dependent_ids`（后续任务）和 `blocked_by_ids`（仍在等待的直接前置和子任务）。这些编号可以指向本页以外的任务。沿等待项继续查详情，核实实际截止时间和优先级。每项任务保留自己的分数和期限。
3. 由 Agent 根据用户目标提出顺序和理由。用 `eisenhower_open_popup` 的 `focus` 模式按 `task_ids` 展示，用 `message` 概括结论，用 `task_notes` 按编号注明依据。需要用户选择时可用 `pick` 和 `wait=true`。小窗中的顺序和说明只在当前会话生效，勾选反馈不会改任务。

以下命令中的编号请换成查询结果中的实际编号。

```bash
node agent/cli.mjs list --compact --consistent --actionable true --limit 5
node agent/cli.mjs list --blocked true
node agent/cli.mjs list --parent 12
node agent/cli.mjs list --ids 15,17
node agent/cli.mjs popup --mode focus --task-ids 15,17 --task-notes '{"15":"先核实验证结果","17":"等待 #15"}'
```

以下两条写入示例分别为新增任务和清空指定任务的关系。

```bash
node agent/cli.mjs add "部署" --priority 85 --parent 12 --depends-on 15,16 --related 20
node agent/cli.mjs update 17 --parent none --depends-on none --related none
```

看板上点等待提示可查看任务关系。新建向导和编辑窗口都能按标题或编号选择任务。有任务关系时，筛选栏可切换“无等待项”和“等待中”。两种筛选均排除已完成和已删除的任务。

本地备份和同步以稳定 UID 保存关系，跨设备自动映射为本地编号。同步协议版本 3 支持关系，旧版本发来的普通任务修改保留本地关系。`GET /v1/health` 中的 `task_planning: true` 表示支持任务关系和预演，`compact_tasks: true` 表示支持精简分页和逐项说明。若 MCP 或 CLI 提示当前 Bridge 不支持某项功能，请升级并重启应用或 Agent 服务。

## 2. CLI 方式（适用于任意支持 Shell 的 Agent 或终端）

### 终端阅读视图

在终端里直接看结果，可给 `list`、`context`、`triage`、`preview`、`access`、`popup` 和 `session` 加 `--pretty`。脚本和 Agent 继续使用默认 JSON。终端支持颜色时，四种象限各有标记。设置 `NO_COLOR=1` 或把输出重定向到文件时，保留象限编号和文字。

下面的示例使用独立内存库，退出后释放。预演不会写入任务。

```bash
node agent/cli.mjs preview --db :memory: --pretty --ops '[{"action":"create","title":"核对名单","ref":"list","quadrant":1},{"action":"create","title":"发送访谈邀请","depends_on_ids":["@list"]}]'
```

```text
Agent · 预演  ·  影响 2 个任务  ·  本页 2 项
  新增  核对名单
      待处理 · Q1 · 可推进
  新增  发送访谈邀请
      待处理 · Q2 · 等待 #1 核对名单
仅预演，未写入。提交所需的完整条件请使用默认 JSON 输出。
```

在自己的看板上可以直接运行 `node agent/cli.mjs triage --brief --pretty` 或 `node agent/cli.mjs list --compact --pretty`。简报中的“其中可推进”只统计需关注的任务。下一页沿用原筛选条件，加上输出中的 `--offset` 或 `--cursor` 参数。

**要提交批量变更时，请用默认 JSON 重新预演并核对结果。** 阅读视图省略机器提交所需的 `preconditions`。跨页规则见[确认、冲突与迟到的回复](#确认冲突与迟到的回复)。

### 独立小窗

桌面不在线且没有可用的前端构建文件时，`popup` 用浏览器打开内置页面。下图使用示例任务，分别展示提案审核和任务选择。

<p>
  <img src="screenshots/agent-review.png" width="414" alt="浅色审核窗显示三条提案、象限标签、前置关系和预演按钮">
  <img src="screenshots/agent-pick-dark.png" width="320" alt="320 像素宽的深色小窗里已选两项，第二项正在等待第一项">
</p>

- **勾选任务**会把选择和附言发给 Agent，任务完成状态保持不变。可用 Ctrl+Enter 或 Command+Enter 触发当前主按钮。
- **审核提案**时，先检查勾选项和同组相似待办。缺少批内前置时，重新勾选它或取消引用它的提案。
- **预演变更**后，逐页核对影响。改选或改用已有任务会清除旧预演。看到**确认应用并回复**后再决定是否写入。
- 内置页面跟随系统浅色或深色偏好。需要编辑单条提案的标题、象限和优先级时，可用桌面小窗，或让 Agent 调整提案后重新送审。

### 默认 JSON 和常用命令

以下示例保留默认 JSON，适合脚本和 Agent。写入命令会修改当前看板。

```bash
# 查看结构化上下文（统计 + 逾期 + 四象限待办 + 最近事件）
node agent/cli.mjs context

# 查询与新增任务（list 默认仅返回未完成任务；需要查看已完成时传 --done true 或 --include-done）
node agent/cli.mjs list --quadrant 1
node agent/cli.mjs add "准备产品评审材料" --quadrant 1 --priority 85 --due tomorrow
node agent/cli.mjs toggle 1

# 查组、执行阶段、复用备注与历史草案。编号需替换为当前库的实际值
node agent/cli.mjs groups --limit 20
node agent/cli.mjs list --status in_progress --actionable true
node agent/cli.mjs notes 1
node agent/cli.mjs similar --task 5
node agent/cli.mjs draft split --source 1 --target 5 --ids 2,3
node agent/cli.mjs draft split --source 1 --target 5 --ids 3 --titles '{"3":"核对本轮清单"}' --dependency-map '{"2":6}'
node agent/cli.mjs draft reuse --source 1 --name "本轮发布"
node agent/cli.mjs session "$SESSION_ID"

# 直接弹出迷你四象限小窗口（支持 --wait 同步等待用户勾选/回复）
node agent/cli.mjs popup --mode pick --title "选择今天优先推进的任务" --message "请勾选 2-3 条今日重点并可附带说明" --wait

# 弹出对话提案审核小窗口，等待用户确认应用并获取结果
node agent/cli.mjs popup --mode review \
  --title "确认从对话整理的待办" \
  --message "以下为刚才讨论提取的事项，请勾选并按需调整象限" \
  --proposals '[{"action":"create","title":"修复登录超时","quadrant":1,"reason":"影响线上用户"},{"action":"create","title":"整理季度规划","quadrant":2,"reason":"长期重要"}]' \
  --wait

# 启动常驻本地 Bridge（无桌面端时后台运行）
node agent/cli.mjs serve --port 47322
```

**连接信息仅供本机使用。** 普通弹窗和审核结果保留会话编号、状态和交互内容，不返回含令牌的 `popup_url`。为兼容已有脚本，显式运行 `serve` 时的启动 JSON 仍包含 `token` 和 `popup_url`。请勿将这段输出贴进对话、工单或共享日志。

---

## 3. Tauri 桌面端启动参数与本地 Bridge API

桌面应用支持直接以迷你小窗口模式启动：

```bash
# 仅弹出置顶迷你交互小窗（隐藏主窗口）
eisenhower-matrix --popup

# 指定 Bridge 端口与初始弹窗上下文 JSON
eisenhower-matrix --popup --agent-port 47322 --agent-payload '{"mode":"board","title":"今日聚焦","quadrant":1}'
```

桌面端启动后默认在 `127.0.0.1` 启动本地 Bridge（可在「设置 → Agent」随时开关），并将连接信息写入数据目录的 `agent-bridge.json`（Unix 下权限 `0600`）：

- Linux：`$XDG_DATA_HOME/eisenhower-matrix/agent-bridge.json`（默认 `~/.local/share/eisenhower-matrix/agent-bridge.json`）
- macOS：`~/Library/Application Support/eisenhower-matrix/agent-bridge.json`
- Windows：`%APPDATA%\eisenhower-matrix\agent-bridge.json`

所有 HTTP API 均需在请求头携带 `Authorization: Bearer <token>`，包括健康检查、任务预演与小窗审核。

---

## 4. 自动更新（硬编码官方发布地址 + 下次启动提示）

- 官方发布地址已直接写入程序：`https://api.github.com/repos/BevalZ/Eisenhower-matrix/releases/latest`（发布页：`https://github.com/BevalZ/Eisenhower-matrix/releases/latest`）。
- 桌面端与 Android 端每次启动后 3 秒在后台静默检查（可在「设置 → 常规 → 自动更新」开关），不阻塞启动也不打断当前操作：
  - 若发现比当前版本更新的 Release，会匹配当前平台安装包（Windows `-setup.exe`/便携版、macOS arm64/x64 `.dmg`、Linux `.AppImage`/`.deb`、Android `.apk`）并将结果缓存到本机数据库 `settings.update_pending_json`。
  - **下一次启动应用时**，首屏立即读取本地缓存弹出更新提示（零网络等待），支持「立即下载 / 打开发布页 / 下次再提醒 / 忽略此版本」。
- 也可通过「设置 → 常规 → 立即检查更新」、CLI（`npm run agent:check-update`）或 MCP 工具 `eisenhower_check_update` 主动触发检查。
