# Eisenhower Matrix — Agent 一键安装与接入指南

> **给 AI Agent（Claude Code / Codex / Cursor / OpenClaw 等）的说明**：
> 你正在阅读的是 **Eisenhower Matrix（四象限任务管理器，Agent 友好版）** 的自动化安装与接入说明书。
> 请**严格按本文「执行步骤」逐项完成安装、构建、MCP 与 Skill 全局绑定及自检**，完成后用简明中文向用户输出安装报告和使用示例。

---

## 0. 基本信息

- 仓库地址：`https://github.com/BevalZ/Eisenhower-matrix.git`
- 官方发布页：`https://github.com/BevalZ/Eisenhower-matrix/releases/latest`
- 运行依赖：`git`、`Node.js >= 22`（独立模式依赖内置 `node:sqlite`，无需额外编译原生模块）
- 核心能力：
  - **MCP Server**：`agent/mcp-server.mjs`（提供读写四象限、弹出置顶迷你交互小窗、人机提案审核、更新检查等工具）
  - **Agent Skill**：`agent/skill/SKILL.md`（教会 Agent 四象限分级规则、人机协同弹窗 SOP）
  - **自动更新**：内置官方发布地址，桌面端/Android 启动后后台静默检查并在**下一次启动时提醒**

---

## 1. 执行步骤（供 Agent 自动运行）

### 步骤 1：检查运行环境

1. 执行 `git --version` 和 `node -v`。
2. 确认 Node.js 主版本 `>= 22`。如果低于 22，停止安装并告知用户升级到 Node 22+（如 `nvm install 22`、`fnm install 22` 或官网安装包）。
3. 确定安装目录：
   - 如果当前工作目录已经是本仓库（存在 `agent/bind.mjs`），直接使用当前目录。
   - 否则默认安装到：
     - Linux / macOS：`~/tools/Eisenhower-matrix`
     - Windows：`%USERPROFILE%\tools\Eisenhower-matrix`

### 步骤 2：拉取 / 更新代码并构建前端资源

```bash
# 若目录不存在则克隆主分支 main
git clone https://github.com/BevalZ/Eisenhower-matrix.git <安装目录>
cd <安装目录>

# 若目录已存在，则执行增量更新
git pull --ff-only
```

安装依赖并构建静态小窗资源（确保即使没有打开桌面端，也能通过内置 Standalone 服务弹出迷你交互窗）：

```bash
npm install
npm run build
```

### 步骤 2.5：依据当前终端平台自动拉取桌面客户端（Linux / Windows / macOS）

运行以下命令识别当前终端系统与架构，并自动从官方 GitHub Releases 拉取对应平台的桌面端安装包（已内置平台路由规则）：

```bash
# 1) 识别当前终端 OS / 架构 / WSL 状态与推荐安装包格式
node agent/cli.mjs platform

# 2) 按当前终端自动下载对应平台的桌面客户端到 ./downloads
node agent/cli.mjs fetch-app --dest ./downloads
```

各终端对应的拉取与安装指引：
- **Linux 终端**（`x86_64`）：默认拉取 `.AppImage` 并自动赋予可执行权限（`chmod +x`）；如需 `.deb` 可传 `--prefer deb` 后执行 `sudo dpkg -i ./downloads/*.deb`。
  - 若当前在 **WSL** 中（`platform` 输出 `is_wsl: true`），建议执行 `node agent/cli.mjs fetch-app --platform windows --prefer portable --dest ./downloads` 拉取 Windows 客户端。
- **Windows 终端（PowerShell / CMD / Git Bash）**：默认拉取 `-setup.exe` 安装包；如需免安装便携版可传 `--prefer portable` 拉取 `*_portable.exe`。
- **macOS 终端（Apple Silicon `arm64` / Intel `x64`）**：自动按 CPU 架构匹配 `aarch64.dmg` 或 `x64.dmg`，下载后执行 `hdiutil attach ./downloads/*.dmg` 并将 `Eisenhower Matrix.app` 拖入 `/Applications`。
- 如需先预览将拉取的包名和链接而不实际下载，可加 `--dry-run`。
- 如果遇到网络限制或最新 Release 尚未发布对应包，可跳过桌面端下载，直接继续后续步骤（Node 22 独立模式同样可用）。

### 步骤 3：一键全局绑定到 MCP 与 Skill（非破坏性合并）

执行以下命令将本软件全局绑定到已安装的 Agent 宿主（会自动保留用户原有的其他 `mcpServers` 配置，不会覆盖）：

```bash
node agent/cli.mjs bind --target all
```

