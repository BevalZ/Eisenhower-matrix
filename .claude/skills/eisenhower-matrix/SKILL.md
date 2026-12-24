---
name: eisenhower-matrix
description: 使用 Eisenhower Matrix（四象限任务管理器）读取待办上下文、多维度筛选与深度效率统计复盘、学习用户分类偏好、弹出置顶迷你交互小窗口与用户双向协同、管理周期性任务与回收站恢复、用自然语言动态配置决策模型（接口/端口/模型名/模型功能偏好/API Key），以及检查软件更新。每当用户提到任务清单、待办事项、四象限、优先级梳理、周报/月报/效率复盘、积压任务清理、把对话整理成待办、弹出任务窗口、今日计划、配置/切换决策模型或检查 Eisenhower Matrix 更新时使用本技能。
---

# Eisenhower Matrix 四象限协同技能

本技能将 **Eisenhower Matrix** 软件能力完整绑定给 Agent，支持：
- 「读上下文与深度分析 → 对话整理 → 弹迷你小窗口人机确认 → 回传结果继续对话」的闭环；
- 「多维切片查询 + 自定义窗口统计（环比/周期耗时/按时率/Streak/星期分布/长期积压/学习画像）」的数据分析能力；
- 「自然语言动态配置决策模型（任意接口/本地端口/模型名/模型功能与决策偏好）」的无硬编码扩展能力。

## 四象限分类准则

| 象限 | 标签 | 评分阈值（0–4） | 策略 |
|---|---|---|---|
| `1` | 重要且紧急 | importance ≥ 2.5 且 urgency ≥ 2.5 | 立即做 |
| `2` | 重要不紧急 | importance ≥ 2.5 且 urgency < 2.5 | 计划做 |
| `3` | 紧急不重要 | importance < 2.5 且 urgency ≥ 2.5 | 委托或快做 |
| `4` | 不重要不紧急 | importance < 2.5 且 urgency < 2.5 | 删除或少做 |

## 调用通道（优先 MCP，无 MCP 自动降级 CLI）

