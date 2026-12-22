import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const MCP_SERVER_NAME = "eisenhower-matrix";
export const SKILL_DIR_NAME = "eisenhower-matrix";

function defaultPaths(homeDir, platform = process.platform, env = process.env) {
  let claudeDesktopConfig;
  if (platform === "darwin") {
    claudeDesktopConfig = path.join(
      homeDir,
      "Library",
      "Application Support",
      "Claude",
      "claude_desktop_config.json",
    );
  } else if (platform === "win32") {
    const appData = env.APPDATA || path.join(homeDir, "AppData", "Roaming");
    claudeDesktopConfig = path.join(appData, "Claude", "claude_desktop_config.json");
  } else {
    claudeDesktopConfig = path.join(homeDir, ".config", "Claude", "claude_desktop_config.json");
  }

  return [
    {
      id: "claude-code-mcp",
      kind: "mcp",
      label: "Claude Code (MCP)",
      configPath: path.join(homeDir, ".claude.json"),
      detectDir: path.join(homeDir, ".claude"),
    },
    {
      id: "claude-skill",
      kind: "skill",
      label: "Claude Code (Skill)",
      configPath: path.join(homeDir, ".claude", "skills", SKILL_DIR_NAME, "SKILL.md"),
      detectDir: path.join(homeDir, ".claude"),
    },
    {
      id: "codex-skill",
      kind: "skill",
      label: "Codex / Agent Skill",
      configPath: path.join(homeDir, ".codex", "skills", SKILL_DIR_NAME, "SKILL.md"),
      detectDir: path.join(homeDir, ".codex"),
    },
    {
      id: "cursor-mcp",
      kind: "mcp",
      label: "Cursor (MCP)",
      configPath: path.join(homeDir, ".cursor", "mcp.json"),
      detectDir: path.join(homeDir, ".cursor"),
    },
    {
      id: "claude-desktop-mcp",
      kind: "mcp",
      label: "Claude Desktop (MCP)",
      configPath: claudeDesktopConfig,
      detectDir: path.dirname(claudeDesktopConfig),
    },
  ];
}

function readJsonFile(filePath) {
  if (!fs.existsSync(filePath)) return {};
  const raw = fs.readFileSync(filePath, "utf8").trim();
  if (!raw) return {};
  const parsed = JSON.parse(raw);
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    return parsed;
  }
  throw new Error(`配置文件不是合法的 JSON 对象: ${filePath}`);
}

function writeJsonAtomic(filePath, obj) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmp, `${JSON.stringify(obj, null, 2)}\n`, "utf8");
  fs.renameSync(tmp, filePath);
}

export function buildMcpEntry({
  mcpScriptPath = path.join(__dirname, "mcp-server.mjs"),
  appBin = process.env.EISENHOWER_APP_BIN || "",
} = {}) {
  const entry = {
    command: "node",
    args: [path.resolve(mcpScriptPath)],
  };
  if (appBin && appBin.trim()) {
    entry.env = { EISENHOWER_APP_BIN: path.resolve(appBin.trim()) };
  }
  return entry;
}

/**
 * 将新的 MCP 条目非破坏性地合并到已有条目中：
 * 保留用户在 mcpServers["eisenhower-matrix"] 中已配置的自定义字段与所有 env key
 * （如 API Key、Token、自定义路径、既有 EISENHOWER_APP_BIN），更新时绝不冲掉。
 */
export function mergeMcpEntry(existingEntry, nextEntry) {
  const prev =
    existingEntry && typeof existingEntry === "object" && !Array.isArray(existingEntry)
      ? existingEntry
      : {};
  const prevEnv =
    prev.env && typeof prev.env === "object" && !Array.isArray(prev.env) ? prev.env : {};
  const nextEnv =
    nextEntry.env && typeof nextEntry.env === "object" && !Array.isArray(nextEntry.env)
      ? nextEntry.env
      : {};

  const mergedEnv = { ...prevEnv };
  for (const [k, v] of Object.entries(nextEnv)) {
    if (v !== undefined && v !== null && String(v).trim() !== "") {
      mergedEnv[k] = v;
    }
  }

  const merged = {
    ...prev,
    command: nextEntry.command,
    args: nextEntry.args,
  };
  if (Object.keys(mergedEnv).length > 0) {
    merged.env = mergedEnv;
  } else {
    delete merged.env;
  }
  return merged;
}