- 如果步骤 2.5 已拉取/安装桌面客户端，请把可执行文件路径写入绑定（`EISENHOWER_APP_BIN`），使 MCP 自动唤起原生置顶小窗：
  - Linux：`--app-bin "<下载的 .AppImage 或 /usr/bin/eisenhower-matrix>"`
  - Windows：`--app-bin "<安装路径或 portable.exe 路径>"`
  - macOS：`--app-bin "/Applications/Eisenhower Matrix.app/Contents/MacOS/eisenhower-matrix"`
  ```bash
  node agent/cli.mjs bind --target all --app-bin "<桌面端可执行文件路径>"
  ```
- 如果用户只需绑定特定宿主，可将 `--target` 设为：`claude-code`、`claude-code-mcp`、`claude-skill`、`codex-skill`、`cursor-mcp`、`claude-desktop-mcp`、`mcp` 或 `skill`。

该命令会写入以下路径：
- Claude Code MCP：`~/.claude.json`（在 `mcpServers` 中写入 `eisenhower-matrix`）
- Claude Code Skill：`~/.claude/skills/eisenhower-matrix/SKILL.md`
- Codex / Agent Skill：`~/.codex/skills/eisenhower-matrix/SKILL.md`
- Cursor MCP：`~/.cursor/mcp.json`
- Claude Desktop MCP：
  - macOS：`~/Library/Application Support/Claude/claude_desktop_config.json`
  - Windows：`%APPDATA%\Claude\claude_desktop_config.json`
  - Linux：`~/.config/Claude/claude_desktop_config.json`

### 步骤 4：自检与最新版本检查

依次执行以下 4 条命令验证安装完整可用：

```bash
# 1) 查看绑定状态（确认相关宿主 bound 为 true）
node agent/cli.mjs binding-status

# 2) 运行 Agent 自动化测试（SQLite、Bearer 鉴权、MCP JSON-RPC、提案弹窗回传、绑定/解绑）
npm run test:agent

# 3) 验证读取任务上下文
node agent/cli.mjs context

# 4) 检查官方发布页是否有最新桌面/移动端安装包（遇网络或限流时如实说明即可，不阻断安装）
node agent/cli.mjs check-update
```

---

## 2. 安装完成后请向用户汇报

请用简洁中文向用户输出：

1. **安装结果**：安装路径、Node 版本、当前版本、自动化测试结果。
2. **绑定清单**：哪些宿主的 MCP 和 Skill 已经 `bound: true`，并明确提醒用户**重启一次 Agent 客户端（Claude Code / Cursor / Claude Desktop）**让新注册的 MCP 工具生效。
3. **桌面客户端（可选）**：如果 `check-update` 返回了适合当前系统的安装包下载链接，一并贴给用户（桌面端打开后可在「设置 → Agent」管理本地 Bridge 与绑定，并支持后台自动检查更新、下一次启动时提醒）。
4. **立刻可用的使用示例**（列出 3 句用户可直接对 Agent 说的话）。

---

## 3. 给用户的使用说明

### 常用对话指令（重启客户端生效后直接说）

- **梳理今日重点**
  > 「帮我看看四象限里现在有哪些重要且紧急或逾期的任务，给出今天优先顺序。」
- **从对话提取待办并弹出置顶小窗确认（推荐）**
  > 「把我们刚才讨论的事情按四象限拆成待办，弹出小窗口让我勾选微调一下。」
  （小窗会置顶弹出，支持勾选/取消提案、微调象限、写补充说明，点击提交后结果会直接回到当前对话）
- **弹出迷你看板挑任务 / 打卡**
  > 「弹出四象限小窗口让我挑 2 个今天要推进的任务，选完帮我拆解步骤。」
- **检查软件更新与绑定状态**
  > 「检查一下 Eisenhower Matrix 有没有新版本，顺便看看 MCP 和 Skill 绑定状态。」

### 常用维护与终端一键升级命令

```bash
# 终端一键原地升级（自动拉取最新代码、构建、按当前终端下载最新安装包并刷新 MCP/Skill 绑定）
npm run agent:upgrade
# Windows 如需直接安装免安装便携版：
node agent/cli.mjs upgrade --prefer portable
# Linux 如需拉取 .deb：
node agent/cli.mjs upgrade --prefer deb

# 重新同步绑定
npm run agent:bind

# 解除全部绑定（保留其他 MCP 配置）
npm run agent:unbind

# 查看绑定状态
node agent/cli.mjs binding-status

# 检查官方发布页最新版本
npm run agent:check-update
```

详细协议、MCP 工具列表与本地 HTTP Bridge API 见 [`docs/agent-integration.md`](./docs/agent-integration.md)。
