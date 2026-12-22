# Agent 友好模式与接入指南

Eisenhower Matrix 现已升级为 **Agent 友好型四象限任务管理器**，支持：

1. **在 Agent 中直接启动并弹出迷你交互小窗口**（`agent-popup` 置顶小窗，支持列表/2×2 紧凑四象限、提案审核、任务勾选与附言回复）
2. **根据 Agent 对话上下文进行双向数据交互**（Agent 读写任务/统计/上下文快照，或将从对话整理出的提案推送到小窗口让用户勾选微调，结果实时回传给 Agent）
3. **双引擎无缝运行**：
   - **桌面端运行中**：自动通过本地回环 Bridge（`127.0.0.1` + 随机 Bearer Token，发现文件 `agent-bridge.json`）直连 Tauri 原生 `agent-popup` 窗口，实时联动主窗口。
   - **桌面端未启动 / 纯终端环境**：自动回退到内置零依赖 Standalone 服务（Node 22 内置 `node:sqlite` 直接读写同一份 `tasks.db`），并通过浏览器 `--app` 模式弹出同样界面的独立无地址栏小窗口。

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

### 可用 MCP Tools

| 工具名 | 作用 |
|---|---|
| `eisenhower_get_context` | 获取面向 LLM 优化的实时四象限上下文（统计、逾期、各象限未完成待办、最近用户消息；默认不含已完成项） |
| `eisenhower_list_tasks` | 按 `quadrant`、`done`、`include_done`、`overdue`、`q`、`ids`、`limit` 筛选任务（默认仅返回未完成任务，除非用户明确提及/暗示查看已完成项） |
| `eisenhower_create_tasks` | 批量创建任务（可给 `quadrant` 或 `importance_score` + `urgency_score` 自动计算象限与优先级） |
| `eisenhower_update_task` | 局部更新标题、描述、象限、优先级、截止时间（`null` 清除）或完成状态 |
| `eisenhower_delete_task` | 删除任务（软删除，可在桌面端撤销） |
| `eisenhower_reorder_tasks` | 批量移动任务到指定象限与优先级 |
| `eisenhower_get_stats` | 获取完成率、各象限统计、近 7 天完成趋势与逾期数 |
| `eisenhower_open_popup` | **直接弹出迷你交互小窗口**（支持 `board`/`focus`/`pick`/`review`，`wait: true` 可同步等待用户操作并返回结果） |
| `eisenhower_propose_changes` | **对话提案人机协同**：将 Agent 整理的新增/修改/移动/完成/删除提案弹到小窗口让用户勾选微调，确认后自动入库并把最终结果与用户附言返给 Agent |
| `eisenhower_poll_events` | 拉取用户在小窗口主动发给 Agent 的消息、选中的任务和历史提交事件 |
| `eisenhower_close_popup` | 关闭/隐藏迷你小窗口 |
| `eisenhower_check_update` | 直接检查官方 GitHub Releases 最新版本，发现更新时自动写入缓存供下次启动提示 |
| `eisenhower_binding_status` | 查看本软件在 Claude Code / Codex / Cursor / Claude Desktop 中的 MCP 与 Skill 绑定状态 |
| `eisenhower_get_ai_config` | 查看当前决策模型协议、接口地址/端口、模型名、自然语言功能与偏好描述及 Key 状态（不暴露明文 Key） |
| `eisenhower_configure_ai_model` | **自然语言配置决策模型**：支持 `openai` 兼容 / `anthropic` / `jevai` 三协议，传 `port` 或 `base_url`、`model`、`capabilities`（模型功能与决策偏好）、可选 `api_key` 与 `test: true` 连通性测试 |
| `eisenhower_classify_task` | 调用当前已配置的决策模型对任务进行重要性×紧急性评分并返回象限建议 |

### 一键绑定到 MCP 与 Skill（全局复用）

软件内置了标准 Agent Skill（`agent/skill/SKILL.md` 及仓库级 `.claude/skills/eisenhower-matrix/SKILL.md`），并在桌面端构建时把全部 `agent/*.mjs` 与 `SKILL.md` 直接打包进安装包，运行后自动释放到 `<data_dir>/agent/`。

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

## 4. 自动更新（硬编码官方发布地址 + 下次启动提示）

- 官方发布地址已直接写入程序：`https://api.github.com/repos/BevalZ/Eisenhower-matrix/releases/latest`（发布页：`https://github.com/BevalZ/Eisenhower-matrix/releases/latest`）。
- 桌面端与 Android 端每次启动后 3 秒在后台静默检查（可在「设置 → 常规 → 自动更新」开关），不阻塞启动也不打断当前操作：
  - 若发现比当前版本更新的 Release，会匹配当前平台安装包（Windows `-setup.exe`/便携版、macOS arm64/x64 `.dmg`、Linux `.AppImage`/`.deb`、Android `.apk`）并将结果缓存到本机数据库 `settings.update_pending_json`。
  - **下一次启动应用时**，首屏立即读取本地缓存弹出更新提示（零网络等待），支持「立即下载 / 打开发布页 / 下次再提醒 / 忽略此版本」。
- 也可通过「设置 → 常规 → 立即检查更新」、CLI（`npm run agent:check-update`）或 MCP 工具 `eisenhower_check_update` 主动触发检查。

### 可用 MCP Resources & Prompts

- Resources：`eisenhower://context`、`eisenhower://tasks`、`eisenhower://stats`
- Prompts：`daily-triage`（每日四象限梳理 + 弹窗确认）、`capture-from-chat`（从对话提取待办并弹出审核窗）

---

## 2. CLI 方式（适用于任意支持 Shell 的 Agent 或终端）

所有子命令输出均为标准 JSON，便于脚本与 Agent 解析：

```bash
# 查看结构化上下文（统计 + 逾期 + 四象限待办 + 最近事件）
node agent/cli.mjs context

# 查询与新增任务（list 默认仅返回未完成任务；需要查看已完成时传 --done true 或 --include-done）
node agent/cli.mjs list --quadrant 1
node agent/cli.mjs add "准备产品评审材料" --quadrant 1 --priority 85 --due tomorrow
node agent/cli.mjs toggle 1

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

所有 HTTP API（`/v1/health`, `/v1/context`, `/v1/tasks`, `/v1/stats`, `/v1/popup`, `/v1/popup/state`, `/v1/popup/submit`, `/v1/popup/close`, `/v1/events`）均需在请求头携带 `Authorization: Bearer <token>`。
