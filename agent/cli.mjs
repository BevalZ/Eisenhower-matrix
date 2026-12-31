#!/usr/bin/env node
import { bindAgentTargets, getBindingStatus, unbindAgentTargets } from "./bind.mjs";
import { EisenhowerBridgeClient } from "./bridge-client.mjs";
import { startMcpStdio, executeTool } from "./mcp-server.mjs";
import { formatTerminal, prettyCommands } from "./terminal.mjs";
import { getDbPath } from "./paths.mjs";
import { StandaloneAgentServer } from "./standalone-server.mjs";
import {
  detectTerminalTarget,
  downloadPlatformPackage,
  fetchLatestRelease,
  upgradeInstallation,
} from "./updater.mjs";

function parseArgs(argv) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      if (eq > 2) {
        flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      } else {
        const key = arg.slice(2);
        const next = argv[i + 1];
        if (key !== "pretty" && next !== undefined && !next.startsWith("--")) {
          flags[key] = next;
          i++;
        } else {
          flags[key] = true;
        }
      }
    } else {
      positionals.push(arg);
    }
  }
  return { positionals, flags };
}

function normalizePlatformFlag(raw) {
  if (typeof raw !== "string" || !raw.trim()) return process.platform;
  const v = raw.trim().toLowerCase();
  if (v === "windows" || v === "win" || v === "win32") return "win32";
  if (v === "macos" || v === "mac" || v === "darwin" || v === "osx") return "darwin";
  if (v === "linux") return "linux";
  if (v === "android") return "android";
  throw new Error(`不支持的平台标识: ${raw}（可选：linux, windows/win32, macos/darwin, android）`);
}

function parseDue(raw) {
  if (raw === undefined || raw === null || raw === "") return undefined;
  if (raw === "null" || raw === "none") return null;
  const now = new Date();
  const endOfDay = (offsetDays) => {
    const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() + offsetDays, 23, 59, 0, 0);
    return d.getTime();
  };
  if (raw === "today") return endOfDay(0);
  if (raw === "tomorrow") return endOfDay(1);
  if (/^\d+$/.test(String(raw))) return Number(raw);
  const parsed = Date.parse(String(raw));
  if (Number.isFinite(parsed)) return parsed;
  throw new Error(`无法解析截止时间: ${raw}`);
}

function parseRecurrenceFlag(raw) {
  if (raw === undefined || raw === null || raw === "") return undefined;
  const s = String(raw).trim().toLowerCase();
  if (s === "none" || s === "null" || s === "off") return null;
  if (s === "daily" || s === "weekly" || s === "monthly" || /^every:\d+$/.test(s)) return s;
  throw new Error(`无法解析重复周期: ${raw}（可选：daily, weekly, monthly, every:N, none）`);
}