export function resolveTargets(target = "all", options = {}) {
  const homeDir = options.homeDir || os.homedir();
  const all = defaultPaths(homeDir, options.platform, options.env);
  if (!target || target === "all") return all;
  const aliases = {
    "claude-code": ["claude-code-mcp", "claude-skill"],
    "claude-desktop": ["claude-desktop-mcp"],
    cursor: ["cursor-mcp"],
    codex: ["codex-skill"],
    mcp: ["claude-code-mcp", "cursor-mcp", "claude-desktop-mcp"],
    skill: ["claude-skill", "codex-skill"],
  };
  const wanted = new Set(aliases[target] ?? [target]);
  const matched = all.filter((t) => wanted.has(t.id));
  if (!matched.length) {
    throw new Error(
      `未知绑定目标: ${target}。可选值：all, mcp, skill, claude-code, claude-code-mcp, claude-skill, codex-skill, cursor-mcp, claude-desktop-mcp`,
    );
  }
  return matched;
}

export function getBindingStatus(options = {}) {
  const homeDir = options.homeDir || os.homedir();
  const targets = defaultPaths(homeDir, options.platform, options.env);
  const mcpScriptPath = path.resolve(options.mcpScriptPath || path.join(__dirname, "mcp-server.mjs"));
  const skillSourcePath = path.resolve(
    options.skillSourcePath || path.join(__dirname, "skill", "SKILL.md"),
  );

  const items = targets.map((t) => {
    const detected = fs.existsSync(t.detectDir) || fs.existsSync(t.configPath);
    let bound = false;
    let detail = "";
    try {
      if (t.kind === "mcp") {
        if (fs.existsSync(t.configPath)) {
          const json = readJsonFile(t.configPath);
          const entry = json?.mcpServers?.[MCP_SERVER_NAME];
          if (entry && typeof entry === "object") {
            bound = true;
            detail = Array.isArray(entry.args) ? entry.args.join(" ") : String(entry.command || "");
          }
        }
      } else {
        if (fs.existsSync(t.configPath)) {
          const content = fs.readFileSync(t.configPath, "utf8");
          bound = content.includes("name: eisenhower-matrix");
          detail = t.configPath;
        }
      }
    } catch (err) {
      detail = `读取失败: ${err.message}`;
    }
    return {
      id: t.id,
      kind: t.kind,
      label: t.label,
      path: t.configPath,
      detected,
      bound,
      detail,
    };
  });

  return {
    mcp_script: mcpScriptPath,
    skill_source: skillSourcePath,
    targets: items,
  };
}

export function bindAgentTargets(target = "all", options = {}) {
  const targets = resolveTargets(target, options);
  const mcpEntry = buildMcpEntry({
    mcpScriptPath: options.mcpScriptPath || path.join(__dirname, "mcp-server.mjs"),
    appBin: options.appBin,
  });
  const skillSourcePath = path.resolve(
    options.skillSourcePath || path.join(__dirname, "skill", "SKILL.md"),
  );
  const skillContent = fs.readFileSync(skillSourcePath, "utf8");

  const results = [];
  for (const t of targets) {
    if (t.kind === "mcp") {
      const json = readJsonFile(t.configPath);
      if (!json.mcpServers || typeof json.mcpServers !== "object" || Array.isArray(json.mcpServers)) {
        json.mcpServers = {};
      }
      json.mcpServers[MCP_SERVER_NAME] = mergeMcpEntry(
        json.mcpServers[MCP_SERVER_NAME],
        mcpEntry,
      );
      writeJsonAtomic(t.configPath, json);
      results.push({ id: t.id, label: t.label, kind: t.kind, path: t.configPath, bound: true });
    } else {
      fs.mkdirSync(path.dirname(t.configPath), { recursive: true });
      fs.writeFileSync(t.configPath, skillContent, "utf8");
      results.push({ id: t.id, label: t.label, kind: t.kind, path: t.configPath, bound: true });
    }
  }
  return { ok: true, action: "bind", count: results.length, results };
}

export function unbindAgentTargets(target = "all", options = {}) {
  const targets = resolveTargets(target, options);
  const results = [];
  for (const t of targets) {
    if (t.kind === "mcp") {
      if (fs.existsSync(t.configPath)) {
        const json = readJsonFile(t.configPath);
        if (json?.mcpServers && Object.prototype.hasOwnProperty.call(json.mcpServers, MCP_SERVER_NAME)) {
          delete json.mcpServers[MCP_SERVER_NAME];
          writeJsonAtomic(t.configPath, json);
        }
      }
      results.push({ id: t.id, label: t.label, kind: t.kind, path: t.configPath, bound: false });
    } else {
      if (fs.existsSync(t.configPath)) {
        fs.rmSync(t.configPath, { force: true });
        const parent = path.dirname(t.configPath);
        try {
          if (fs.readdirSync(parent).length === 0) fs.rmdirSync(parent);
        } catch {
          /* ignore */
        }
      }
      results.push({ id: t.id, label: t.label, kind: t.kind, path: t.configPath, bound: false });
    }
  }
  return { ok: true, action: "unbind", count: results.length, results };
}
