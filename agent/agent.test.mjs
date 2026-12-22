import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  applyAiConfigPatch,
  classifyWithDb,
  normalizeAnthropicEndpoint,
  normalizeOpenAiEndpoint,
  parseScoreReply,
  readAiConfig,
  readAiProfiles,
  resolveApiKey,
} from "./ai.mjs";
import { bindAgentTargets, getBindingStatus, unbindAgentTargets } from "./bind.mjs";
import { EisenhowerBridgeClient } from "./bridge-client.mjs";
import { AgentTaskDb } from "./db.mjs";
import { executeTool, handleRpcMessage } from "./mcp-server.mjs";
import { StandaloneAgentServer } from "./standalone-server.mjs";
import {
  computeSha256,
  detectTerminalTarget,
  downloadPlatformPackage,
  fetchLatestRelease,
  getCurrentVersion,
  isNewerVersion,
  parseExpandedAssetsHtml,
  parseSha256Sums,
  pickPlatformAsset,
  upgradeInstallation,
} from "./updater.mjs";
import { normalizeVersion, syncVersionFiles } from "../scripts/release.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

function tempDbPath() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "eisenhower-agent-test-"));
  return { dir, dbPath: path.join(dir, "tasks.db") };
}

test("StandaloneAgentServer enforces Bearer auth, serves popup HTML, and supports full CRUD", async () => {
  const { dir, dbPath } = tempDbPath();
  const server = new StandaloneAgentServer({ dbPath, port: 0, token: "test-token-123" });
  const { url, token } = await server.start();

  try {
    // Unauthenticated API call is rejected.
    const unauth = await fetch(`${url}/v1/tasks`);
    assert.equal(unauth.status, 401);

    // Static popup page is served.
    const page = await fetch(`${url}/?mode=agent-popup&token=${token}`);
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.match(html, /<!doctype html>/i);

    const headers = {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
    };

    // Create task using importance/urgency scores (should auto-map to Q1).
    const createRes = await fetch(`${url}/v1/tasks`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        title: "修复生产接口超时",
        description: "Agent 从告警对话提取",
        importance_score: 3.8,
        urgency_score: 3.7,
        due_at: Date.now() - 60_000,
      }),
    });
    assert.equal(createRes.status, 200);
    const created = await createRes.json();
    assert.equal(created.task.quadrant, 1);

    // Context snapshot includes stats, overdue list, and quadrant buckets.
    const ctxRes = await fetch(`${url}/v1/context`, { headers });
    const ctx = await ctxRes.json();
    assert.equal(ctx.stats.pending, 1);
    assert.equal(ctx.overdue.length, 1);
    assert.equal(ctx.quadrants[0].pending_count, 1);

    // Patch task to move to Q2 and clear due_at.
    const patchRes = await fetch(`${url}/v1/tasks/${created.task.id}`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ quadrant: 2, due_at: null, done: true }),
    });
    const patched = await patchRes.json();
    assert.equal(patched.task.quadrant, 2);
    assert.equal(patched.task.due_at, null);
    assert.equal(patched.task.done, true);
  } finally {
    await server.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("MCP propose_changes + popup wait=true delivers user confirmation back to Agent", async () => {
  const { dir, dbPath } = tempDbPath();
  const client = new EisenhowerBridgeClient({ dbPath, preferStandalone: true });

  try {
    const ep = await client.ensureConnected();

    // Agent proposes 2 tasks and blocks waiting for user confirmation in the popup.
    const proposalPromise = executeTool(client, "eisenhower_propose_changes", {
      title: "确认从会议记录提取的任务",
      message: "我整理了 2 条待办，请微调象限并确认",
      proposals: [
        {
          id: "p-1",
          action: "create",
          title: "发布 Agent 友好版 v3.5",
          quadrant: 1,
          priority: 90,
          reason: "本周核心目标",
        },
        {
          id: "p-2",
          action: "create",
          title: "整理可选 UI 配色",
          quadrant: 4,
          priority: 20,
          reason: "低优先级美化",
        },
      ],
      wait: true,
      timeout_ms: 10_000,
      no_browser: true,
    });

    // Wait briefly for the popup state to be registered.
    let popupState;
    for (let i = 0; i < 20; i++) {
      const res = await fetch(`${ep.url}/v1/popup/state`, {
        headers: { Authorization: `Bearer ${ep.token}` },
      });
      popupState = await res.json();
      if (popupState.waiting && popupState.proposals.length === 2) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(popupState.mode, "review");
    assert.equal(popupState.proposals.length, 2);

    // Simulate user accepting only p-1 (tweaked to Q2) and rejecting p-2 with a note to Agent.
    const submitRes = await fetch(`${ep.url}/v1/popup/submit`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${ep.token}`,
      },
      body: JSON.stringify({
        session_id: popupState.session_id,
        action: "submitted",
        note: "第一条放到 Q2，第二条先不做，帮我写一下发布日志",
        selected_task_ids: [],
        accepted_proposals: [{ ...popupState.proposals[0], quadrant: 2 }],
        rejected_count: 1,
        close_after: false,
      }),
    });
    assert.equal(submitRes.status, 200);

    // Agent's blocking MCP tool call resolves immediately with the user's result!
    const agentAnswer = await proposalPromise;
    assert.equal(agentAnswer.status, "submitted");
    assert.equal(agentAnswer.result.applied_tasks.length, 1);
    assert.equal(agentAnswer.result.applied_tasks[0].quadrant, 2);
    assert.equal(agentAnswer.result.rejected_count, 1);
    assert.match(agentAnswer.result.note, /发布日志/);

    // Verify event log and persisted database state.
    const events = await executeTool(client, "eisenhower_poll_events", { since_seq: 0 });
    assert.equal(events.events.length, 1);
    assert.equal(events.events[0].kind, "popup_submitted");

    const listed = await executeTool(client, "eisenhower_list_tasks", { quadrant: 2 });
    assert.equal(listed.count, 1);
    assert.equal(listed.tasks[0].title, "发布 Agent 友好版 v3.5");
  } finally {
    await client.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("MCP stdio server speaks valid JSON-RPC 2.0 end-to-end", async () => {
  const { dir, dbPath } = tempDbPath();
  const child = spawn(process.execPath, [path.join(REPO_ROOT, "agent/mcp-server.mjs")], {
    env: {
      ...process.env,
      EISENHOWER_DB_PATH: dbPath,
      EISENHOWER_DATA_DIR: dir,
    },
    stdio: ["pipe", "pipe", "pipe"],
  });

  const responses = [];
  let pendingResolve = null;
  let buf = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    buf += chunk;
    while (buf.includes("\n")) {
      const idx = buf.indexOf("\n");
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      responses.push(JSON.parse(line));
      if (pendingResolve) {
        const fn = pendingResolve;
        pendingResolve = null;
        fn();
      }
    }
  });

  async function rpc(msg) {
    const targetCount = responses.length + 1;
    child.stdin.write(`${JSON.stringify(msg)}\n`);
    while (responses.length < targetCount) {
      await new Promise((r) => {
        pendingResolve = r;
        setTimeout(r, 2000);
      });
    }
    return responses[targetCount - 1];
  }

  try {
    const init = await rpc({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
    assert.equal(init.result.serverInfo.name, "eisenhower-matrix");

    const tools = await rpc({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    const names = tools.result.tools.map((t) => t.name);
    assert.ok(names.includes("eisenhower_open_popup"));
    assert.ok(names.includes("eisenhower_propose_changes"));
    assert.ok(names.includes("eisenhower_get_context"));

    const created = await rpc({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "eisenhower_create_tasks",
        arguments: {
          tasks: [{ title: "MCP 端到端验证任务", quadrant: 1 }],
        },
      },
    });
    const createdBody = JSON.parse(created.result.content[0].text);
    assert.equal(createdBody.count, 1);

    const ctxRes = await rpc({
      jsonrpc: "2.0",
      id: 4,
      method: "resources/read",
      params: { uri: "eisenhower://context" },
    });
    const ctx = JSON.parse(ctxRes.result.contents[0].text);
    assert.equal(ctx.stats.total, 1);
  } finally {
    child.stdin.end();
    await new Promise((r) => child.once("exit", r));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("handleRpcMessage handles prompts/list and prompts/get", async () => {
  const { dir, dbPath } = tempDbPath();
  const client = new EisenhowerBridgeClient({ dbPath, preferStandalone: true });
  try {
    const list = await handleRpcMessage(client, { jsonrpc: "2.0", id: 10, method: "prompts/list" });
    assert.equal(list.result.prompts.length, 2);
    const prompt = await handleRpcMessage(client, {
      jsonrpc: "2.0",
      id: 11,
      method: "prompts/get",
      params: { name: "capture-from-chat", arguments: { topic: "Q4 规划" } },
    });
    assert.match(prompt.result.messages[0].content.text, /Q4 规划/);
  } finally {
    await client.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("updater compares semver, selects platform assets, and parses GitHub release payload", async () => {
  assert.equal(isNewerVersion("v3.5.0", "3.4.4"), true);
  assert.equal(isNewerVersion("3.4.4", "3.4.4"), false);
  assert.equal(isNewerVersion("3.4.3", "3.4.4"), false);
  assert.equal(isNewerVersion("3.5.0", "3.5.0-rc.1"), true);
  assert.equal(isNewerVersion("3.5.0-rc.1", "3.5.0"), false);

  const assets = [
    { name: "Eisenhower_3.5.0_x64-setup.exe", browser_download_url: "https://example.test/win.exe" },
    { name: "Eisenhower_3.5.0_aarch64.dmg", browser_download_url: "https://example.test/mac-arm.dmg" },
    { name: "Eisenhower_3.5.0_amd64.AppImage", browser_download_url: "https://example.test/linux.AppImage" },
    { name: "eisenhower-3.5.0-release.apk", browser_download_url: "https://example.test/app.apk" },
  ];
  assert.equal(pickPlatformAsset(assets, "win32", "x64")?.url, "https://example.test/win.exe");
  assert.equal(pickPlatformAsset(assets, "darwin", "arm64")?.url, "https://example.test/mac-arm.dmg");
  assert.equal(pickPlatformAsset(assets, "linux", "x64")?.url, "https://example.test/linux.AppImage");
  assert.equal(pickPlatformAsset(assets, "android", "arm64")?.url, "https://example.test/app.apk");

  const info = await fetchLatestRelease({
    currentVersion: "3.4.4",
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      async json() {
        return {
          tag_name: "v3.5.0",
          html_url: "https://github.com/BevalZ/Eisenhower-matrix/releases/tag/v3.5.0",
          body: "新增自动更新与 MCP/Skill 绑定",
          published_at: "2026-12-21T00:00:00Z",
          assets,
        };
      },
    }),
  });
  assert.equal(info.has_update, true);
  assert.equal(info.latest_version, "3.5.0");
  assert.match(info.notes, /MCP\/Skill/);

  // Rate-limited API (403) falls back to releases/latest redirect URL + expanded_assets HTML.
  const fallbackInfo = await fetchLatestRelease({
    currentVersion: "3.4.4",
    platform: "linux",
    arch: "x64",
    fetchImpl: async (url) => {
      if (url.includes("api.github.com")) {
        return { ok: false, status: 403 };
      }
      if (url.includes("expanded_assets")) {
        return {
          ok: true,
          status: 200,
          async text() {
            return `<a href="/BevalZ/Eisenhower-matrix/releases/download/v3.6.0/Eisenhower%20Matrix_3.6.0_amd64.AppImage">dl</a>`;
          },
        };
      }
      return {
        ok: false,
        status: 302,
        headers: new Headers({
          location: "https://github.com/BevalZ/Eisenhower-matrix/releases/tag/v3.6.0",
        }),
      };
    },
  });
  assert.equal(fallbackInfo.latest_version, "3.6.0");
  assert.equal(fallbackInfo.asset_name, "Eisenhower Matrix_3.6.0_amd64.AppImage");
  assert.equal(
    fallbackInfo.download_url,
    "https://github.com/BevalZ/Eisenhower-matrix/releases/download/v3.6.0/Eisenhower%20Matrix_3.6.0_amd64.AppImage",
  );
  assert.equal(parseExpandedAssetsHtml("").length, 0);
  assert.equal(fallbackInfo.has_update, true);
  assert.equal(fallbackInfo.latest_version, "3.6.0");
  assert.equal(
    fallbackInfo.release_url,
    "https://github.com/BevalZ/Eisenhower-matrix/releases/tag/v3.6.0",
  );
});

test("detectTerminalTarget and downloadPlatformPackage select and fetch OS-specific installers", async () => {
  const macArm = detectTerminalTarget("darwin", "arm64", { SHELL: "/bin/zsh" });
  assert.equal(macArm.os, "macos");
  assert.match(macArm.recommended_format, /Apple Silicon/);

  const win = detectTerminalTarget("win32", "x64", { PSModulePath: "C:\\Windows" });
  assert.equal(win.os, "windows");

  const wsl = detectTerminalTarget("linux", "x64", { WSL_DISTRO_NAME: "Ubuntu" });
  assert.equal(wsl.is_wsl, true);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "eisenhower-fetch-test-"));
  try {
    const assets = [
      { name: "Eisenhower_3.5.0_x64-setup.exe", browser_download_url: "https://dl.test/win-setup.exe" },
      { name: "Eisenhower_3.5.0_x64_portable.exe", browser_download_url: "https://dl.test/win-portable.exe" },
      { name: "Eisenhower_3.5.0_aarch64.dmg", browser_download_url: "https://dl.test/mac-arm64.dmg" },
      { name: "Eisenhower_3.5.0_x64.dmg", browser_download_url: "https://dl.test/mac-x64.dmg" },
      { name: "Eisenhower_3.5.0_amd64.AppImage", browser_download_url: "https://dl.test/linux.AppImage" },
      { name: "Eisenhower_3.5.0_amd64.deb", browser_download_url: "https://dl.test/linux.deb" },
    ];
    assert.equal(
      pickPlatformAsset(assets, "win32", "x64", { prefer: "portable" })?.name,
      "Eisenhower_3.5.0_x64_portable.exe",
    );
    assert.equal(
      pickPlatformAsset(assets, "linux", "x64", { prefer: "deb" })?.name,
      "Eisenhower_3.5.0_amd64.deb",
    );
    assert.equal(
      pickPlatformAsset(assets, "darwin", "x64")?.name,
      "Eisenhower_3.5.0_x64.dmg",
    );

    const fakeFetch = async (url) => {
      if (url.includes("api.github.com")) {
        return {
          ok: true,
          status: 200,
          async json() {
            return {
              tag_name: "v3.5.0",
              html_url: "https://github.com/BevalZ/Eisenhower-matrix/releases/tag/v3.5.0",
              assets,
            };
          },
        };
      }
      return {
        ok: true,
        status: 200,
        async arrayBuffer() {
          return new TextEncoder().encode(`binary-from:${url}`).buffer;
        },
      };
    };

    const linuxRes = await downloadPlatformPackage({
      destDir: tmpDir,
      platform: "linux",
      arch: "x64",
      fetchImpl: fakeFetch,
    });
    assert.equal(linuxRes.ok, true);
    assert.equal(linuxRes.asset_name, "Eisenhower_3.5.0_amd64.AppImage");
    assert.equal(fs.readFileSync(linuxRes.saved_path, "utf8"), "binary-from:https://dl.test/linux.AppImage");

    const macRes = await downloadPlatformPackage({
      destDir: tmpDir,
      platform: "darwin",
      arch: "arm64",
      fetchImpl: fakeFetch,
    });
    assert.equal(macRes.asset_name, "Eisenhower_3.5.0_aarch64.dmg");

    const winRes = await downloadPlatformPackage({
      destDir: tmpDir,
      platform: "win32",
      arch: "x64",
      prefer: "portable",
      fetchImpl: fakeFetch,
    });
    assert.equal(winRes.asset_name, "Eisenhower_3.5.0_x64_portable.exe");

    // Verify terminal one-command upgradeInstallation installs Linux AppImage and syncs MCP/Skill bindings.
    const upgradeHome = fs.mkdtempSync(path.join(os.tmpdir(), "eisenhower-upgrade-home-"));
    try {
      const upgradeRes = await upgradeInstallation({
        repoRoot: tmpDir, // no .git / package.json, exercises download + install + binding sync cleanly
        destDir: path.join(tmpDir, "dl"),
        installDir: path.join(upgradeHome, ".local", "bin"),
        platform: "linux",
        arch: "x64",
        homeDir: upgradeHome,
        bindAll: true,
        fetchImpl: fakeFetch,
      });
      assert.equal(upgradeRes.ok, true);
      assert.equal(upgradeRes.to_version, "3.5.0");
      assert.equal(upgradeRes.app.status, "installed");
      assert.equal(fs.existsSync(upgradeRes.installed_bin), true);
      assert.equal(upgradeRes.bindings.status, "synced");
      const claudeCfg = JSON.parse(fs.readFileSync(path.join(upgradeHome, ".claude.json"), "utf8"));
      assert.equal(
        claudeCfg.mcpServers["eisenhower-matrix"].env.EISENHOWER_APP_BIN,
        upgradeRes.installed_bin,
      );
    } finally {
      fs.rmSync(upgradeHome, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("bindAgentTargets and unbindAgentTargets preserve unrelated MCP entries and manage SKILL.md", () => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "eisenhower-bind-test-"));
  try {
    const claudeJson = path.join(homeDir, ".claude.json");
    fs.writeFileSync(
      claudeJson,
      JSON.stringify({ theme: "dark", mcpServers: { existing: { command: "echo" } } }),
      "utf8",
    );

    const bound = bindAgentTargets("all", {
      homeDir,
      platform: "linux",
      appBin: "/opt/eisenhower/eisenhower-matrix",
    });
    assert.equal(bound.ok, true);
    assert.equal(bound.count, 5);

    const status = getBindingStatus({ homeDir, platform: "linux" });
    assert.equal(status.targets.every((t) => t.bound), true);

    const merged = JSON.parse(fs.readFileSync(claudeJson, "utf8"));
    assert.equal(merged.theme, "dark");
    assert.equal(merged.mcpServers.existing.command, "echo");
    assert.equal(merged.mcpServers["eisenhower-matrix"].command, "node");
    assert.equal(
      merged.mcpServers["eisenhower-matrix"].env.EISENHOWER_APP_BIN,
      "/opt/eisenhower/eisenhower-matrix",
    );

    const skillFile = path.join(homeDir, ".claude", "skills", "eisenhower-matrix", "SKILL.md");
    assert.match(fs.readFileSync(skillFile, "utf8"), /name: eisenhower-matrix/);

    const unbound = unbindAgentTargets("all", { homeDir, platform: "linux" });
    assert.equal(unbound.ok, true);

    const after = JSON.parse(fs.readFileSync(claudeJson, "utf8"));
    assert.equal(after.mcpServers.existing.command, "echo");
    assert.equal(after.mcpServers["eisenhower-matrix"], undefined);
    assert.equal(fs.existsSync(skillFile), false);
  } finally {
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("dynamic decision model configuration via MCP supports port, custom protocol, capabilities, and reasoning models", async () => {
  assert.equal(normalizeOpenAiEndpoint("http://127.0.0.1:11434"), "http://127.0.0.1:11434/v1/chat/completions");
  assert.equal(normalizeOpenAiEndpoint("http://127.0.0.1:11434/v1"), "http://127.0.0.1:11434/v1/chat/completions");
  assert.equal(normalizeAnthropicEndpoint("https://api.anthropic.com"), "https://api.anthropic.com/v1/messages");
  assert.deepEqual(
    parseScoreReply('<think>draft {wrong: true}</think>\n```json\n{"importance": 3.5, "urgency": 2.8}\n```'),
    { importance: 3.5, urgency: 2.8 },
  );

  const { dir, dbPath } = tempDbPath();
  const client = new EisenhowerBridgeClient({ dbPath, preferStandalone: true });
  try {
    // 1. Fresh DB has no built-in JevAI key and defaults to non-hardcoded OpenAI-compatible mode.
    const initial = await executeTool(client, "eisenhower_get_ai_config", {});
    assert.equal(initial.jevai_key_configured, false);
    assert.equal(initial.openai_key_configured, false);
    assert.equal(initial.anthropic_key_configured, false);
    assert.equal(initial.configured, false);

    // 2. Agent configures local decision model by port + model + natural-language capabilities.
    const configured = await executeTool(client, "eisenhower_configure_ai_model", {
      port: 11434,
      model: "qwen3:8b",
      capabilities: "偏向研发架构与线上稳定性，行政杂务优先放到 Q3/Q4",
      api_key: "sk-local-secret-should-not-echo",
    });
    assert.equal(configured.ok, true);
    assert.equal(configured.config.provider, "openai");
    assert.equal(configured.config.base_url, "http://127.0.0.1:11434/v1");
    assert.equal(configured.config.model, "qwen3:8b");
    assert.match(configured.config.capabilities, /线上稳定性/);
    assert.equal(configured.config.api_key_configured, true);
    assert.equal(JSON.stringify(configured).includes("sk-local-secret-should-not-echo"), false);

    // 3. Switch to Anthropic protocol via model name inference + custom endpoint.
    const anthropicRes = await executeTool(client, "eisenhower_configure_ai_model", {
      base_url: "http://127.0.0.1:8088",
      model: "claude-sonnet-5-5",
      capabilities: "聚焦长期高价值战略目标",
    });
    assert.equal(anthropicRes.config.provider, "anthropic");
    assert.equal(anthropicRes.config.base_url, "http://127.0.0.1:8088");

    // 4. Verify direct multi-protocol classifyWithDb against mock fetch (OpenAI reasoning + Anthropic + custom SystemOne).
    const db = new AgentTaskDb(dbPath);
    try {
      applyAiConfigPatch(db, {
        provider: "openai",
        port: 8000,
        model: "deepseek-r1",
        capabilities: "重视生产故障",
      });
      let seenPrompt = "";
      const r1 = await classifyWithDb(db, "修复生产支付超时", {
        fetchImpl: async (url, init) => {
          assert.equal(url, "http://127.0.0.1:8000/v1/chat/completions");
          const body = JSON.parse(init.body);
          seenPrompt = body.messages[0].content;
          return {
            ok: true,
            status: 200,
            async json() {
              return {
                choices: [
                  { message: { content: '<think>分析中 {x:1}</think>{"importance": 3.8, "urgency": 3.9}' } },
                ],
              };
            },
          };
        },
      });
      assert.match(seenPrompt, /重视生产故障/);
      assert.equal(r1.quadrant, 1);

      applyAiConfigPatch(db, {
        provider: "anthropic",
        base_url: "http://127.0.0.1:9000",
        model: "claude-sonnet-5-5",
        api_key: "sk-ant-test",
      });
      const r2 = await classifyWithDb(db, "季度架构演进规划", {
        fetchImpl: async (url, init) => {
          assert.equal(url, "http://127.0.0.1:9000/v1/messages");
          assert.equal(init.headers["x-api-key"], "sk-ant-test");
          return {
            ok: true,
            status: 200,
            async json() {
              return {
                content: [{ type: "text", text: '{"importance": 3.5, "urgency": 1.2}' }],
              };
            },
          };
        },
      });
      assert.equal(r2.quadrant, 2);

      // Custom JevAI/SystemOne endpoint (no hardcoded URL or model).
      applyAiConfigPatch(db, {
        provider: "jevai",
        base_url: "http://127.0.0.1:9100/custom/decision",
        model: "my-decision-v2",
      });
      const r3 = await classifyWithDb(db, "回复普通推广邮件", {
        fetchImpl: async (url, init) => {
          assert.equal(url, "http://127.0.0.1:9100/custom/decision");
          assert.equal(JSON.parse(init.body).model, "my-decision-v2");
          return {
            ok: true,
            status: 200,
            async json() {
              return { answers: { importance: { score: 0.8 }, urgency: { score: 1.0 } } };
            },
          };
        },
      });
      assert.equal(r3.quadrant, 4);

      const finalCfg = readAiConfig(db);
      assert.equal(finalCfg.model, "my-decision-v2");
    } finally {
      db.close();
    }
  } finally {
    await client.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("re-binding and upgradeInstallation never overwrite existing MCP env keys or saved AI keys", async () => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "eisenhower-preserve-keys-"));
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "eisenhower-preserve-work-"));
  const dbPath = path.join(workDir, "tasks.db");

  try {
    // 1. Pre-populate ~/.claude.json with custom API keys, tokens, custom fields, and prior EISENHOWER_APP_BIN.
    const claudeJson = path.join(homeDir, ".claude.json");
    fs.writeFileSync(
      claudeJson,
      JSON.stringify({
        mcpServers: {
          "eisenhower-matrix": {
            command: "node",
            args: ["/old/mcp-server.mjs"],
            timeout: 60000,
            env: {
              OPENAI_API_KEY: "sk-user-openai-key",
              ANTHROPIC_API_KEY: "sk-user-anthropic-key",
              EISENHOWER_AGENT_TOKEN: "tok-keep-123",
              EISENHOWER_APP_BIN: "/custom/bin/eisenhower-matrix",
            },
          },
        },
      }),
      "utf8",
    );

    // 2. Re-bind without passing appBin: must preserve existing env keys AND existing EISENHOWER_APP_BIN.
    bindAgentTargets("claude-code-mcp", { homeDir, platform: "linux" });
    let cfg = JSON.parse(fs.readFileSync(claudeJson, "utf8"));
    assert.equal(cfg.mcpServers["eisenhower-matrix"].timeout, 60000);
    assert.equal(cfg.mcpServers["eisenhower-matrix"].env.OPENAI_API_KEY, "sk-user-openai-key");
    assert.equal(cfg.mcpServers["eisenhower-matrix"].env.ANTHROPIC_API_KEY, "sk-user-anthropic-key");
    assert.equal(cfg.mcpServers["eisenhower-matrix"].env.EISENHOWER_AGENT_TOKEN, "tok-keep-123");
    assert.equal(
      cfg.mcpServers["eisenhower-matrix"].env.EISENHOWER_APP_BIN,
      "/custom/bin/eisenhower-matrix",
    );

    // 3. upgradeInstallation with skipApp=true still preserves all env keys and existing EISENHOWER_APP_BIN.
    const upgradeSkipApp = await upgradeInstallation({
      repoRoot: workDir,
      skipGit: true,
      skipBuild: true,
      skipApp: true,
      homeDir,
      platform: "linux",
      arch: "x64",
    });
    assert.equal(upgradeSkipApp.bindings.status, "synced");
    cfg = JSON.parse(fs.readFileSync(claudeJson, "utf8"));
    assert.equal(cfg.mcpServers["eisenhower-matrix"].env.OPENAI_API_KEY, "sk-user-openai-key");
    assert.equal(
      cfg.mcpServers["eisenhower-matrix"].env.EISENHOWER_APP_BIN,
      "/custom/bin/eisenhower-matrix",
    );

    // 4. upgradeInstallation with new app binary updates EISENHOWER_APP_BIN while keeping all other env keys.
    const fakeFetch = async (url) => {
      if (url.includes("api.github.com")) {
        return {
          ok: true,
          status: 200,
          async json() {
            return {
              tag_name: "v3.5.3",
              html_url: "https://github.com/BevalZ/Eisenhower-matrix/releases/tag/v3.5.3",
              assets: [
                {
                  name: "Eisenhower_3.5.3_amd64.AppImage",
                  browser_download_url: "https://dl.test/linux.AppImage",
                },
              ],
            };
          },
        };
      }
      return {
        ok: true,
        status: 200,
        async arrayBuffer() {
          return new TextEncoder().encode("appimage-binary").buffer;
        },
      };
    };
    const upgradeWithApp = await upgradeInstallation({
      repoRoot: workDir,
      destDir: path.join(workDir, "dl"),
      installDir: path.join(homeDir, ".local", "bin"),
      skipGit: true,
      skipBuild: true,
      homeDir,
      platform: "linux",
      arch: "x64",
      fetchImpl: fakeFetch,
    });
    assert.equal(upgradeWithApp.app.status, "installed");
    cfg = JSON.parse(fs.readFileSync(claudeJson, "utf8"));
    assert.equal(cfg.mcpServers["eisenhower-matrix"].env.OPENAI_API_KEY, "sk-user-openai-key");
    assert.equal(cfg.mcpServers["eisenhower-matrix"].env.ANTHROPIC_API_KEY, "sk-user-anthropic-key");
    assert.equal(cfg.mcpServers["eisenhower-matrix"].env.EISENHOWER_AGENT_TOKEN, "tok-keep-123");
    assert.equal(
      cfg.mcpServers["eisenhower-matrix"].env.EISENHOWER_APP_BIN,
      upgradeWithApp.installed_bin,
    );

    // 5. Updating AI model settings without providing api_key preserves saved DB key.
    const db = new AgentTaskDb(dbPath);
    try {
      applyAiConfigPatch(db, {
        provider: "openai",
        port: 11434,
        model: "qwen3:8b",
        api_key: "sk-db-saved-key",
      });
      applyAiConfigPatch(db, {
        model: "qwen3:14b",
        api_key: "",
      });
      const row = db.conn.prepare("SELECT value FROM settings WHERE key = ?").get("openai_api_key");
      assert.equal(row?.value, "sk-db-saved-key");
      assert.equal(readAiConfig(db).openai_key_configured, true);
    } finally {
      db.close();
    }
  } finally {
    fs.rmSync(homeDir, { recursive: true, force: true });
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test("Agent task queries default to pending tasks and only return completed tasks when explicitly hinted", async () => {
  const { dir, dbPath } = tempDbPath();
  const client = new EisenhowerBridgeClient({ dbPath, preferStandalone: true });

  try {
    const ep = await client.ensureConnected();
    const headers = {
      "Content-Type": "application/json",
      Authorization: `Bearer ${ep.token}`,
    };

    // Create 1 pending task and 1 completed task.
    const created = await executeTool(client, "eisenhower_create_tasks", {
      tasks: [
        { title: "未完成核心任务", quadrant: 1 },
        { title: "已完成历史任务", quadrant: 1 },
      ],
    });
    const pendingTask = created.created[0];
    const doneTask = created.created[1];
    await executeTool(client, "eisenhower_update_task", { id: doneTask.id, done: true });

    // 1. Default HTTP /v1/tasks returns only pending tasks.
    const defaultHttp = await (await fetch(`${ep.url}/v1/tasks`, { headers })).json();
    assert.equal(defaultHttp.count, 1);
    assert.equal(defaultHttp.tasks[0].id, pendingTask.id);
    assert.equal(defaultHttp.tasks[0].done, false);

    // 2. HTTP /v1/tasks?include_done=true and ?done=all return both.
    const incHttp = await (await fetch(`${ep.url}/v1/tasks?include_done=true`, { headers })).json();
    assert.equal(incHttp.count, 2);
    const allHttp = await (await fetch(`${ep.url}/v1/tasks?done=all`, { headers })).json();
    assert.equal(allHttp.count, 2);

    // 3. HTTP /v1/tasks?done=true returns only completed tasks.
    const doneHttp = await (await fetch(`${ep.url}/v1/tasks?done=true`, { headers })).json();
    assert.equal(doneHttp.count, 1);
    assert.equal(doneHttp.tasks[0].id, doneTask.id);

    // 4. MCP eisenhower_list_tasks defaults to pending only.
    const mcpDefault = await executeTool(client, "eisenhower_list_tasks", {});
    assert.equal(mcpDefault.count, 1);
    assert.equal(mcpDefault.tasks[0].id, pendingTask.id);

    // 5. MCP eisenhower_list_tasks with done=true or include_done=true honors explicit completed hints.
    const mcpDone = await executeTool(client, "eisenhower_list_tasks", { done: true });
    assert.equal(mcpDone.count, 1);
    assert.equal(mcpDone.tasks[0].id, doneTask.id);

    const mcpIncludeDone = await executeTool(client, "eisenhower_list_tasks", { include_done: true });
    assert.equal(mcpIncludeDone.count, 2);

    // 6. MCP eisenhower_get_context defaults to pending only, include_done=true includes completed.
    const ctxDefault = await executeTool(client, "eisenhower_get_context", {});
    assert.equal(ctxDefault.quadrants[0].tasks.length, 1);
    assert.equal(ctxDefault.quadrants[0].tasks[0].id, pendingTask.id);

    const ctxIncludeDone = await executeTool(client, "eisenhower_get_context", { include_done: true });
    assert.equal(ctxIncludeDone.quadrants[0].tasks.length, 2);

    // 7. MCP resource eisenhower://tasks defaults to pending only.
    const resTasks = await handleRpcMessage(client, {
      jsonrpc: "2.0",
      id: 99,
      method: "resources/read",
      params: { uri: "eisenhower://tasks" },
    });
    const resParsed = JSON.parse(resTasks.result.contents[0].text);
    assert.equal(resParsed.count, 1);
    assert.equal(resParsed.tasks[0].id, pendingTask.id);
  } finally {
    await client.close();
  }

  // 8. CLI `list` defaults to pending only; `--done true` and `--include-done` honor explicit hints.
  const runCli = (args) =>
    new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [path.join(REPO_ROOT, "agent/cli.mjs"), ...args], {
        env: { ...process.env, EISENHOWER_DB_PATH: dbPath, EISENHOWER_DATA_DIR: dir },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let out = "";
      let err = "";
      child.stdout.on("data", (c) => (out += c));
      child.stderr.on("data", (c) => (err += c));
      child.once("exit", (code) => {
        if (code !== 0) reject(new Error(`CLI failed (${code}): ${err}`));
        else resolve(JSON.parse(out));
      });
    });

  try {
    const cliDefault = await runCli(["list", "--db", dbPath]);
    assert.equal(cliDefault.count, 1);
    assert.equal(cliDefault.tasks[0].done, false);

    const cliDone = await runCli(["list", "--db", dbPath, "--done", "true"]);
    assert.equal(cliDone.count, 1);
    assert.equal(cliDone.tasks[0].done, true);

    const cliIncludeDone = await runCli(["list", "--db", dbPath, "--include-done"]);
    assert.equal(cliIncludeDone.count, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("resolveApiKey cascades SQLite -> env -> OS keyring and surfaces clear guidance when keyring is unreadable", async () => {
  const { dir, dbPath } = tempDbPath();
  const db = new AgentTaskDb(dbPath);
  try {
    // 1. OS keyring fallback when desktop migrated key (<slot>_set = 1, plaintext cleared).
    db.conn.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('anthropic_api_key_set', '1')").run();
    const fromKeyring = resolveApiKey(db, "anthropic", {
      env: {},
      keyringLookup: (service, account) => {
        assert.equal(service, "com.eisenhower.app");
        assert.equal(account, "anthropic_api_key");
        return "sk-ant-from-keyring";
      },
    });
    assert.equal(fromKeyring, "sk-ant-from-keyring");

    // 2. Environment variable takes precedence over keyring.
    const fromEnv = resolveApiKey(db, "anthropic", {
      env: { ANTHROPIC_API_KEY: "sk-ant-from-env" },
      keyringLookup: () => "sk-ant-from-keyring",
    });
    assert.equal(fromEnv, "sk-ant-from-env");

    // 3. SQLite plaintext takes highest precedence.
    db.conn.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('anthropic_api_key', 'sk-ant-from-db')").run();
    const fromDb = resolveApiKey(db, "anthropic", {
      env: { ANTHROPIC_API_KEY: "sk-ant-from-env" },
      keyringLookup: () => "sk-ant-from-keyring",
    });
    assert.equal(fromDb, "sk-ant-from-db");

    // 4. classifyWithDb uses keyring key when SQLite plaintext is absent.
    db.conn.prepare("DELETE FROM settings WHERE key = 'anthropic_api_key'").run();
    applyAiConfigPatch(db, {
      provider: "anthropic",
      model: "claude-sonnet-5-5",
    });
    let sentHeaderKey = "";
    const okRes = await classifyWithDb(db, "紧急安全修复", {
      env: {},
      keyringLookup: () => "sk-ant-keyring-secret",
      fetchImpl: async (_url, init) => {
        sentHeaderKey = init.headers["x-api-key"];
        return {
          ok: true,
          status: 200,
          async json() {
            return { content: [{ type: "text", text: '{"importance":4,"urgency":4}' }] };
          },
        };
      },
    });
    assert.equal(sentHeaderKey, "sk-ant-keyring-secret");
    assert.equal(okRes.quadrant, 1);

    // 5. Clear Chinese guidance when keyring cannot be read in standalone mode.
    await assert.rejects(
      () =>
        classifyWithDb(db, "紧急安全修复", {
          env: {},
          keyringLookup: () => null,
        }),
      /系统凭据库.*ANTHROPIC_API_KEY/,
    );

    // 6. JevAI env fallback supports JEVAI_API_KEY and EISENHOWER_API_KEY.
    assert.equal(
      resolveApiKey(db, "jevai", { env: { EISENHOWER_API_KEY: "jev-fallback" }, keyringLookup: () => null }),
      "jev-fallback",
    );
    assert.equal(
      readAiConfig(db, { env: { OPENAI_API_KEY: "sk-env-openai" } }).openai_key_configured,
      true,
    );
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("AI provider switching remembers independent base_url and model profiles without leaking", () => {
  const { dir, dbPath } = tempDbPath();
  const db = new AgentTaskDb(dbPath);
  try {
    // Legacy DB without profile keys still exposes active provider profile.
    db.conn.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('ai_provider', 'openai')").run();
    db.conn
      .prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('ai_base_url', 'http://127.0.0.1:11434/v1')")
      .run();
    db.conn.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('ai_model', 'qwen3:8b')").run();

    const legacyProfiles = readAiProfiles(db);
    assert.deepEqual(legacyProfiles.openai, {
      base_url: "http://127.0.0.1:11434/v1",
      model: "qwen3:8b",
    });
    assert.deepEqual(legacyProfiles.anthropic, { base_url: "", model: "" });

    // Switch to anthropic without passing base_url: must not leak OpenAI URL and must persist OpenAI profile.
    const anthropicCfg = applyAiConfigPatch(db, {
      provider: "anthropic",
      model: "claude-sonnet-5-5",
    });
    assert.equal(anthropicCfg.provider, "anthropic");
    assert.equal(anthropicCfg.base_url, "");
    assert.equal(anthropicCfg.model, "claude-sonnet-5-5");
    assert.deepEqual(anthropicCfg.profiles.openai, {
      base_url: "http://127.0.0.1:11434/v1",
      model: "qwen3:8b",
    });
    assert.deepEqual(anthropicCfg.profiles.anthropic, {
      base_url: "",
      model: "claude-sonnet-5-5",
    });

    // Switch back to openai without base_url or model: automatically restores saved OpenAI profile.
    const restoredOpenAi = applyAiConfigPatch(db, { provider: "openai" });
    assert.equal(restoredOpenAi.provider, "openai");
    assert.equal(restoredOpenAi.base_url, "http://127.0.0.1:11434/v1");
    assert.equal(restoredOpenAi.model, "qwen3:8b");
    assert.deepEqual(restoredOpenAi.profiles.anthropic, {
      base_url: "",
      model: "claude-sonnet-5-5",
    });
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("MCP initialize reports dynamic version matching package.json", async () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8"));
  assert.equal(getCurrentVersion(), pkg.version);

  const { dir, dbPath } = tempDbPath();
  const client = new EisenhowerBridgeClient({ dbPath, preferStandalone: true });
  try {
    const res = await handleRpcMessage(client, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {},
    });
    assert.equal(res.result.serverInfo.version, pkg.version);
  } finally {
    await client.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("downloadPlatformPackage verifies SHA256SUMS.txt, rejects tampering, and scripts/release.mjs syncs 4 version files", async () => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "eisenhower-sha-release-"));
  try {
    const payload = Buffer.from("verified-appimage-content");
    const goodHash = computeSha256(payload);
    const parsed = parseSha256Sums(`${goodHash}  Eisenhower.Matrix_3.6.0_amd64.AppImage\n`);
    assert.equal(parsed.get("Eisenhower.Matrix_3.6.0_amd64.AppImage"), goodHash);

    const makeFetch = (checksumBody) => async (url) => {
      if (url.includes("api.github.com")) {
        const assets = [
          {
            name: "Eisenhower.Matrix_3.6.0_amd64.AppImage",
            browser_download_url: "https://dl.test/app.AppImage",
          },
        ];
        if (checksumBody !== null) {
          assets.push({
            name: "SHA256SUMS.txt",
            browser_download_url: "https://dl.test/SHA256SUMS.txt",
          });
        }
        return {
          ok: true,
          status: 200,
          async json() {
            return {
              tag_name: "v3.6.0",
              html_url: "https://github.com/BevalZ/Eisenhower-matrix/releases/tag/v3.6.0",
              assets,
            };
          },
        };
      }
      if (url.endsWith("SHA256SUMS.txt")) {
        return { ok: true, status: 200, async text() { return checksumBody; } };
      }
      return {
        ok: true,
        status: 200,
        async arrayBuffer() {
          return payload.buffer.slice(payload.byteOffset, payload.byteOffset + payload.byteLength);
        },
      };
    };

    // 1. Valid SHA256 passes and reports verified=true.
    const okDl = await downloadPlatformPackage({
      destDir: path.join(workDir, "ok"),
      platform: "linux",
      arch: "x64",
      fetchImpl: makeFetch(`${goodHash}  Eisenhower Matrix_3.6.0_amd64.AppImage\n`),
    });
    assert.equal(okDl.verified, true);
    assert.equal(okDl.sha256, goodHash);
    assert.equal(okDl.expected_sha256, goodHash);
    assert.equal(fs.existsSync(okDl.saved_path), true);

    // 2. Tampered SHA256 rejects and does not write the target file.
    const badDir = path.join(workDir, "bad");
    await assert.rejects(
      () =>
        downloadPlatformPackage({
          destDir: badDir,
          platform: "linux",
          arch: "x64",
          fetchImpl: makeFetch(`${"0".repeat(64)}  Eisenhower.Matrix_3.6.0_amd64.AppImage\n`),
        }),
      /SHA256 校验失败/,
    );
    assert.equal(fs.existsSync(path.join(badDir, "Eisenhower.Matrix_3.6.0_amd64.AppImage")), false);

    // 3. Missing SHA256SUMS.txt: degrades gracefully by default, rejects when requireChecksum=true.
    const legacyDl = await downloadPlatformPackage({
      destDir: path.join(workDir, "legacy"),
      platform: "linux",
      arch: "x64",
      fetchImpl: makeFetch(null),
    });
    assert.equal(legacyDl.verified, false);
    assert.equal(legacyDl.sha256, goodHash);

    await assert.rejects(
      () =>
        downloadPlatformPackage({
          destDir: path.join(workDir, "strict"),
          platform: "linux",
          arch: "x64",
          requireChecksum: true,
          fetchImpl: makeFetch(null),
        }),
      /未提供 SHA256SUMS\.txt/,
    );

    // 4. scripts/release.mjs normalizes semver and syncs all 4 version files cleanly.
    assert.equal(normalizeVersion("v3.6.0-rc.1"), "3.6.0-rc.1");
    assert.throws(() => normalizeVersion("invalid"), /版本号格式不合法/);

    const fakeRepo = path.join(workDir, "repo");
    fs.mkdirSync(path.join(fakeRepo, "src-tauri"), { recursive: true });
    fs.writeFileSync(path.join(fakeRepo, "package.json"), '{\n  "name": "eisenhower-matrix",\n  "version": "3.5.3"\n}\n');
    fs.writeFileSync(
      path.join(fakeRepo, "src-tauri/Cargo.toml"),
      '[package]\nname = "eisenhower-matrix"\nversion = "3.5.3"\n\n[dependencies]\nserde = "1"\n',
    );
    fs.writeFileSync(
      path.join(fakeRepo, "src-tauri/Cargo.lock"),
      '[[package]]\nname = "other-crate"\nversion = "3.5.3"\n\n[[package]]\nname = "eisenhower-matrix"\nversion = "3.5.3"\n',
    );
    fs.writeFileSync(
      path.join(fakeRepo, "src-tauri/tauri.conf.json"),
      '{\n  "productName": "Eisenhower Matrix",\n  "version": "3.5.3"\n}\n',
    );

    // Dry-run does not modify files.
    const dryRes = syncVersionFiles("v3.6.0", { repoRoot: fakeRepo, dryRun: true });
    assert.equal(dryRes.version, "3.6.0");
    assert.equal(dryRes.files.length, 4);
    assert.equal(JSON.parse(fs.readFileSync(path.join(fakeRepo, "package.json"), "utf8")).version, "3.5.3");

    // Real sync updates all 4 files without touching other crates in Cargo.lock.
    syncVersionFiles("3.6.0", { repoRoot: fakeRepo });
    assert.equal(JSON.parse(fs.readFileSync(path.join(fakeRepo, "package.json"), "utf8")).version, "3.6.0");
    assert.equal(
      JSON.parse(fs.readFileSync(path.join(fakeRepo, "src-tauri/tauri.conf.json"), "utf8")).version,
      "3.6.0",
    );
    assert.match(fs.readFileSync(path.join(fakeRepo, "src-tauri/Cargo.toml"), "utf8"), /version = "3\.6\.0"/);
    const lockText = fs.readFileSync(path.join(fakeRepo, "src-tauri/Cargo.lock"), "utf8");
    assert.match(lockText, /name = "other-crate"\nversion = "3\.5\.3"/);
    assert.match(lockText, /name = "eisenhower-matrix"\nversion = "3\.6\.0"/);
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});