1. **首选 MCP Server (`eisenhower-matrix`)**：
   - `eisenhower_get_digest`（低 Token 摘要首选）：一次调用获取浓缩日报（`period="daily"`）或周报（`period="weekly"`），包含关键指标与环比、Top 5 焦点、已完成战果、积压与拖延风险（`risk_watch`）、Top 8 `#标签` 投入分布和学习画像。早晚报、周报和定时汇总优先用它。
   - `eisenhower_get_context`：获取统计、逾期、四象限未完成待办、用户学习画像摘要（`learning`）与最近用户消息（推荐交互前调用；默认 `include_done: false` 仅返回未完成项目）。
   - `eisenhower_get_triage`：获取「今日聚焦」摘要（已逾期、今日截止、建议升级象限 Q2→Q1 / Q4→Q3、Q1 Top 5 焦点）。
   - `eisenhower_get_analytics`（深度统计与行为洞察）：按自定义 `days`（1–365，默认 30）与 `stale_days`（默认 7）返回新增/完成/净积压变化与上一周期环比、逐日序列（`daily_series`）、周期耗时均值/中位数及各象限耗时、按 `#标签`/项目维度分布（`by_tag`）、按时完成率、当前/历史最长连续完成天数（`streak`）、周一至周日高产分布（`weekday_completed`）、周期性任务统计、隐形行为洞察（窗口内延期次数 `postpone_events_in_window`、Q2→Q1 救火升级次数 `q2_to_q1_escalations_in_window`、返工重开次数 `reopen_events_in_window`、拖延黑洞任务 `procrastination_tasks` Top 15）、长期积压（`stale_tasks` Top 20）与回收站计数。
   - `eisenhower_get_task_history`：查询单条任务的行为轨迹（延期、跨象限移动、返工重开），定位反复拖延原因。
   - `eisenhower_get_learning_stats`：获取用户的分类纠偏学习画像（总纠偏次数、命中率、重要性/紧急性偏差及最近 10 条纠偏明细），用于对齐个人优先级标准。
   - `eisenhower_list_tasks`：精确筛选与排序任务列表，支持 `quadrant`、`done`、`include_done`、`overdue`、`has_due`、`recurring`、`tag` / `tags`、`due_after` / `due_before`、`due_within_hours`、`created_after` / `created_before`、`completed_after` / `completed_before`、`deleted_only`、`include_deleted`、`sort`（`priority` / `due_asc` / `created_desc` / `created_asc` / `completed_desc`）、`q`、`ids`、`limit`。默认仅返回未完成任务；按 `completed_after`/`completed_before` 复盘已完成任务时若省略 `done` 会自动查已完成项。
   - `eisenhower_get_stats`：轻量级基础统计（完成率、各象限分布、近 7 天趋势、逾期数）。
   - `eisenhower_propose_changes`（核心）：把从对话整理的 `create` / `update` / `move` / `complete` / `delete` 提案推送到**置顶迷你小窗口**，让用户勾选与微调象限后一键落库并把最终结果与附言同步回传给 Agent（默认 `wait: true`，支持 `recurrence`）。
   - `eisenhower_open_popup`：弹出迷你小窗口支持 `board`（浏览/速记）、`focus`（聚焦指定象限或任务）、`pick`（让用户多选任务并附言回传给 Agent）、`review`（审核提案）。
   - `eisenhower_batch_mutate`：在单次 SQLite 原子事务中批量执行最多 100 条混合操作（`create`/`update`/`move`/`complete`/`delete`/`restore`），用户明确授权批量整理时优先使用，省轮次且失败自动回滚。
   - `eisenhower_create_tasks` / `eisenhower_update_task` / `eisenhower_reorder_tasks` / `eisenhower_delete_task` / `eisenhower_restore_tasks`：用户明确授权直接执行时，创建/更新（支持 `recurrence` 与 `tags`）、排序、软删除或从回收站恢复任务。
   - `eisenhower_poll_events`：拉取用户在小窗口主动发给 Agent 的消息和历史提交。
   - `eisenhower_get_ai_config` / `eisenhower_configure_ai_model` / `eisenhower_classify_task`：查看/用自然语言配置决策模型（`openai` / `anthropic` / `jevai`、本地 `port` 或 `base_url`、`model`、`capabilities`、可选 `api_key`、`test: true`）或直接打分分类。
   - `eisenhower_check_update` / `eisenhower_binding_status`：检查 GitHub Releases 最新版本与各 Agent 宿主的 MCP / Skill 绑定状态。

2. **CLI 兜底（未挂载 MCP 时直接运行 Shell）**：
   - 优先使用已安装的 `~/.local/share/eisenhower-matrix/agent/cli.mjs`（macOS：`~/Library/Application Support/eisenhower-matrix/agent/cli.mjs`；Windows：`%APPDATA%\eisenhower-matrix\agent\cli.mjs`）或仓库内 `agent/cli.mjs`：
     - `node <cli.mjs> digest --period weekly` / `node <cli.mjs> context` / `node <cli.mjs> triage`
     - `node <cli.mjs> analytics --days 30 --stale-days 7`
     - `node <cli.mjs> history <id>` / `node <cli.mjs> learning`
     - `node <cli.mjs> list --quadrant 1 --tag 支付 --due-within-hours 48 --sort due_asc`（默认仅未完成；复盘已完成加 `--done true` 或 `--completed-after <ISO>`；查看回收站加 `--deleted`）
     - `node <cli.mjs> add "任务标题" --quadrant 1 --due tomorrow --recurrence weekly --tags 支付,核心`
     - `node <cli.mjs> batch --ops '[{"action":"complete","id":1},{"action":"move","id":2,"quadrant":1}]'`
     - `node <cli.mjs> restore 12 15`
     - `node <cli.mjs> popup --mode pick --title "选择今日重点" --wait`
     - `node <cli.mjs> popup --mode review --title "确认待办" --proposals '[...]' --wait`
     - `node <cli.mjs> ai-config --provider openai --port 11434 --model qwen3:8b --capabilities "偏向工程交付" --test`
     - `node <cli.mjs> classify "明天上线前修复支付回调超时"`
     - `node <cli.mjs> check-update`

