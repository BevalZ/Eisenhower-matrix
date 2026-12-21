---
name: eisenhower-matrix
description: 使用 Eisenhower Matrix（四象限任务管理器）读取待办上下文、按重要性×紧急性分类拆解任务、弹出置顶迷你交互小窗口与用户双向协同，以及检查软件更新。每当用户提到任务清单、待办事项、四象限、优先级梳理、把对话整理成待办、弹出任务窗口、今日计划或检查 Eisenhower Matrix 更新时使用本技能。
---

# Eisenhower Matrix 四象限协同技能

本技能将 **Eisenhower Matrix** 软件能力完整绑定给 Agent，支持「读上下文 → 对话整理 → 弹迷你小窗口人机确认 → 回传结果继续对话」的闭环。

## 四象限分类准则

| 象限 | 标签 | 评分阈值（0–4） | 策略 |
|---|---|---|---|
| `1` | 重要且紧急 | importance ≥ 2.5 且 urgency ≥ 2.5 | 立即做 |
| `2` | 重要不紧急 | importance ≥ 2.5 且 urgency < 2.5 | 计划做 |
| `3` | 紧急不重要 | importance < 2.5 且 urgency ≥ 2.5 | 委托或快做 |
| `4` | 不重要不紧急 | importance < 2.5 且 urgency < 2.5 | 删除或少做 |

## 调用通道（优先 MCP，无 MCP 自动降级 CLI）

1. **首选 MCP Server (`eisenhower-matrix`)**：
   - `eisenhower_get_context`：获取统计、逾期、四象限待办与最近用户消息（推荐每次开始前先调用）。
   - `eisenhower_list_tasks` / `eisenhower_get_stats`：按象限、完成状态、逾期或关键词精确查询。
   - `eisenhower_propose_changes`（核心）：把从对话整理的 `create` / `update` / `move` / `complete` / `delete` 提案推送到**置顶迷你小窗口**，让用户勾选与微调象限后一键落库并把最终结果与附言同步回传给 Agent（默认 `wait: true`）。
   - `eisenhower_open_popup`：弹出迷你小窗口支持 `board`（浏览/速记）、`focus`（聚焦指定象限或任务）、`pick`（让用户多选任务并附言回传给 Agent）、`review`（审核提案）。
   - `eisenhower_create_tasks` / `eisenhower_update_task` / `eisenhower_reorder_tasks` / `eisenhower_delete_task`：用户明确授权直接执行时，批量或单条修改数据。
   - `eisenhower_poll_events`：拉取用户在小窗口主动发给 Agent 的消息和历史提交。
   - `eisenhower_check_update`：检查 GitHub Releases 最新版本，并在下一次启动桌面端时自动提醒用户。
   - `eisenhower_binding_status`：查看当前软件在各 Agent 宿主上的 MCP / Skill 绑定状态。

2. **CLI 兜底（未挂载 MCP 时直接运行 Shell）**：
   - 优先使用已安装的 `~/.local/share/eisenhower-matrix/agent/cli.mjs`（macOS：`~/Library/Application Support/eisenhower-matrix/agent/cli.mjs`；Windows：`%APPDATA%\eisenhower-matrix\agent\cli.mjs`）或仓库内 `agent/cli.mjs`：
     - `node <cli.mjs> context`
     - `node <cli.mjs> list --quadrant 1 --done false`
     - `node <cli.mjs> add "任务标题" --quadrant 1 --due tomorrow`
     - `node <cli.mjs> popup --mode pick --title "选择今日重点" --wait`
     - `node <cli.mjs> popup --mode review --title "确认待办" --proposals '[...]' --wait`
     - `node <cli.mjs> check-update`

## 推荐交互 SOP

1. **从对话提取待办（默认走人机确认）**：
   - 先调用 `eisenhower_get_context` 避免重复建任务，并结合已有待办判断优先级。
   - 整理出结构化提案（每条写清 `title`、`quadrant`、`reason`，必要时给 `due_at`）。
   - 调用 `eisenhower_propose_changes(wait=true)` 弹出迷你小窗口，让用户勾选、改象限、写附言。
   - 收到返回的 `applied_tasks`、`rejected_count`、`note` 后，在对话中给出简洁总结并按用户附言继续推进。
2. **让用户从现有任务里挑焦点**：
   - 调用 `eisenhower_open_popup(mode="pick", title="选择当前推进的任务", message="请勾选要讨论或执行的任务并附带说明", wait=true)`。
   - 依据返回的 `selected_tasks` 和 `note` 立即制定执行计划或展开拆解。
3. **每日四象限梳理**：
   - 调用 `eisenhower_get_context` 查看逾期任务和 Q1/Q2 待办。
   - 给出精炼的今日 3 个核心聚焦建议，并用小窗口让用户一键微调或标记完成。
4. **安全与礼仪**：
   - 删除或批量改动已有任务前，优先用 `eisenhower_propose_changes` 经由小窗口让用户确认，除非用户明确指令直接执行。
   - 涉及时间或截止日期时，转换为 Unix 毫秒时间戳（`due_at`），不要猜测不存在的任务 ID。
