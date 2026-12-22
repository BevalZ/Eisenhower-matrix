---
name: eisenhower-matrix
description: 使用 Eisenhower Matrix（四象限任务管理器）读取待办上下文、按重要性×紧急性分类拆解任务、弹出置顶迷你交互小窗口与用户双向协同、用自然语言动态配置决策模型（接口/端口/模型名/模型功能偏好/API Key），以及检查软件更新。每当用户提到任务清单、待办事项、四象限、优先级梳理、把对话整理成待办、弹出任务窗口、今日计划、配置/切换决策模型或检查 Eisenhower Matrix 更新时使用本技能。
---

# Eisenhower Matrix 四象限协同技能

本技能将 **Eisenhower Matrix** 软件能力完整绑定给 Agent，支持：
- 「读上下文 → 对话整理 → 弹迷你小窗口人机确认 → 回传结果继续对话」的闭环；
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
   - `eisenhower_get_context`：获取统计、逾期、四象限未完成待办与最近用户消息（推荐每次开始前先调用；默认 `include_done: false` 仅返回未完成项目）。
   - `eisenhower_list_tasks` / `eisenhower_get_stats`：按象限、完成状态、逾期或关键词精确查询（`eisenhower_list_tasks` 默认仅返回未完成任务；仅在用户提及/暗示已完成时传 `include_done: true` 或 `done: true`）。
   - `eisenhower_propose_changes`（核心）：把从对话整理的 `create` / `update` / `move` / `complete` / `delete` 提案推送到**置顶迷你小窗口**，让用户勾选与微调象限后一键落库并把最终结果与附言同步回传给 Agent（默认 `wait: true`）。
   - `eisenhower_open_popup`：弹出迷你小窗口支持 `board`（浏览/速记）、`focus`（聚焦指定象限或任务）、`pick`（让用户多选任务并附言回传给 Agent）、`review`（审核提案）。
   - `eisenhower_create_tasks` / `eisenhower_update_task` / `eisenhower_reorder_tasks` / `eisenhower_delete_task`：用户明确授权直接执行时，批量或单条修改数据。
   - `eisenhower_poll_events`：拉取用户在小窗口主动发给 Agent 的消息和历史提交。
   - `eisenhower_get_ai_config`：查看当前决策模型配置（协议、接口地址/端口、模型名、自然语言功能与偏好描述、Key 配置状态；绝不暴露明文 Key）。
   - `eisenhower_configure_ai_model`：通过自然语言直接写入/切换决策模型（支持 `openai` 兼容 / `anthropic` / `jevai` 三种协议，支持传 `port` 快捷指定本地端口或传完整 `base_url`、任意 `model`、自然语言描述的模型功能/决策偏好 `capabilities`、可选 `api_key` 以及 `test: true` 立即验证连通性）。
   - `eisenhower_classify_task`：使用当前配置的决策模型对任务进行重要性×紧急性评分。
   - `eisenhower_check_update`：检查 GitHub Releases 最新版本，并在下一次启动桌面端时自动提醒用户。
   - `eisenhower_binding_status`：查看当前软件在各 Agent 宿主上的 MCP / Skill 绑定状态。

2. **CLI 兜底（未挂载 MCP 时直接运行 Shell）**：
   - 优先使用已安装的 `~/.local/share/eisenhower-matrix/agent/cli.mjs`（macOS：`~/Library/Application Support/eisenhower-matrix/agent/cli.mjs`；Windows：`%APPDATA%\eisenhower-matrix\agent\cli.mjs`）或仓库内 `agent/cli.mjs`：
     - `node <cli.mjs> context`
     - `node <cli.mjs> list --quadrant 1`（默认仅输出未完成；需要看已完成时加 `--done true` 或 `--include-done`）
     - `node <cli.mjs> add "任务标题" --quadrant 1 --due tomorrow`
     - `node <cli.mjs> popup --mode pick --title "选择今日重点" --wait`
     - `node <cli.mjs> popup --mode review --title "确认待办" --proposals '[...]' --wait`
     - `node <cli.mjs> ai-config --provider openai --port 11434 --model qwen3:8b --capabilities "偏向工程交付" --test`
     - `node <cli.mjs> classify "明天上线前修复支付回调超时"`
     - `node <cli.mjs> check-update`

## 推荐交互 SOP

0. **查询与输出规范（默认仅输出未完成项目）**：
   - 当用户询问任务、项目、待办、工作进度或四象限列表时，**默认只查询并输出未完成项目**（不传 `include_done: true`、不传 `done: true`），回复中也不要罗列已完成项目。
   - **仅当用户明确提及或暗示（hint）需要查看已完成项目时**（例如提到“已完成”“做完了哪些”“归档/历史”“本周复盘/战果”“包括已完成的全部项目”等），才传 `include_done: true`（全部）或 `done: true`（仅已完成）并输出已完成项目。
1. **用自然语言配置或切换决策模型（禁止硬编码 JevAI）**：
   - 当用户说“把决策模型改成本地 11434 端口的 qwen3:8b”、“换成 DeepSeek 接口 `https://api.deepseek.com/v1`”、“换 Claude 决策模型”或“让模型更偏向研发稳定性和深度工作”时：
   - 直接解析用户口述中的**协议**（`openai` / `anthropic` / `jevai`，默认按接口或模型名推断）、**接口地址或本地端口**（`base_url` 或 `port`）、**模型名称**（`model`）、**模型功能与决策偏好说明**（`capabilities`）和可选 **API Key**，调用 `eisenhower_configure_ai_model`（必要时加 `test: true`）写入并反馈结果。
   - 不要在回复中明文回显用户提供的 API Key。
2. **从对话提取待办（默认走人机确认）**：
   - 先调用 `eisenhower_get_context` 避免重复建任务，并结合已有待办判断优先级。
   - 整理出结构化提案（每条写清 `title`、`quadrant`、`reason`，必要时给 `due_at`）。
   - 调用 `eisenhower_propose_changes(wait=true)` 弹出迷你小窗口，让用户勾选、改象限、写附言。
   - 收到返回的 `applied_tasks`、`rejected_count`、`note` 后，在对话中给出简洁总结并按用户附言继续推进。
3. **让用户从现有任务里挑焦点**：
   - 调用 `eisenhower_open_popup(mode="pick", title="选择当前推进的任务", message="请勾选要讨论或执行的任务并附带说明", wait=true)`。
   - 依据返回的 `selected_tasks` 和 `note` 立即制定执行计划或展开拆解。
4. **每日四象限梳理**：
   - 调用 `eisenhower_get_context` 查看逾期任务和 Q1/Q2 待办。
   - 给出精炼的今日 3 个核心聚焦建议，并用小窗口让用户一键微调或标记完成。
5. **安全与礼仪**：
   - 删除或批量改动已有任务前，优先用 `eisenhower_propose_changes` 经由小窗口让用户确认，除非用户明确指令直接执行。
   - 涉及时间或截止日期时，转换为 Unix 毫秒时间戳（`due_at`），不要猜测不存在的任务 ID。
