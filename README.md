# 四象限任务管理器

> 基于艾森豪威尔矩阵的 AI 驱动桌面任务管理工具

[![CI](https://github.com/BevalZ/Eisenhower-matrix/actions/workflows/ci.yml/badge.svg)](https://github.com/BevalZ/Eisenhower-matrix/actions)
[![Release](https://github.com/BevalZ/Eisenhower-matrix/actions/workflows/release.yml/badge.svg)](https://github.com/BevalZ/Eisenhower-matrix/releases)
[![Platforms](https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux-blue)](https://github.com/BevalZ/Eisenhower-matrix/releases)
[![Tauri](https://img.shields.io/badge/Tauri-2.0-FFC131?logo=tauri&logoColor=white)](https://tauri.app)
[![Vue](https://img.shields.io/badge/Vue-3-4FC08D?logo=vue.js&logoColor=white)](https://vuejs.org)
[![Rust](https://img.shields.io/badge/Rust-stable-000000?logo=rust&logoColor=white)](https://www.rust-lang.org)
[![License](https://img.shields.io/badge/license-MIT-green)](./LICENSE)

[界面预览](#界面预览) · [功能特性](#功能特性) · [与 Agent 协作](#与-agent-协作) · [Agent 一键安装](./AGENT_INSTALL.md) · [下载安装](#下载安装) · [快捷键](#快捷键) · [配置](#配置) · [从源码构建](#从源码构建)

> *"The key is not to prioritize what's on your schedule, but to schedule your priorities."*
> — Stephen Covey

---

## 界面预览

### 四象限看板

按「重要性 × 紧急性」组织任务，在同一视图中查看任务描述、截止时间、优先级和完成状态。支持浅色与深色主题。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/board-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="docs/screenshots/board-light.png">
  <img src="docs/screenshots/board-light.png" alt="四象限任务看板：左上计划做、右上立即做、左下删除或少做、右下委托或快做，展示示例任务及其完成状态" width="1200">
</picture>

查看原图：[浅色看板](docs/screenshots/board-light.png) · [深色看板](docs/screenshots/board-dark.png)

<details>
<summary><strong>数据统计：完成进度、象限分布与近 7 天趋势（点击展开）</strong></summary>

统计页汇总总任务数、已完成、待处理和完成率，并通过各象限进度与本周回顾，帮助判断时间是否花在了重要的事上。

![数据统计页：12 个示例任务、4 个已完成、33% 完成率，以及各象限进度和近 7 天完成趋势](docs/screenshots/statistics.png)

</details>

<details>
<summary><strong>任务创建向导：通过对话梳理重要性与截止时间（点击展开）</strong></summary>

先用一句话描述任务，再回答影响程度与完成时间，逐步明确任务优先级。

<p align="center">
  <img src="docs/screenshots/task-wizard.png" alt="任务创建向导：输入学习计划、选择影响程度，并通过快捷选项填写完成时间" width="500">
</p>

> 图中未配置 API Key，因此保留了提示信息；AI 自动分类需先[配置 JevAI API Key](#jevai-api-key)，未配置时仍可手动选择象限。

</details>

*以上截图使用示例任务数据，不包含真实任务或凭据。*

## 功能特性

**[桌面版 v3.15.0](https://github.com/BevalZ/Eisenhower-matrix/releases/tag/v3.15.0)** 修复了坚果云上传失败和 Mac 上无法解析 Tailscale 状态的问题。在「设置 → WebDAV」可查看同步进度、重试失败的同步或开启[自动同步](#webdav-同步)。

| 功能 | 说明 |
|------|------|
| 🤖 **AI 自动分类** | 对话式描述任务，JevAI 从重要性、紧急性两个维度评分，自动归入四象限并给出象限内优先级 |
| 🔗 **任务关系与执行顺序** | 支持父子任务、前置依赖和双向关联。子任务沿用父任务编号，例如 `14.1`、`14.2` 和 `14.1.1`。可用 `#14.1` 精确搜索。Agent 能预演变更对阻塞状态的影响。[使用示例](docs/agent-integration.md#任务关系与执行顺序) |
| 📊 **四象限看板** | 拖拽跨象限移动和同象限排序（落点预览、平滑让位、边缘自动滚动、Esc 取消）；支持键盘操作 |
| ✏️ **快速录入与编辑** | 象限标题栏「+」只填标题即可添加；任务可随时编辑；删除和清除已完成都能撤销 |
| 🌗 **双主题** | 浅色 / 深色一键切换，自动记忆偏好 |
| 📈 **数据统计** | 完成率、各象限分布、近 7 天完成趋势 |
| 📤 **导入导出** | JSON 备份导出与导入恢复，跨设备迁移 |
| ☁️ **WebDAV 同步** | 多台设备通过任意 WebDAV 服务器（Nextcloud / ownCloud / 坚果云等）合并同步 |
| 🔁 **Tailscale 多端同步** | 同一 tailnet 内按任务直连合并，不经过额外服务器 |
| 💾 **本地存储** | SQLite 本地持久化，可选用 WebDAV 或桌面端 Tailscale 同步 |
| ⚡ **轻量** | Tauri 构建，安装包 < 10 MB，启动秒开 |

## 与 Agent 协作

[查看终端和小窗示例](docs/agent-integration.md#终端阅读视图) · [给 Agent 提需求的术语速查表](docs/requesting-changes.md)

**以下功能从桌面版 v3.13.0 起提供。** 升级时请一并更新并重启桌面应用、独立服务和外部 Agent。详见[接入指南](docs/agent-integration.md)。

| 可以这样问 | 如何核对结果 |
|---|---|
| 今天哪些任务能推进？ | 简报分别统计需关注、现在能做的任务。查看前置、子任务、等待反馈和待验收状态，再决定先做哪一项。 |
| 继续上次的发布准备。 | 在「任务组 → 工作交接」保存进度和待决定事项。下次打开时，对照原计划、最新任务、审核结果和后续变化。恢复只读取数据。 |
| 这件事已经记过了吗？ | 审核窗列出同组相似待办和差异。可以保留新增、跳过，或仅更新已有任务的标题。 |
| 上次只拆了一半，能接着补吗？ | [用历史拆分](docs/task-workspace.md#从检索到确认)会识别已改名的副本。核对跳过的步骤，再为遗漏的前置选择本轮任务。 |
| 把这个项目移到别处，会影响谁？ | 预演列出改号的下级任务和新旧编号。删除或恢复历史来源时，副本会标明来源是否可见。 |
| 上次确认的修改生效了吗？ | 按会话编号查生效、跳过和失败项。预演每页最多 40 项，核对完所有页后再确认一次。超时后先查原回执，避免重复操作。 |

在「设置 → Agent → Agent 接入权限」中选择**只读**、**仅提案**或**按授权直接写入**。为兼容旧版，默认允许按授权直接写入全部组及未分组任务。若只想让 Agent 提建议并由自己确认，可选「仅提案」并勾选允许访问的组。限定组后不勾选任何组，Agent 将看不到任务。

接入权限、工作交接和审核摘要只存本机，不随备份或同步迁移。接入权限适用于新版 Bridge，旧程序和直接访问数据库的本机进程不受此设置约束。审核摘要可查 30 天，不保存任务正文或附言。整库恢复后需重新核对任务。

已配置 Node.js 22 的用户可以从仓库根目录只读检查当前连接。

```sh
node agent/cli.mjs access
node agent/cli.mjs triage --brief
node agent/cli.mjs resume
```

更多示例见[组内接续](docs/agent-integration.md#接续上一次工作)、[预演与审核](docs/agent-integration.md#确认冲突与迟到的回复)和[万条任务复测](docs/performance.md#agent-万条任务复测)。

## 四象限方法论

```
              重要 ↑
              ┌─────────────┬─────────────┐
              │  Q2        │  Q1        │
              │  重要不紧急  │  重要且紧急  │
              │  计划做      │  立即做      │
              ├─────────────┼─────────────┤
              │  Q4        │  Q3        │
              │  不重要不紧急 │  紧急不重要  │
              │  删除        │  委托/快做   │
              └─────────────┴─────────────┘
                    不紧急 ←——→ 紧急
```

| 象限 | 策略 | 典型任务 |
|------|------|----------|
| Q1 重要且紧急 | 立即做 | 截止日期、危机、紧急修复 |
| Q2 重要不紧急 | 计划做 | 长期目标、学习、健康、规划 |
| Q3 紧急不重要 | 委托/快做 | 临时打断、部分会议、杂事 |
| Q4 不重要不紧急 | 删除 | 无意义消磨、过度浏览 |

## 下载安装

在 [Releases](https://github.com/BevalZ/Eisenhower-matrix/releases/latest) 页面下载对应平台的安装包。可用同一页的 `SHA256SUMS.txt` 核对文件。

| 平台 | 格式 | 文件名 |
|------|------|--------|
| Windows x64 | NSIS 安装版 / 便携版 | `*_x64-setup.exe` / `*_x64_portable.exe` |
| macOS | 磁盘映像 | Apple 芯片选 `*_aarch64.dmg`，Intel 选 `*_x64.dmg` |
| Linux x64 | Debian 安装包 / AppImage | `*_amd64.deb` / `*_amd64.AppImage` |
| Android | `.apk`（测试包见 Actions Artifacts） | `app-*-release.apk` / `app-*-debug.apk` |

> **macOS 提示**：首次打开若提示"无法验证开发者"，请到「系统设置 → 隐私与安全性」点击「仍要打开」。

## 从源码构建

> **接手开发先看 [HANDOFF.md](HANDOFF.md)**：里面有本机环境的坑、CI 全景、代码地图、待办清单，以及每一轮改动的变更日志（每轮都会更新）。

### 前置要求

- **Rust** ≥ 1.90（Tauri 2.12 的要求，[rustup.rs](https://rustup.rs/)）
- **Node.js** ≥ 20。运行 Agent 和完整测试时请使用与 CI 一致的 Node.js 22 最新补丁版。
- **系统依赖**：
  - **Windows**: 安装 [WebView2 Runtime](https://developer.microsoft.com/microsoft-edge/webview2/)（Win10/11 通常已预装）
  - **macOS**: Xcode Command Line Tools（`xcode-select --install`）
  - **Linux**:
    ```bash
    # Ubuntu / Debian
    sudo apt install libwebkit2gtk-4.1-dev build-essential curl wget file \
      libxdo-dev libssl-dev libayatana-appindicator3-dev librsvg2-dev
    ```

### 构建步骤

```bash
# 克隆
git clone https://github.com/BevalZ/Eisenhower-matrix.git
cd Eisenhower-matrix

# 检查当前仓库，再按锁文件安装依赖
npm run check:secrets
npm ci

# 本地回归
npm run test:secrets
npm test
npm run test:agent
(cd src-tauri && cargo test)

# 开发模式
npm run tauri dev

# 构建安装包
npm run tauri build
```

构建产物位于 `src-tauri/target/release/bundle/`。

性能回归可运行 `npm run perf` 和 `npm run perf:bundle`，分别检查批量排序、刷新和拖拽的操作数量及两个窗口的初始资源预算。测量结果和浏览器验证命令见[性能报告](docs/performance.md)。

### 提交前检查凭据

`npm run check:secrets` 在本机检查暂存区的改动、工作区的已跟踪文件和未被 Git 忽略的新文件。只检查本次暂存内容可运行 `npm run check:secrets -- --staged`。即使暂存后又改回磁盘文件，检查仍会读取暂存的版本。发现问题后，清除对应内容并重新暂存，再运行检查。

检查会标记常见密钥、认证头、带凭据的地址，以及本地数据库、签名材料和 Agent 连接文件等敏感路径。报告只显示位置和类别，疑似含凭据的文件名会被隐藏。检查按规则匹配，不扫描 Git 历史，也不能覆盖所有格式。请勿将本地凭据放入源码、前端环境变量或静态资源。开发服务器会拦截已列出的敏感路径，前端构建也已关闭环境变量自动注入和 `public/` 目录复制。

### 不在本地构建：用 GitHub Actions 出测试包

推送到 `main` 或向它提交 PR 时运行 [CI](.github/workflows/ci.yml)。需要桌面测试包时，可在 Actions 页面手动运行 [Desktop Build](.github/workflows/build.yml)。推送到 `feat/**`、`ci/**` 分支也会触发该工作流，只有 Markdown 或 LICENSE 变更时跳过。检查通过后会生成 Windows、Linux 和两种 macOS 架构的测试包，在 **Artifacts** 中保留 14 天。正式发布使用单独的 [Release](.github/workflows/release.yml) 工作流。

想在命令行看构建结果（本机没有 `gh` CLI 也能用）：

```bash
python3 scripts/ci.py runs main            # 最近几次运行
python3 scripts/ci.py watch main ci.yml    # 等到结束，失败时打印失败步骤日志
```

### Android 端

Android 包同样完全在 GitHub Actions 上构建，本地不需要 Android SDK / NDK / JDK：

1. 在 Actions 页面手动运行 [Android](.github/workflows/android.yml) 工作流。推送分支或标签不会自动构建 Android 包。`release` 输入项勾选后会强制生成调试包。
2. 运行结束后在 **Artifacts** 下载 `android-<sha>`。仅当手动选择标签运行时，才会尝试将产物附加到对应的 Release。

| 情况 | 产物 | 用途 |
|------|------|------|
| 未配置签名密钥或强制调试 | `*-debug.apk` | 调试签名，可直接安装测试 |
| 已配置签名密钥且未强制调试 | 已签名的 `*.apk` + `*.aab` | 长期分发 / 上架 Google Play |

#### 正式签名（已配置）

本仓库已经在 Actions Secrets 里配置好上传密钥，因此 `Android` 工作流默认就产出**正式签名的 APK 与 AAB**（约 18MB / 7.6MB），可直接分发或上传 Google Play。

- 密钥库：PKCS12，别名 `upload`，由 CI 按文件扩展名自动识别格式（JKS 也支持）
- 证书 SHA-256 指纹（可公开，用于核对）：`A3:58:FA:49:0A:FC:44:7D:F0:FC:35:50:1C:64:D4:C8:B3:79:11:86:A7:3A:F5:D3:9E:A6:2C:48:8E:91:62:A9`
- 每次签名后工作流会执行 `apksigner verify --print-certs` 并把指纹打进日志，便于核对

**轮换或重新配置密钥**（也是没有本机 JDK 时的做法）：本机若有 Python + `cryptography`/`pynacl`，可用 `scripts/` 同级的生成脚本一次完成"生成 PKCS12 → 写入 4 个 Secrets → 本地留备份"；或者在有 JDK 的机器上：

```bash
keytool -genkey -v -keystore upload-keystore.jks -keyalg RSA -keysize 2048 -validity 10000 -alias upload
base64 -w0 upload-keystore.jks > keystore.b64      # Windows: [Convert]::ToBase64String([IO.File]::ReadAllBytes("upload-keystore.jks"))
```

然后在 **Settings → Secrets and variables → Actions** 填这四个（名字不能变）：

| Secret | 内容 |
|--------|------|
| `ANDROID_KEY_BASE64` | 密钥库文件内容的 base64（一行） |
| `ANDROID_KEY_ALIAS` | `upload` |
| `ANDROID_STORE_PASSWORD` | 密钥库口令 |
| `ANDROID_KEY_PASSWORD` | 密钥口令（通常与上面相同） |

> 密钥库与口令就是你的签名身份：泄露后别人可以签出被系统当作升级包安装的 APK，丢失后则无法用同一签名更新已分发的应用。只放进 Secrets 和你的私密备份，不要提交进仓库。
>
> 未配置密钥时（例如换到新仓库），工作流会自动退回**调试签名 APK**，不会因为缺少密钥而构建失败；这时也可推 `ci/signing-selftest` 分支，用 runner 上生成的一次性密钥验证整条签名流程。

#### 手机端与桌面端的差异

- **同步**：手机端没有 `tailscale` 命令，多端直连同步只在桌面端可用；手机请用 **WebDAV 同步**。
- **密钥存储**：Android 上没有系统凭据库，API Key / WebDAV 密码保存在应用私有目录的数据库里，设置页会明确提示「明文保存」。
- **悬浮球**：属于桌面窗口形态，手机端不显示。
- **触屏操作**：上下滑动列表 = 滚动；按住卡片约 0.26 秒后再拖动 = 移动 / 排序；点按卡片仍可编辑、切换完成。

## 快捷键

| 按键 | 作用 |
|------|------|
| `Ctrl/⌘ + N` | 新建任务（AI 向导） |
| `Esc` | 关闭弹窗；拖拽中取消拖拽 |
| 选中卡片后 `1`–`4` | 移到对应象限（Q1 重要且紧急 … Q4 不重要不紧急） |
| 选中卡片后 `Alt + ↑/↓` | 在象限内上下移动 |
| 选中卡片后 `Enter` / 双击 | 编辑 |
| 选中卡片后 `空格` / `Delete` | 切换完成 / 删除（可撤销） |

## 配置

### JevAI API Key

1. 打开应用，点击右上角 ⚙ 设置图标
2. 前往 [dashboard.typesafe.ai](https://dashboard.typesafe.ai) 获取 API Key
3. 在「常规」标签页粘贴并保存
4. 点击「+ 新建任务」，对话描述任务即可获得 AI 自动分类

> 未配置时仍可正常使用，AI 分类步骤可手动选择象限。

### WebDAV 同步

**同步前请确认是否发送 AI 密钥。** 「设置 → WebDAV → 同步时发送当前 AI 服务的 API Key」默认开启，同时影响 WebDAV 和多端同步。开启后，已保存的当前密钥会随任务发出，并以明文写入 WebDAV 文件。关闭后，本机仍会发送模型和接口地址等配置。这个开关不会删除已上传的副本，也不会阻止接收其他设备发来的密钥。

在「设置 → WebDAV」填入完整的备份文件地址（如 `https://dav.example.com/eisenhower/backup.json`）、用户名和密码，然后点「保存配置」。先在网盘创建对应文件夹，首次同步会自动创建缺失的文件。

**坚果云**　地址以 `https://dav.jianguoyun.com/dav/` 开头，后接文件夹和文件名。密码栏填写应用专用密码。v3.15.0 支持坚果云返回的无引号版本号。如果旧版报「版本号无法保护写入」，可先在「设置 → 数据」导出 JSON 备份。升级后保留原来的文件地址，点「与 WebDAV 同步」或「重试同步」，无需删除远端文件。

**手动同步**　点「与 WebDAV 同步」下载并合并任务、备注和任务组，按需上传合并结果。同一条记录的修改按下文的多端同步规则处理。设置页显示本机上次成功时间和当前状态。若提示上传期间有新修改，再同步一次即可补传。

**自动同步**　默认关闭。保存服务器配置后，勾选「在本机自动同步 WebDAV」，设置间隔（1 至 1440 分钟，默认 60 分钟），按需选择启动时同步或本机修改后同步，点「保存自动同步设置」。应用退出后停止。更换地址或账号后需要重新开启。临时网络故障最多自动重试三次。

**多人或多设备写入**　应用使用本次下载的强 ETag 或坚果云版本号保护上传。文件已被其他设备修改时会重新下载、合并并重试一次。再次冲突会停止上传并保留本机修改，请等其他设备完成后再重试。如果服务器完全不提供 ETag，自动同步不会覆盖已有文件，手动同步时请让设备轮流操作。弱 ETag 无法保护覆盖写入。

**「用 WebDAV 覆盖本机」仅用于恢复。** 它会用远端内容替换本机任务，未上传的修改可能丢失。旧版备份文件也可以读取。

### Tailscale 多端同步

适合几台已经加入同一个 Tailscale 网络的电脑互相同步任务。连接只走 Tailscale 的 `100.64.0.0/10` 地址，不扫描局域网，也不上传到应用服务器。

1. 每台设备安装并登录同一个 tailnet。
2. 打开设置的「多端」页，填写**相同的同步密钥**和**相同的端口**（默认 `47321`）。
3. 两台设备都点击「开始接受同步」。应用会监听本机 Tailscale 地址，并大约每 45 秒与在线设备自动对齐；也可以手动同步某一台或全部在线设备。
4. Tailscale ACL 需要允许设备之间访问该 TCP 端口。macOS 首次监听时，系统可能会询问是否允许应用接受网络连接。

**Mac 设备列表为空时**，请确认本机已启动并登录 Tailscale，在「设置 → 多端」点「刷新设备」。v3.15.0 从访达启动时也会使用 [Tailscale 命令行模式](https://tailscale.com/docs/reference/tailscale-cli?tab=macos)。如果仍提示找不到命令，请检查 Tailscale 的命令行工具是否已启用。

合并时保留修改时间较晚的任务，时间相同时按设备 ID 决定。删除记录也会同步。WebDAV 登录密码不会写入任务同步数据。若不希望通过多端同步发送 AI 密钥，请在每台设备的「设置 → WebDAV」中关闭对应开关。

如果两台设备在第一次同步前各自已经有任务，这些旧任务会各自生成 uid，可能变成重复项。可以先删掉多余任务，或者先用 JSON 导出，把其中一台的数据导入另一台，再开始同步。

## 项目结构

```
├── src/                      # 前端 Vue 3 + TypeScript
│   ├── components/           # UI 组件
│   │   ├── QuadrantBoard.vue # 四象限看板（拖拽、键盘移动、快速添加）
│   │   ├── TaskCard.vue      # 任务卡片
│   │   ├── TaskEditDialog.vue# 任务编辑
│   │   ├── TaskWizard.vue   # AI 对话创建
│   │   ├── StatsPanel.vue   # 统计面板
│   │   ├── ToastHost.vue    # 提示与撤销
│   │   └── SettingsDialog.vue# 设置管理
│   ├── composables/          # 状态与 Tauri 桥接（useTasks / useBoardDrag / useToast）
│   ├── ordering.ts           # 拖拽落点与排序（纯函数，有单元测试）
│   ├── App.vue
│   └── main.ts
├── src-tauri/                # Rust 后端
│   ├── src/
│   │   ├── lib.rs            # Tauri 命令注册
│   │   ├── models.rs        # 数据模型与象限计算
│   │   ├── db.rs             # SQLite 数据层
│   │   ├── jevai.rs          # TypeSafe AI 客户端
│   │   ├── webdav.rs         # WebDAV 客户端
│   │   ├── secrets.rs        # 系统凭据存储（API Key / WebDAV 密码）
│   │   └── sync.rs           # Tailscale 多端同步
│   ├── Cargo.toml
│   └── tauri.conf.json
├── .github/workflows/       # CI/CD 自动打包
├── docs/screenshots/        # README 界面截图（示例数据）
├── index.html
└── package.json
```

## 数据存储

| 平台 | 路径 |
|------|------|
| Linux | `~/.local/share/eisenhower-matrix/tasks.db` |
| macOS | `~/Library/Application Support/eisenhower-matrix/tasks.db` |
| Windows | `%APPDATA%\eisenhower-matrix\tasks.db` |

桌面端优先把 API Key 和 WebDAV 密码保存在系统凭据管理器中，系统凭据不可用时会回退到本机数据库。独立 Node Agent 设置的 API Key 会先以明文存入数据库，桌面端启动时会尝试将其迁移到系统凭据管理器。

> **隐私**：任务数据只存在本机和你自己的同步目标里。使用 AI 分类时，向导里填写的任务内容会发送给 TypeSafe AI；快速添加和手动选象限不联网。

## 技术栈

- **框架**: Tauri 2.0
- **前端**: Vue 3 + TypeScript + Vite
- **后端**: Rust
- **数据库**: SQLite (rusqlite, bundled)
- **AI**: TypeSafe AI JevAI (`jev-latest`)
- **HTTP**: reqwest

## 贡献

欢迎提交 Issue 和 Pull Request。

1. Fork 本仓库
2. 创建特性分支 (`git checkout -b feature/amazing`)
3. 提交更改 (`git commit -m 'Add amazing feature'`)
4. 推送到分支 (`git push origin feature/amazing`)
5. 开启 Pull Request

## 致谢

感谢 [LINUX DO](https://linux.do) 社区及各位佬友的支持。

## License

[MIT](./LICENSE)