// Resolve a user's path to a stable integer before sending a write. An older
// bridge may ignore this filter, so always verify the exact returned string.
async function taskIds(client, keys, deleted = false) {
  const numbers = keys.map(key => String(key).trim().replace(/^#/, ""));
  if (numbers.some(s => !/^[1-9]\d*(?:\.\d+)*$/.test(s))) throw new Error("请提供有效的任务 ID");
  const paths = [...new Set(numbers.filter(s => s.includes(".")))];
  const resolved = new Map();
  if (paths.length) {
    for (const filter of deleted ? ["deleted_only=true"] : ["done=all", "done=all&status=canceled"]) {
      const { tasks } = await client.call("/v1/tasks?ids=" + paths.join(",") + "&" + filter);
      for (const t of tasks) if (t.display_id) resolved.set(t.display_id, t.id);
      if (paths.every(key => resolved.has(key))) break;
    }
  }
  return numbers.map(key => {
    const id = key.includes(".") ? resolved.get(key) : Number(key);
    if (!Number.isSafeInteger(id) || id <= 0) throw new Error("找不到任务 #" + key);
    return id;
  });
}

async function linkFlags(client, flags) {
  function ids(flag) {
    const raw = flags[flag];
    if (raw === "none") return [];
    if (typeof raw !== "string") throw new Error(`--${flag} 需要任务 ID，清空请用 none`);
    return taskIds(client, raw.split(","));
  }
  const links = {};
  if (flags.parent !== undefined) {
    const values = await ids("parent");
    if (values.length > 1) throw new Error("只能指定一个父任务");
    links.parent_id = values[0] ?? null;
  }
  if (flags["depends-on"] !== undefined) links.depends_on_ids = await ids("depends-on");
  if (flags.related !== undefined) links.related_ids = await ids("related");
  return links;
}

function printHelp() {
  console.log(`Eisenhower Matrix — Agent CLI

用法:
  node agent/cli.mjs <command> [options]
  单任务命令支持层级编号，如 update 14.10 --title "复核"。JSON 批量操作使用列表返回的整数 id。

  --pretty                    人工阅读视图，支持 ${prettyCommands.join(" / ")}。默认保留 JSON。

命令:
  context / triage --brief    精简待办与可推进项，指定 --group UID 时自动使用简报
  list --compact --consistent 一致分页，继续时加 --cursor 值。groups 和 notes 同样支持。
  list --uids UID,UID         用稳定 UID 读取当前编号，--include-uid 也可给普通列表加 UID
  context                     输出给 Agent 消费的结构化四象限上下文（JSON，含学习画像摘要）
  triage                      输出「今日聚焦」摘要（逾期、今日截止、建议升级象限与 Q1 Top 5）
  digest                      输出省 Token 的浓缩日报/周报摘要（--period daily|weekly --days N）
  list                        查询任务（默认仅未完成；--quadrant 1..4 --done true|false|all --include-done --overdue --has-due true|false --recurring true|false --tag <标签> --due-within-hours N --due-after/--due-before/--created-after/--created-before/--completed-after/--completed-before <ISO|ms> --deleted --include-deleted --blocked true|false --parent ID --sort priority|due_asc|created_desc|created_asc|completed_desc --q 关键词 --ids ID,ID --limit N）
  access                      查看接入权限和允许的任务组
  blockers <id>               只读解释阻塞链，--depth 1–10
  duplicates <标题>           查同组相似待办（--group UID，不传只查未分组）
  resume [--group UID]        只读接续本机最近交接或指定组，核对审核、任务、变化与简报
  handoff --group UID         用 --since 当前版本，--version 已有交接版本保存 --goal / --progress / --pending / --result / --next，可加 --uids 和 --sessions，--clear 清除
  changes --since <位置>      只读增量，支持 --group UID、--limit、--cursor，整轮读完才保存 change_cursor
  groups                      查看任务组（--limit / --offset）
  notes <id>                  查看供复用参考的备注（--limit / --offset）
  similar [关键词]             查相似历史（--task ID / --group UID / --completed-after 与 --completed-before ISO|ms）
  draft <split|reuse>         只读草案（--source ID 或 --source-group UID，--target ID，--group UID，--name 名称，--ids ID,ID）
  draft 调整步骤               --titles '{"3":"新标题"}' --dependency-map '{"2":6}'，明确解除其余缺失前置时加 --release-missing
  session <id>                只读查询审核结果（--wait --timeout-ms N）
  list --status <状态>        按状态查询，可组合 --group UID、--actionable true、--archived true、--done true
  list --compact              精简分页，默认 30 项，--offset N 使用上次 next_offset，按 --ids 取详情时省略 --compact
  add <title>                 创建任务（--quadrant 1..4 --priority 0..100 --desc "..." --due today|tomorrow|ISO|ms --recurrence daily|weekly|monthly|every:N --tags a,b）
  update <id>                 更新任务（--title --desc --quadrant --priority --due --recurrence daily|weekly|monthly|every:N|none --tags a,b --done true|false）
  add / update 关系参数        --parent ID --depends-on ID,ID --related ID,ID（none 清空对应关系）
  toggle <id>                 切换任务完成状态
  delete <id>                 删除任务（软删除）
  restore <id...>             从回收站恢复一个或多个软删除任务
  preview                     只读预演同一组 --ops，用 --cursor 续读全部影响，确认后仅提交末页条件
  batch                       单事务执行 --ops '<json array>'，可传 --preconditions '<预演返回的对象>' 和 --idempotency-key 唯一键
  history <id>                查看单个任务的行为轨迹（延期、跨象限移动、返工重开；--limit N）
  stats                       查看基础统计摘要
  analytics                   深度多维度效率分析（含 #标签 维度与拖延黑洞；--days 30 --stale-days 7）
  learning                    查看用户四象限分类纠偏学习画像
  popup                       弹出迷你交互小窗口（--mode board|focus|pick|review --title --message --task-ids ID,ID --task-notes '{"12":"说明"}' --quadrant --proposals <json> --wait --timeout <ms> --no-browser）
  events                      拉取用户在小窗口发送给 Agent 的事件（--since <seq>）
  ai-config                   查看或配置决策模型（--provider openai|anthropic|jevai --base-url <url> --host <h> --port <p> --model <m> --capabilities "..." --api-key <k> --clear-key --test）
  classify <description>      使用当前配置的决策模型对任务进行四象限打分分类
  check-update                检查 GitHub Releases 最新版本（发现新版会写入下次启动提示缓存）
  platform                    识别当前终端系统/架构及推荐的桌面端安装包格式
  fetch-app                   依据当前终端系统（Linux/Windows/macOS）自动从官方 Release 拉取对应安装包（--dest <dir> --platform linux|win32|darwin --arch x64|arm64 --prefer portable|deb --dry-run）
  upgrade                     终端一键原地升级（拉取最新代码与构建、按终端下载最新安装包、自动刷新 MCP/Skill 绑定；支持 --prefer portable|deb --dest <dir> --skip-git --skip-build --skip-app --bind-all）
  bind                        一键绑定 MCP 与 Skill 到 Claude Code / Cursor / Claude Desktop / Codex（--target all|mcp|skill|claude-code|...）
  unbind                      解除 MCP / Skill 绑定（--target all|...）
  binding-status              查看各 Agent 宿主的 MCP & Skill 绑定状态
  serve                       常驻启动本地 Agent Bridge + Web 迷你窗服务（--port <port>，启动输出含访问令牌，请勿分享）
  mcp                         启动标准 MCP (stdio) 服务器
`);
}

async function main() {
  const { positionals, flags } = parseArgs(process.argv.slice(2));
  const cmd = positionals[0];

  if (!cmd || cmd === "help" || flags.help) {
    printHelp();
    return;
  }

  if (flags.pretty !== undefined && (flags.pretty !== true || !prettyCommands.includes(cmd))) {
    throw new Error("--pretty 不带参数，仅支持 " + prettyCommands.join(" / "));
  }

  if (cmd === "mcp") {
    startMcpStdio({ dbPath: typeof flags.db === "string" ? flags.db : undefined });
    return;
  }

  if (cmd === "bind") {
    const target = typeof flags.target === "string" ? flags.target : "all";
    const res = bindAgentTargets(target, {
      appBin: typeof flags["app-bin"] === "string" ? flags["app-bin"] : undefined,
      homeDir: typeof flags.home === "string" ? flags.home : undefined,
    });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (cmd === "unbind") {
    const target = typeof flags.target === "string" ? flags.target : "all";
    const res = unbindAgentTargets(target, {
      homeDir: typeof flags.home === "string" ? flags.home : undefined,
    });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (cmd === "binding-status") {
    const res = getBindingStatus({
      homeDir: typeof flags.home === "string" ? flags.home : undefined,
    });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (cmd === "platform") {
    const platform = normalizePlatformFlag(flags.platform);
    const arch = typeof flags.arch === "string" ? flags.arch : process.arch;
    console.log(JSON.stringify(detectTerminalTarget(platform, arch), null, 2));
    return;
  }

  if (cmd === "fetch-app") {
    const platform = normalizePlatformFlag(flags.platform);
    const arch = typeof flags.arch === "string" ? flags.arch : process.arch;
    const prefer = typeof flags.prefer === "string" ? flags.prefer : "";
    if (flags["dry-run"]) {
      const target = detectTerminalTarget(platform, arch);
      const release = await fetchLatestRelease({ platform, arch, prefer });
      console.log(
        JSON.stringify(
          {
            dry_run: true,
            target,
            version: release.latest_version,
            asset_name: release.asset_name,
            download_url: release.download_url,
            release_url: release.release_url,
          },
          null,
          2,
        ),
      );
      return;
    }
    const res = await downloadPlatformPackage({
      destDir: typeof flags.dest === "string" ? flags.dest : undefined,
      platform,
      arch,
      prefer,
    });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (cmd === "upgrade") {
    const platform = normalizePlatformFlag(flags.platform);
    const arch = typeof flags.arch === "string" ? flags.arch : process.arch;
    const prefer = typeof flags.prefer === "string" ? flags.prefer : "";
    const res = await upgradeInstallation({
      destDir: typeof flags.dest === "string" ? flags.dest : undefined,
      installDir: typeof flags["install-dir"] === "string" ? flags["install-dir"] : undefined,
      platform,
      arch,
      prefer,
      skipGit: Boolean(flags["skip-git"]),
      skipBuild: Boolean(flags["skip-build"]),
      skipApp: Boolean(flags["skip-app"]),
      skipBind: Boolean(flags["skip-bind"]),
      bindAll: Boolean(flags["bind-all"]),
      homeDir: typeof flags.home === "string" ? flags.home : undefined,
    });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (cmd === "serve") {
    const port = flags.port ? Number(flags.port) : 47322;
    const dbPath = typeof flags.db === "string" ? flags.db : getDbPath();
    const server = new StandaloneAgentServer({ dbPath, port });
    const info = await server.start();
    console.log(
      JSON.stringify(
        {
          ok: true,
          mode: "standalone",
          url: info.url,
          port: info.port,
          token: info.token,
          popup_url: server.popupUrl(),
          db_path: dbPath,
        },
        null,
        2,
      ),
    );
    const shutdown = async () => {
      await server.stop();
      process.exit(0);
    };
    process.on("SIGINT", () => void shutdown());
    process.on("SIGTERM", () => void shutdown());
    return;
  }

  const customDb = typeof flags.db === "string" ? flags.db : undefined;
  const client = new EisenhowerBridgeClient({
    dbPath: customDb,
    preferStandalone: Boolean(customDb),
  });
  const taskId = async key => (await taskIds(client, [key]))[0];

  try {
    let result;
    switch (cmd) {
      case "triage":
      case "context": {
        if (flags.brief || flags.view==="brief" || flags.group !== undefined) {
          result=await executeTool(client,"eisenhower_get_"+cmd,{view:"brief",group_id:flags.group,include_done:flags["include-done"]});
          break;
        }
        if (cmd==="triage") { result=await client.call("/v1/triage"); break; }
        const qs = new URLSearchParams();
        if (flags["include-done"] || flags.includeDone) qs.set("include_done", "true");
        if (flags.max) qs.set("max_per_quadrant", String(flags.max));
        const suffix = qs.toString() ? `?${qs}` : "";
        result = await client.call(`/v1/context${suffix}`);
        break;
      }
      case "digest": {
        const qs = new URLSearchParams();
        if (typeof flags.period === "string") qs.set("period", flags.period);
        if (flags.days !== undefined) qs.set("days", String(flags.days));
        const suffix = qs.toString() ? `?${qs}` : "";
        result = await client.call(`/v1/digest${suffix}`);
        break;
      }
      case "session":
        result = await executeTool(client, "eisenhower_get_popup_session", {
          session_id: positionals[1], wait: flags.wait === true, timeout_ms: flags["timeout-ms"],
        });
        break;
      case "access":
        result = await executeTool(client, "eisenhower_get_access");
        break;
      case "blockers":
        result = await executeTool(client, "eisenhower_explain_blockers", {
          id: await taskId(positionals[1]), max_depth: flags.depth == null ? undefined : Number(flags.depth),
        });
        break;
      case "duplicates":
        result = await executeTool(client, "eisenhower_find_duplicates", {
          title: positionals.slice(1).join(" "), group_id: flags.group,
        });
        break;
      case "resume":
        result = await executeTool(client, "eisenhower_resume_handoff", { group_id: flags.group });
        break;
      case "handoff":
        result = await executeTool(client, "eisenhower_save_handoff", {
          group_id: flags.group, change_cursor: flags.since, expected_version: flags.version,
          goal: flags.goal, progress: flags.progress, pending: flags.pending, result: flags.result, next: flags.next,
          task_uids: flags.uids?.split(","), session_ids: flags.sessions?.split(","), clear: flags.clear === true,
        });
        break;
      case "changes":
        result = await executeTool(client, "eisenhower_get_changes", {
          since: flags.since, group_id: flags.group, limit: flags.limit, cursor: flags.cursor,
        });
        break;
      case "groups":
      case "notes":
        result = await executeTool(client, cmd === "groups" ? "eisenhower_list_groups" : "eisenhower_list_task_notes", {
          ...(cmd === "notes" ? { id: await taskId(positionals[1]) } : {}), limit: flags.limit, offset: flags.offset, consistent: flags.consistent, cursor: flags.cursor,
        });
        break;
      case "similar":
        result = await executeTool(client, "eisenhower_find_similar_completed", {
          q: positionals.slice(1).join(" ") || flags.q, task_id: flags.task ? await taskId(flags.task) : undefined, group_id: flags.group,
          completed_after: parseDue(flags["completed-after"]), completed_before: parseDue(flags["completed-before"]),
        });
        break;
      case "draft":
        result = await executeTool(client, "eisenhower_draft_history", {
          mode: positionals[1], source_id: flags.source ? await taskId(flags.source) : undefined, source_group_id: flags["source-group"],
          target_task_id: flags.target ? await taskId(flags.target) : undefined, target_group_id: flags.group,
          group_name: flags.name, source_ids: flags.ids ? await taskIds(client, flags.ids.split(",")) : undefined, release_missing: flags["release-missing"] === true,
          title_overrides: flags.titles === undefined ? undefined : JSON.parse(flags.titles),
          dependency_map: flags["dependency-map"] === undefined ? undefined : JSON.parse(flags["dependency-map"]),
        });
        break;
      case "list": {
        const qs = new URLSearchParams();
        for (const key of ["quadrant", "done", "overdue", "q", "ids", "uids", "consistent", "cursor", "compact", "offset", "limit", "recurring", "sort", "tag", "tags"]) {
          if (flags[key] !== undefined) qs.set(key, String(flags[key]));
        }
        const flagMap = [
          ["include-uid", "include_uid"], ["has-due", "has_due"],
          ["parent", "parent_id"],
          ["blocked", "blocked"], ["status", "status"], ["group", "group_id"], ["actionable", "actionable"], ["archived", "archived"],
          ["due-within-hours", "due_within_hours"],
          ["deleted", "deleted_only"],
          ["deleted-only", "deleted_only"],
          ["include-deleted", "include_deleted"],
        ];
        for (const [cliKey, apiKey] of flagMap) {
          if (flags[cliKey] !== undefined) qs.set(apiKey, String(flags[cliKey]));
        }
        const timeFlags = [
          ["due-after", "due_after"],
          ["due-before", "due_before"],
          ["created-after", "created_after"],
          ["created-before", "created_before"],
          ["completed-after", "completed_after"],
          ["completed-before", "completed_before"],
        ];
        for (const [cliKey, apiKey] of timeFlags) {
          if (flags[cliKey] !== undefined) {
            const ts = parseDue(flags[cliKey]);
            if (ts !== null && ts !== undefined) qs.set(apiKey, String(ts));
          }
        }
        const hasCompletedRange = qs.has("completed_after") || qs.has("completed_before");
        const wantsDeleted = qs.get("deleted_only") === "true" || qs.get("deleted_only") === "1";
        const includeDone = Boolean(flags["include-done"] || flags.includeDone || flags.all);
        if (includeDone && flags.done === undefined) {
          qs.set("include_done", "true");
        } else if (flags.done === undefined && !hasCompletedRange && !wantsDeleted) {
          qs.set("done", flags.status === "done" ? "true" : "false");
        }
        const suffix = qs.toString() ? `?${qs}` : "";
        result = await client.call(`/v1/tasks${suffix}`);
        break;
      }
      case "add": {
        const title = positionals.slice(1).join(" ").trim() || String(flags.title || "").trim();
        if (!title) throw new Error("请提供任务标题，例如: add \"准备周会材料\" --quadrant 1");
        const body = {
          ...await linkFlags(client, flags),
          ...(flags.status ? { status: flags.status } : {}),
          ...(flags.group ? { group_id: flags.group } : {}),
          title,
          description: typeof flags.desc === "string" ? flags.desc : "",
          ...(flags.quadrant !== undefined ? { quadrant: Number(flags.quadrant) } : {}),
          ...(flags.priority !== undefined ? { priority: Number(flags.priority) } : {}),
          ...(flags.importance !== undefined ? { importance_score: Number(flags.importance) } : {}),
          ...(flags.urgency !== undefined ? { urgency_score: Number(flags.urgency) } : {}),
          ...(flags.due !== undefined ? { due_at: parseDue(flags.due) } : {}),
          ...(flags.recurrence !== undefined ? { recurrence: parseRecurrenceFlag(flags.recurrence) } : {}),
          ...(typeof flags.tags === "string"
            ? { tags: flags.tags.split(",").map((s) => s.trim()).filter(Boolean) }
            : {}),
        };
        result = await client.call("/v1/tasks", { method: "POST", body });
        break;
      }
      case "update": {
        const id = await taskId(positionals[1]);
        const patch = await linkFlags(client, flags);
        if (flags.status) patch.status = flags.status;
        if (flags.group) patch.group_id = flags.group === "none" ? null : flags.group;
        if (flags.archived !== undefined) patch.archived = ["1","true"].includes(String(flags.archived));
        if (typeof flags.title === "string") patch.title = flags.title;
        if (typeof flags.desc === "string") patch.description = flags.desc;
        if (flags.quadrant !== undefined) patch.quadrant = Number(flags.quadrant);
        if (flags.priority !== undefined) patch.priority = Number(flags.priority);
        if (flags.due !== undefined) patch.due_at = parseDue(flags.due);
        if (flags.recurrence !== undefined) patch.recurrence = parseRecurrenceFlag(flags.recurrence);
        if (typeof flags.tags === "string") {
          patch.tags = flags.tags.split(",").map((s) => s.trim()).filter(Boolean);
        }
        if (flags.done !== undefined) patch.done = String(flags.done) === "true" || flags.done === true;
        result = await client.call(`/v1/tasks/${id}`, { method: "PATCH", body: patch });
        break;
      }
      case "toggle": {
        const id = await taskId(positionals[1]);
        result = await client.call(`/v1/tasks/${id}/toggle`, { method: "POST" });
        break;
      }
      case "delete": {
        const id = await taskId(positionals[1]);
        result = await client.call(`/v1/tasks/${id}`, { method: "DELETE" });
        break;
      }
      case "restore": {
        const ids = await taskIds(client, positionals.slice(1).flatMap(s => s.split(",")), true);
        if (!ids.length) throw new Error("请提供至少一个有效的任务 ID，例如: restore 12 15");
        result = await client.call("/v1/tasks/restore", { method: "POST", body: { ids } });
        break;
      }
      case "preview":
      case "batch": {
        if (typeof flags.ops !== "string" || !flags.ops.trim()) {
          throw new Error("请通过 --ops 传入 JSON 数组，例如: batch --ops '[{\"action\":\"complete\",\"id\":1}]'");
        }
        const ops = JSON.parse(flags.ops);
        const options = {};
        if (cmd === "preview") options.cursor = flags.cursor;
        if (cmd === "batch") {
          if (flags.preconditions !== undefined) {
            options.preconditions = JSON.parse(flags.preconditions);
            if (!options.preconditions?.request || !options.preconditions?.versions) throw new Error("请输入预演返回的 preconditions 对象");
          }
          if (flags["idempotency-key"] !== undefined) options.idempotency_key = flags["idempotency-key"];
        }
        result = await client.call(`/v1/tasks/${cmd}`, { method: "POST", body: { ops, ...options } });
        break;
      }
      case "history": {
        const id = await taskId(positionals[1]);
        const qs = flags.limit !== undefined ? `?limit=${Number(flags.limit)}` : "";
        result = await client.call(`/v1/tasks/${id}/events${qs}`);
        break;
      }
      case "stats": {
        result = await client.call("/v1/stats");
        break;
      }
      case "analytics": {
        const qs = new URLSearchParams();
        if (flags.days !== undefined) qs.set("days", String(flags.days));
        if (flags["stale-days"] !== undefined) qs.set("stale_days", String(flags["stale-days"]));
        const suffix = qs.toString() ? `?${qs}` : "";
        result = await client.call(`/v1/analytics${suffix}`);
        break;
      }
      case "learning": {
        result = await client.call("/v1/learning");
        break;
      }
      case "popup": {
        const wait = Boolean(flags.wait);
        const timeoutMs = flags.timeout ? Number(flags.timeout) : 180_000;
        const proposals =
          typeof flags.proposals === "string" ? JSON.parse(flags.proposals) : [];
        const selected = typeof flags["task-ids"] === "string"
          ? await taskIds(client, flags["task-ids"].split(",")) : [];
        const body = {
          mode: typeof flags.mode === "string" ? flags.mode : proposals.length ? "review" : "board",
          title: typeof flags.title === "string" ? flags.title : "",
          message: typeof flags.message === "string" ? flags.message : "",
          quadrant: flags.quadrant !== undefined ? Number(flags.quadrant) : null,
          task_ids: selected,
          task_notes: flags["task-notes"] === undefined ? undefined : JSON.parse(flags["task-notes"]),
          include_done: Boolean(flags["include-done"]),
          proposals,
          wait,
          timeout_ms: timeoutMs,
          no_browser: Boolean(flags["no-browser"]),
        };
        result = await client.call("/v1/popup", {
          method: "POST",
          body,
          timeoutMs: wait ? timeoutMs + 5_000 : 20_000,
          launchDesktop: true,
        });
        console.log(flags.pretty ? formatTerminal(cmd, result) : JSON.stringify(result, null, 2));
        if (client.standalone && !wait && !flags["no-browser"]) {
          console.error("[eisenhower-agent] Standalone 迷你窗服务运行中，按 Ctrl+C 退出。");
          await new Promise((resolve) => {
            process.once("SIGINT", resolve);
            process.once("SIGTERM", resolve);
          });
        }
        return;
      }
      case "events": {
        const since = flags.since ? Number(flags.since) : 0;
        result = await client.call(`/v1/events?since_seq=${since}`);
        break;
      }
      case "ai-config": {
        const hasWrite =
          flags.provider !== undefined ||
          flags["base-url"] !== undefined ||
          flags.url !== undefined ||
          flags.host !== undefined ||
          flags.port !== undefined ||
          flags.path !== undefined ||
          flags.model !== undefined ||
          flags.capabilities !== undefined ||
          flags["api-key"] !== undefined ||
          flags["clear-key"] !== undefined ||
          flags.test !== undefined;
        if (!hasWrite) {
          result = await client.call("/v1/ai/config");
        } else {
          const patch = {
            ...(typeof flags.provider === "string" ? { provider: flags.provider } : {}),
            ...(typeof flags["base-url"] === "string"
              ? { base_url: flags["base-url"] }
              : typeof flags.url === "string"
                ? { base_url: flags.url }
                : {}),
            ...(typeof flags.host === "string" ? { host: flags.host } : {}),
            ...(flags.port !== undefined ? { port: Number(flags.port) } : {}),
            ...(typeof flags.path === "string" ? { path: flags.path } : {}),
            ...(typeof flags.model === "string" ? { model: flags.model } : {}),
            ...(typeof flags.capabilities === "string" ? { capabilities: flags.capabilities } : {}),
            ...(typeof flags["api-key"] === "string" ? { api_key: flags["api-key"] } : {}),
            ...(flags["clear-key"] ? { clear_api_key: true } : {}),
            ...(flags.test ? { test: true } : {}),
          };
          result = await client.call("/v1/ai/config", {
            method: "PUT",
            body: patch,
            timeoutMs: patch.test ? 65_000 : 15_000,
          });
        }
        break;
      }
      case "classify": {
        const description = positionals.slice(1).join(" ").trim() || String(flags.desc || "").trim();
        if (!description) throw new Error('请提供任务描述，例如: classify "明天上线前修复支付超时"');
        result = await client.call("/v1/ai/classify", {
          method: "POST",
          body: { description },
          timeoutMs: 65_000,
        });
        break;
      }
      case "check-update": {
        result = await client.call("/v1/update/check", { timeoutMs: 15_000 });
        break;
      }
      default:
        throw new Error(`未知命令: ${cmd}（运行 help 查看帮助）`);
    }
    const compact = (cmd === "list" && flags.compact) || result?.view === "brief";
    console.log(flags.pretty ? formatTerminal(cmd, result) : JSON.stringify(result, null, compact ? 0 : 2));
  } finally {
    // If standalone popup was opened without wait in CLI mode, keep process alive briefly only
    // when wait=true already waited; otherwise close cleanly.
    await client.close();
  }
}

main().catch((err) => {
  console.error(JSON.stringify({ error: err.message || String(err) }));
  process.exit(1);
});