## 推荐交互 SOP

0. **查询与输出规范（默认仅输出未完成项目）**：
   - 当用户询问任务、项目、待办、工作进度或四象限列表时，**默认只查询并输出未完成项目**（不传 `include_done: true`、不传 `done: true`），回复中也不要罗列已完成项目。
   - **仅当用户明确提及或暗示（hint）需要查看已完成项目时**（例如提到“已完成”“做完了哪些”“归档/历史”“本周复盘/周报/月报/战果”“包括已完成的全部项目”等），才传 `include_done: true`、`done: true`、`completed_after` 或调用 `eisenhower_get_analytics` 输出已完成数据与复盘。
1. **效率复盘与周报/月报（发挥深度统计优势）**：
   - 调用 `eisenhower_get_analytics(days=7|30|90)` + `eisenhower_get_learning_stats`（如需列出战果清单再配合 `eisenhower_list_tasks(completed_after=..., sort="completed_desc")`）。
   - 重点解读：新增 vs 完成与净积压变化（对比上一周期环比）、周期耗时均值/中位数、按时完成率、当前/最佳连续完成天数、周一至周日节奏峰谷、Q1/Q2 投入占比与长期积压任务（`stale_tasks`），给出 3 条具体可执行的优化动作。
2. **长期积压断舍离**：
   - 调用 `eisenhower_get_analytics(stale_days=7)` 查看超期未动任务，逐条建议降级象限、设定截止日期、拆解或删除，再通过 `eisenhower_propose_changes` 弹出审核窗让用户一键执行；若误删可用 `eisenhower_list_tasks(deleted_only=true)` + `eisenhower_restore_tasks` 找回。
3. **用自然语言配置或切换决策模型（禁止硬编码 JevAI）**：
   - 当用户说“把决策模型改成本地 11434 端口的 qwen3:8b”、“换成 DeepSeek 接口 `https://api.deepseek.com/v1`”、“换 Claude 决策模型”或“让模型更偏向研发稳定性和深度工作”时：
   - 直接解析用户口述中的**协议**（`openai` / `anthropic` / `jevai`，默认按接口或模型名推断）、**接口地址或本地端口**（`base_url` 或 `port`）、**模型名称**（`model`）、**模型功能与决策偏好说明**（`capabilities`）和可选 **API Key**，调用 `eisenhower_configure_ai_model`（必要时加 `test: true`）写入并反馈结果。
   - 不要在回复中明文回显用户提供的 API Key。
4. **从对话提取待办（默认走人机确认）**：
   - 先调用 `eisenhower_get_context` 避免重复建任务，并参考返回的 `learning` 偏差（`importance_bias` / `urgency_bias`）贴合用户标准判断优先级。
   - 整理出结构化提案（每条写清 `title`、`quadrant`、`reason`，必要时给 `due_at` 和 `recurrence`）。
   - 调用 `eisenhower_propose_changes(wait=true)` 弹出迷你小窗口，让用户勾选、改象限、写附言。
   - 收到返回的 `applied_tasks`、`rejected_count`、`note` 后，在对话中给出简洁总结并按用户附言继续推进。
5. **每日四象限梳理与选焦点**：
   - 调用 `eisenhower_get_triage` 与 `eisenhower_get_context` 查看逾期任务、今日截止、建议升级象限与 Q1/Q2 待办。
   - 给出精炼的今日 3 个核心聚焦建议，并用 `eisenhower_open_popup(mode="pick", wait=true)` 让用户勾选确认。
6. **安全与礼仪**：
   - 删除或批量改动已有任务前，优先用 `eisenhower_propose_changes` 经由小窗口让用户确认，除非用户明确指令直接执行。
   - 涉及时间或截止日期时，转换为 Unix 毫秒时间戳（`due_at`），不要猜测不存在的任务 ID。
