import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  applyAiConfigPatch,
  classifyWithDb,
  clearKeyringCache,
  normalizeAnthropicEndpoint,
  normalizeOpenAiEndpoint,
  parseScoreReply,
  readAiConfig,
  readAiProfiles,
  resolveApiKey,
} from "./ai.mjs";
import { bindAgentTargets, getBindingStatus, unbindAgentTargets } from "./bind.mjs";
import { EisenhowerBridgeClient } from "./bridge-client.mjs";
import {
  AgentTaskDb,
  deterministicRecurrenceUid,
  nextRecurrenceDueAt,
  normalizeRecurrence,
} from "./db.mjs";
import { executeTool, handleRpcMessage } from "./mcp-server.mjs";
import { draftHistory } from "./history.mjs";
import { formatTerminal } from "./terminal.mjs";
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

test("compact pages cover filtered tasks without descriptions or silent truncation", async () => {
  const client = new EisenhowerBridgeClient({ dbPath: ":memory:", preferStandalone: true });
  const list = (args) => executeTool(client, "eisenhower_list_tasks", args);
  try {
    const items = Array.from({ length: 133 }, (_, i) => ({
      title: "调研 " + i, priority: i % 5, description: "原文".repeat(100) + (i % 2 ? " #支付" : " #其他"),
    }));
    await executeTool(client, "eisenhower_create_tasks", { tasks: items });
    await executeTool(client, "eisenhower_update_task", { id: 6, done: true });
    const page = await list({ compact: true });
    assert.equal(page.count, 30);
    assert.equal(page.next_offset, 30);
    assert.ok(page.tasks.every((t) => !("description" in t) && !t.done));
    for (const filters of [{}, { q: "支付" }, { tag: "支付" }, { blocked: false }, { done: true }]) {
      const all = await list(filters);
      const seen = [];
      let offset = 0;
      do {
        const batch = await list({ ...filters, compact: true, limit: 11, offset });
        assert.ok(batch.count <= 11);
        assert.ok(batch.next_offset === null || batch.next_offset === offset + 11);
        seen.push(...batch.tasks.map(t => t.id));
        offset = batch.next_offset;
      } while (offset !== null);
      assert.deepEqual(seen, all.tasks.map(t => t.id));
    }
    assert.deepEqual(await list({ compact: true, offset: 500 }), { count: 0, tasks: [], next_offset: null });
    for (const bad of [{ offset: -1 }, { offset: 0.5 }, { limit: 0 }, { limit: 101 }]) {
      await assert.rejects(list({ compact: true, ...bad }), /offset/);
    }
    await assert.rejects(list({ offset: 1 }), /compact/);
    await assert.rejects(list({ ids: [] }), /ids/);
  } finally {
    await client.close();
  }
});

test("StandaloneAgentServer enforces Bearer auth, serves popup HTML, and supports full CRUD", async () => {
  const { dir, dbPath } = tempDbPath();
  const server = new StandaloneAgentServer({ dbPath, port: 0 });
  const { url, token } = await server.start();

  try {
    // Unauthenticated API call is rejected.
    const unauth = await fetch(`${url}/v1/tasks`);
    assert.equal(unauth.status, 401);

    // Static popup page is served.
    const page = await fetch(`${url}/?mode=agent-popup`);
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

test("serve keeps its startup credentials, while health and popup responses omit them", async () => {
  const child = spawn(process.execPath, [
    path.join(__dirname, "cli.mjs"), "serve", "--port", "0", "--db", ":memory:",
  ], { stdio: ["ignore", "pipe", "pipe"], timeout: 15_000 });
  const closed = once(child, "close");
  try {
    let startup = "";
    for await (const chunk of child.stdout) {
      startup += chunk;
      if (startup.trimEnd().endsWith("}")) break;
    }
    const info = JSON.parse(startup);
    assert.equal(info.mode, "standalone");
    assert.ok(info.token && info.popup_url);
    const link = new URL(info.popup_url);
    assert.ok(link.origin === info.url && link.searchParams.get("token") === info.token);
    assert.equal(link.searchParams.get("mode"), "agent-popup");
    async function request(route, input) {
      const response = await fetch(info.url + route, {
        method: input ? "POST" : "GET",
        headers: { Authorization: `Bearer ${info.token}`, "Content-Type": "application/json" },
        body: input ? JSON.stringify(input) : undefined,
      });
      assert.equal(response.status, 200);
      const text = await response.text();
      assert.ok(!text.includes(info.token));
      const result = JSON.parse(text);
      assert.ok(!("popup_url" in result) && !("token" in result));
      return result;
    }
    assert.equal((await request("/v1/health")).ok, true);
    assert.equal((await request("/v1/popup", { no_browser: true })).status, "opened");
    const timeout = await request("/v1/popup", { no_browser: true, wait: true, timeout_ms: 1000 });
    assert.equal(timeout.status, "timeout");
  } finally {
    child.kill();
    await closed;
  }
});

test("MCP discards connection details from older popup responses and preserves the payload", async () => {
  const client = new EisenhowerBridgeClient({ dbPath: ":memory:", preferStandalone: true });
  try {
    const ep = await client.ensureConnected();
    const server = client.standalone;
    const dispatch = server.dispatch.bind(server);
    server.dispatch = async (...args) => ({
      ...await dispatch(...args), popup_url: server.popupUrl(), token: ep.token,
    });
    for (const name of ["eisenhower_open_popup", "eisenhower_propose_changes"]) {
      const rpc = await handleRpcMessage(client, {
        jsonrpc: "2.0", id: 1, method: "tools/call",
        params: { name, arguments: {
          no_browser: true, wait: false, title: "确认", proposals: [{ action: "create", title: "验证" }],
        } },
      });
      assert.ok(!JSON.stringify(rpc).includes(ep.token));
      const data = JSON.parse(rpc.result.content[0].text);
      assert.equal(data.status, "opened");
      assert.equal(data.payload.title, "确认");
      assert.equal(data.payload.proposals[0].title, "验证");
    }
    server.dispatch = async () => { throw new Error(server.popupUrl()); };
    await assert.rejects(
      executeTool(client, "eisenhower_open_popup", { no_browser: true }),
      err => err.isHttpError && err.message === `HTTP ${err.status}`,
    );
    server.handleRequest = (_req, res) => res.end(server.popupUrl());
    await assert.rejects(
      executeTool(client, "eisenhower_open_popup", { no_browser: true }),
      err => err.message.includes("JSON 无效") && !err.message.includes(ep.token),
    );
  } finally {
    await client.close();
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
    assert.ok(!JSON.stringify(agentAnswer).includes(ep.token));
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
    const index = await rpc({
      jsonrpc: "2.0", id: 5, method: "tools/call",
      params: { name: "eisenhower_list_tasks", arguments: { compact: true } },
    });
    assert.ok(!index.result.content[0].text.includes("\n"));
    const page = JSON.parse(index.result.content[0].text);
    assert.equal(page.next_offset, null);
    assert.ok(!("description" in page.tasks[0]));
    const taskId = page.tasks[0].id;
    const window = await rpc({
      jsonrpc: "2.0", id: 6, method: "tools/call",
      params: { name: "eisenhower_open_popup", arguments: {
        no_browser: true, mode: "focus", task_ids: [taskId], task_notes: { [taskId]: "核实发布依据" },
      } },
    });
    const shown = JSON.parse(window.result.content[0].text).payload;
    assert.equal(shown.task_notes[taskId], "核实发布依据");
    assert.deepEqual(shown.task_ids, [taskId]);
    const detail = await rpc({
      jsonrpc: "2.0", id: 7, method: "tools/call",
      params: { name: "eisenhower_list_tasks", arguments: { ids: [taskId] } },
    });
    assert.deepEqual(JSON.parse(detail.result.content[0].text).tasks, createdBody.created);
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
    assert.equal(list.result.prompts.length, 6);
    assert.ok(list.result.prompts.some(p => p.name === "research-tasks"));
    const research = (topic) => handleRpcMessage(client, {
      jsonrpc: "2.0", id: 12, method: "prompts/get",
      params: { name: "research-tasks", arguments: { topic } },
    });
    const body = (await research("支付上线")).result.messages[0].content.text;
    assert.match(body, /支付上线.*compact=true.*consistent=true.*next_cursor.*STALE_CURSOR.*task_notes.*不修改任务/);
    const daily = await handleRpcMessage(client, {
      jsonrpc: "2.0", id: 13, method: "prompts/get", params: { name: "daily-triage" },
    });
    assert.match(daily.result.messages[0].content.text, /get_triage.*brief.*attention_count.*ready_count.*pick/);
    assert.equal((await research(" ")).error.code, -32602);
    const prompt = await handleRpcMessage(client, {
      jsonrpc: "2.0",
      id: 11,
      method: "prompts/get",
      params: { name: "capture-from-chat", arguments: { topic: "Q4 规划" } },
    });
    assert.match(prompt.result.messages[0].content.text, /Q4 规划/);
    assert.match(prompt.result.messages[0].content.text, /find_duplicates.*propose_changes/);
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
  const configuredValue = randomUUID();
  const anthropicValue = randomUUID();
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
      api_key: configuredValue,
    });
    assert.equal(configured.ok, true);
    assert.equal(configured.config.provider, "openai");
    assert.equal(configured.config.base_url, "http://127.0.0.1:11434/v1");
    assert.equal(configured.config.model, "qwen3:8b");
    assert.match(configured.config.capabilities, /线上稳定性/);
    assert.equal(configured.config.api_key_configured, true);
    assert.equal(JSON.stringify(configured).includes(configuredValue), false);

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
        api_key: anthropicValue,
      });
      const r2 = await classifyWithDb(db, "季度架构演进规划", {
        fetchImpl: async (url, init) => {
          assert.equal(url, "http://127.0.0.1:9000/v1/messages");
          assert.equal(init.headers["x-api-key"], anthropicValue);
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
  const openaiValue = randomUUID();
  const anthropicValue = randomUUID();
  const bridgeValue = randomUUID();
  const savedValue = randomUUID();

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
              OPENAI_API_KEY: openaiValue,
              ANTHROPIC_API_KEY: anthropicValue,
              EISENHOWER_AGENT_TOKEN: bridgeValue,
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
    assert.equal(cfg.mcpServers["eisenhower-matrix"].env.OPENAI_API_KEY, openaiValue);
    assert.equal(cfg.mcpServers["eisenhower-matrix"].env.ANTHROPIC_API_KEY, anthropicValue);
    assert.equal(cfg.mcpServers["eisenhower-matrix"].env.EISENHOWER_AGENT_TOKEN, bridgeValue);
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
    assert.equal(cfg.mcpServers["eisenhower-matrix"].env.OPENAI_API_KEY, openaiValue);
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
    assert.equal(cfg.mcpServers["eisenhower-matrix"].env.OPENAI_API_KEY, openaiValue);
    assert.equal(cfg.mcpServers["eisenhower-matrix"].env.ANTHROPIC_API_KEY, anthropicValue);
    assert.equal(cfg.mcpServers["eisenhower-matrix"].env.EISENHOWER_AGENT_TOKEN, bridgeValue);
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
        api_key: savedValue,
      });
      applyAiConfigPatch(db, {
        model: "qwen3:14b",
        api_key: "",
      });
      const row = db.conn.prepare("SELECT value FROM settings WHERE key = ?").get("openai_api_key");
      assert.equal(row?.value, savedValue);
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
  const keyringValue = randomUUID();
  const envValue = randomUUID();
  const databaseValue = randomUUID();
  const headerValue = randomUUID();
  const fallbackValue = randomUUID();
  try {
    // 1. OS keyring fallback when desktop migrated key (<slot>_set = 1, plaintext cleared).
    db.conn.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('anthropic_api_key_set', '1')").run();
    const fromKeyring = resolveApiKey(db, "anthropic", {
      env: {},
      keyringLookup: (service, account) => {
        assert.equal(service, "com.eisenhower.app");
        assert.equal(account, "anthropic_api_key");
        return keyringValue;
      },
    });
    assert.equal(fromKeyring, keyringValue);

    // 2. Environment variable takes precedence over keyring.
    const fromEnv = resolveApiKey(db, "anthropic", {
      env: { ANTHROPIC_API_KEY: envValue },
      keyringLookup: () => keyringValue,
    });
    assert.equal(fromEnv, envValue);

    // 3. SQLite plaintext takes highest precedence.
    db.setSettingsBatch([["anthropic_api_key", databaseValue]]);
    const fromDb = resolveApiKey(db, "anthropic", {
      env: { ANTHROPIC_API_KEY: envValue },
      keyringLookup: () => keyringValue,
    });
    assert.equal(fromDb, databaseValue);

    // 4. classifyWithDb uses keyring key when SQLite plaintext is absent.
    db.conn.prepare("DELETE FROM settings WHERE key = 'anthropic_api_key'").run();
    applyAiConfigPatch(db, {
      provider: "anthropic",
      model: "claude-sonnet-5-5",
    });
    let sentHeaderKey = "";
    const okRes = await classifyWithDb(db, "紧急安全修复", {
      env: {},
      keyringLookup: () => headerValue,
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
    assert.equal(sentHeaderKey, headerValue);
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
      resolveApiKey(db, "jevai", { env: { EISENHOWER_API_KEY: fallbackValue }, keyringLookup: () => null }),
      fallbackValue,
    );
    assert.equal(
      readAiConfig(db, { env: { OPENAI_API_KEY: randomUUID() } }).openai_key_configured,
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

test("bundled MCP, terminal and standalone popup work without a source checkout", async (t) => {
  const { dir } = tempDbPath();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const installed = path.join(dir, "agent");
  fs.mkdirSync(installed);
  // Mirror the installation list. A source checkout can hide missing assets.
  const binding = fs.readFileSync(path.join(REPO_ROOT, "src-tauri/src/binding.rs"), "utf8");
  for (const [, file, source] of binding.matchAll(/\(\s*"([^"]+)",\s*include_str!\("\.\.\/\.\.\/agent\/([^"]+)"\)/g)) {
    fs.mkdirSync(path.dirname(path.join(installed, file)), { recursive: true });
    fs.copyFileSync(path.join(__dirname, source), path.join(installed, file));
  }
  const version = getCurrentVersion();
  const updater = await import(pathToFileURL(path.join(installed, "updater.mjs")));
  const marker = path.join(installed, ".bundle-version");
  fs.writeFileSync(marker, `${version}-agent-3\n`);
  assert.equal(updater.getCurrentVersion(), version);
  fs.writeFileSync(marker, `${version}-agent-${computeSha256("bundled scripts")}\n`);
  const mcp = await import(pathToFileURL(path.join(installed, "mcp-server.mjs")));
  const init = await mcp.handleRpcMessage(null, { jsonrpc: "2.0", id: 1, method: "initialize" });
  assert.equal(updater.getCurrentVersion(), version);
  assert.equal(init.result.serverInfo.version, version);
  assert.equal(updater.isNewerVersion(version, init.result.serverInfo.version), false);
  const { execFileSync } = await import("node:child_process");
  const pretty = execFileSync(process.execPath, [path.join(installed, "cli.mjs"), "list", "--pretty", "--db", ":memory:"],
    { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  assert.match(pretty, /当前筛选下没有任务/);
  const { StandaloneAgentServer } = await import(pathToFileURL(path.join(installed, "standalone-server.mjs")));
  const app = new StandaloneAgentServer({ dbPath: ":memory:" });
  await app.start();
  t.after(() => app.stop());
  const html = await (await fetch(app.url + "/?mode=agent-popup")).text();
  assert.match(html, /给 Agent 的补充说明/);
  assert.doesNotMatch(html, /<(?:link|script) [^>]*(?:href|src)=/);
  assert.doesNotMatch(html, /\/\* shared (?:styles|review) \*\//);
  const script = html.match(/<script type="module">([\s\S]*?)<\/script>/)[1];
  execFileSync(process.execPath, ["--input-type=module", "--check"], { input: script });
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

test("Recurring tasks validate, clamp month-end, spawn deterministically once, and expose next_task via HTTP/MCP", async () => {
  // 1. Validation & normalization.
  assert.equal(normalizeRecurrence(null), null);
  assert.equal(normalizeRecurrence("  "), null);
  assert.equal(normalizeRecurrence("DAILY"), "daily");
  assert.equal(normalizeRecurrence("every:14"), "every:14");
  assert.throws(() => normalizeRecurrence("every:0"));
  assert.throws(() => normalizeRecurrence("every:366"));
  assert.throws(() => normalizeRecurrence("hourly"));

  // 2. Month-end clamping (Jan 31 -> Feb 28 in non-leap year 2025) & far-overdue skip.
  const jan31 = new Date(2025, 0, 31, 18, 0, 0, 0).getTime();
  const febNow = new Date(2025, 0, 31, 12, 0, 0, 0).getTime();
  const nextMonth = nextRecurrenceDueAt(jan31, "monthly", febNow);
  const d = new Date(nextMonth);
  assert.equal(d.getFullYear(), 2025);
  assert.equal(d.getMonth(), 1);
  assert.equal(d.getDate(), 28);
  assert.equal(d.getHours(), 18);

  const longAgo = new Date(2024, 0, 1, 9, 0, 0, 0).getTime();
  const now2026 = new Date(2026, 5, 10, 12, 0, 0, 0).getTime();
  const skipped = nextRecurrenceDueAt(longAgo, "daily", now2026);
  assert.ok(skipped > now2026);

  // 3. Deterministic UID keeps stable root across generations.
  const uid1 = deterministicRecurrenceUid("root-abc", 1700000000000);
  const uid2 = deterministicRecurrenceUid(uid1, 1700086400000);
  assert.equal(uid1, "rec:root-abc:1700000000000");
  assert.equal(uid2, "rec:root-abc:1700086400000");

  // 4. End-to-end MCP + Standalone HTTP spawning + idempotency on done -> undone -> done.
  const { dir, dbPath } = tempDbPath();
  const client = new EisenhowerBridgeClient({ dbPath, preferStandalone: true });
  try {
    const ep = await client.ensureConnected();
    const headers = {
      "Content-Type": "application/json",
      Authorization: `Bearer ${ep.token}`,
    };

    const due = Date.now() + 3600_000;
    const created = await executeTool(client, "eisenhower_create_tasks", {
      tasks: [{ title: "每周复盘", quadrant: 2, due_at: due, recurrence: "weekly" }],
    });
    const t1 = created.created[0];
    assert.equal(t1.recurrence, "weekly");

    // Toggle done via HTTP -> spawns next_task.
    const tog1 = await (
      await fetch(`${ep.url}/v1/tasks/${t1.id}/toggle`, { method: "POST", headers })
    ).json();
    assert.equal(tog1.task.done, true);
    assert.ok(tog1.next_task);
    assert.equal(tog1.next_task.title, "每周复盘");
    assert.equal(tog1.next_task.recurrence, "weekly");
    assert.equal(tog1.next_task.done, false);
    assert.ok(tog1.next_task.due_at > due);

    // Uncheck via PATCH -> does NOT delete child; re-check -> idempotent, no duplicate spawn!
    const uncheck = await executeTool(client, "eisenhower_update_task", { id: t1.id, done: false });
    assert.equal(uncheck.task.done, false);
    assert.equal(uncheck.next_task, null);

    const recheck = await executeTool(client, "eisenhower_update_task", { id: t1.id, done: true });
    assert.equal(recheck.task.done, true);
    assert.equal(recheck.next_task, null);

    const all = await executeTool(client, "eisenhower_list_tasks", { include_done: true });
    assert.equal(all.count, 2);

    // Clear recurrence via PATCH null.
    const cleared = await executeTool(client, "eisenhower_update_task", {
      id: tog1.next_task.id,
      recurrence: null,
    });
    assert.equal(cleared.task.recurrence, null);
  } finally {
    await client.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});


test("AgentTaskDb configures WAL/busy_timeout/PRAGMAs, creates performance indexes, and caches deviceId/statements", () => {
  const { dir, dbPath } = tempDbPath();
  const db = new AgentTaskDb(dbPath);
  const memDb = new AgentTaskDb(":memory:");

  try {
    // 1. File-backed DB enables WAL, synchronous=NORMAL(1), busy_timeout=5000, temp_store=MEMORY(2), cache_size=-16000.
    assert.equal(String(db.conn.prepare("PRAGMA journal_mode").get().journal_mode).toLowerCase(), "wal");
    assert.equal(Number(db.conn.prepare("PRAGMA synchronous").get().synchronous), 1);
    assert.equal(Number(db.conn.prepare("PRAGMA busy_timeout").get().timeout), 5000);
    assert.equal(Number(db.conn.prepare("PRAGMA temp_store").get().temp_store), 2);
    assert.equal(Number(db.conn.prepare("PRAGMA cache_size").get().cache_size), -16000);

    // 2. In-memory DB still sets busy_timeout/temp_store/cache_size without forcing WAL.
    assert.equal(Number(memDb.conn.prepare("PRAGMA busy_timeout").get().timeout), 5000);
    assert.equal(Number(memDb.conn.prepare("PRAGMA temp_store").get().temp_store), 2);
    assert.equal(Number(memDb.conn.prepare("PRAGMA cache_size").get().cache_size), -16000);

    // 3. New indexes exist on tasks and feedback.
    const indexes = new Set(
      db.conn
        .prepare("SELECT name FROM sqlite_master WHERE type = 'index'")
        .all()
        .map((r) => String(r.name)),
    );
    assert.ok(indexes.has("idx_tasks_updated_at"));
    assert.ok(indexes.has("idx_tasks_overdue"));
    assert.ok(indexes.has("idx_feedback_created_at"));
    assert.ok(indexes.has("idx_tasks_active_order"));

    // 4. deviceId() is cached in-memory and stmt(sql) reuses compiled StatementSync instances.
    const d1 = db.deviceId();
    const d2 = db.deviceId();
    assert.equal(d1, d2);
    assert.equal(db._deviceId, d1);
    const s1 = db.stmt("SELECT 1 AS one");
    const s2 = db.stmt("SELECT 1 AS one");
    assert.strictEqual(s1, s2);

    // 5. getAllSettings & setSettingsBatch read/write/delete in a single transaction.
    db.setSettingsBatch([
      ["k_a", "v1"],
      ["k_b", "v2"],
    ]);
    let snap = db.getAllSettings();
    assert.equal(snap.k_a, "v1");
    assert.equal(snap.k_b, "v2");
    db.setSettingsBatch([["k_a", null], ["k_c", "v3"]]);
    snap = db.getAllSettings();
    assert.equal(snap.k_a, undefined);
    assert.equal(snap.k_c, "v3");
  } finally {
    db.close();
    assert.equal(db._stmts.size, 0);
    memDb.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("AgentTaskDb filterTasks SQL pushdown, getStats SQL aggregation, buildContext, createTasksBatch, and getTasksByIds", () => {
  const { dir, dbPath } = tempDbPath();
  const db = new AgentTaskDb(dbPath);

  try {
    const now = Date.now();
    const dayMs = 24 * 60 * 60 * 1000;

    // 1. createTasksBatch validates atomically before inserting.
    assert.throws(
      () =>
        db.createTasksBatch([
          { title: "合法任务", quadrant: 1 },
          { title: "   ", quadrant: 1 },
        ]),
      /任务标题不能为空/,
    );
    assert.equal(db.getTasks().length, 0);

    // 2. Batch insert mixed tasks across quadrants and due dates.
    const batch = db.createTasksBatch([
      { title: "线上故障排查", description: "核心数据库延迟", quadrant: 1, priority: 95, due_at: now - 60_000 },
      { title: "架构设计评审", description: "Q2 规划文档", quadrant: 2, priority: 80, due_at: now + dayMs },
      { title: "历史已完成任务", description: "上周已结束", quadrant: 1, priority: 70 },
      { title: "最近完成任务", description: "今天刚交付", quadrant: 2, priority: 60 },
      { title: "已删除且已完成任务", description: "墓碑统计测试", quadrant: 3, priority: 50 },
      { title: "已删除未完成任务", description: "不应进入统计", quadrant: 4, priority: 30, due_at: now - 60_000 },
      { title: "紧急客服跟进", description: "数据库超时告警", quadrant: 3, priority: 45, due_at: now - 120_000 },
    ]);
    assert.equal(batch.length, 7);

    const [tOverdueQ1, tFutureQ2, tOldDoneQ1, tRecentDoneQ2, tDeletedDoneQ3, tDeletedPendingQ4, tOverdueQ3] = batch;

    // Mark done tasks and adjust completed_at for historical vs recent 7-day window.
    db.setDone(tOldDoneQ1.id, true);
    db.conn.prepare("UPDATE tasks SET completed_at = ? WHERE id = ?").run(now - 10 * dayMs, tOldDoneQ1.id);
    db.setDone(tRecentDoneQ2.id, true);
    db.setDone(tDeletedDoneQ3.id, true);
    db.deleteTask(tDeletedDoneQ3.id);
    db.deleteTask(tDeletedPendingQ4.id);

    // 3. getTasksByIds preserves input order, deduplicates, and skips deleted/missing IDs.
    const byIds = db.getTasksByIds([
      tOverdueQ3.id,
      tDeletedDoneQ3.id,
      999999,
      tOverdueQ1.id,
      tOverdueQ3.id,
      tFutureQ2.id,
    ]);
    assert.deepEqual(
      byIds.map((t) => t.id),
      [tOverdueQ3.id, tOverdueQ1.id, tFutureQ2.id],
    );

    // 4. filterTasks SQL pushdown checks.
    assert.deepEqual(
      db.filterTasks().map((t) => t.id),
      [tOverdueQ1.id, tFutureQ2.id, tOverdueQ3.id],
    );
    assert.deepEqual(
      db.filterTasks({ quadrant: 1 }).map((t) => t.id),
      [tOverdueQ1.id],
    );
    assert.deepEqual(
      db.filterTasks({ quadrant: 1, include_done: true }).map((t) => t.id),
      [tOverdueQ1.id, tOldDoneQ1.id],
    );
    assert.deepEqual(
      db.filterTasks({ done: true }).map((t) => t.id),
      [tOldDoneQ1.id, tRecentDoneQ2.id],
    );
    assert.deepEqual(
      db.filterTasks({ done: "all", limit: 2 }).map((t) => t.id),
      [tOverdueQ1.id, tFutureQ2.id],
    );
    assert.deepEqual(
      db.filterTasks({ overdue: true }).map((t) => t.id),
      [tOverdueQ1.id, tOverdueQ3.id],
    );
    assert.deepEqual(db.filterTasks({ overdue: true, done: true }), []);
    assert.deepEqual(
      db.filterTasks({ ids: `${tFutureQ2.id},${tOverdueQ1.id}`, include_done: true }).map((t) => t.id),
      [tOverdueQ1.id, tFutureQ2.id],
    );
    // Text search `q` with `limit` applies text filter before slicing to limit.
    assert.deepEqual(
      db.filterTasks({ q: "数据库", limit: 1 }).map((t) => t.id),
      [tOverdueQ1.id],
    );
    assert.deepEqual(
      db.filterTasks({ q: "数据库" }).map((t) => t.id),
      [tOverdueQ1.id, tOverdueQ3.id],
    );

    // 5. getStats SQL aggregation matches exact semantics (includes deleted+done tombstones, excludes deleted+pending).
    const stats = db.getStats();
    assert.equal(stats.total, 6); // 3 pending visible + 2 done visible + 1 deleted done
    assert.equal(stats.done, 3);
    assert.equal(stats.pending, 3);
    assert.equal(stats.overdue, 2); // tOverdueQ1 + tOverdueQ3 (tDeletedPendingQ4 excluded)
    assert.deepEqual(stats.by_quadrant[1], { total: 2, done: 1 });
    assert.deepEqual(stats.by_quadrant[2], { total: 2, done: 1 });
    assert.deepEqual(stats.by_quadrant[3], { total: 2, done: 1 });
    assert.deepEqual(stats.by_quadrant[4], { total: 0, done: 0 });
    // Only tRecentDoneQ2 and tDeletedDoneQ3 completed within last 7 days (tOldDoneQ1 was 10 days ago).
    assert.deepEqual(stats.week_by_quadrant, { 1: 0, 2: 1, 3: 1, 4: 0 });
    assert.equal(
      stats.recent_completed.reduce((s, d) => s + d.count, 0),
      2,
    );

    // 6. buildContext done_count counts visible (non-deleted) done tasks per quadrant for both includeDone=false & true.
    const ctxPendingOnly = db.buildContext({ includeDone: false, maxPerQuadrant: 10 });
    assert.equal(ctxPendingOnly.overdue.length, 2);
    assert.equal(ctxPendingOnly.quadrants[0].pending_count, 1);
    assert.equal(ctxPendingOnly.quadrants[0].done_count, 1);
    assert.equal(ctxPendingOnly.quadrants[0].tasks.length, 1);
    assert.equal(ctxPendingOnly.quadrants[2].pending_count, 1);
    assert.equal(ctxPendingOnly.quadrants[2].done_count, 0); // tDeletedDoneQ3 is soft-deleted, so visible done_count is 0!

    const ctxWithDone = db.buildContext({ includeDone: true, maxPerQuadrant: 10 });
    assert.equal(ctxWithDone.quadrants[0].tasks.length, 2);
    assert.equal(ctxWithDone.quadrants[0].done_count, 1);
    assert.equal(ctxWithDone.quadrants[2].done_count, 0);

    // 7. readAiConfig executes only 1 SQL query via settings snapshot.
    let prepareCount = 0;
    const origGetAll = db.getAllSettings.bind(db);
    let getAllCalls = 0;
    db.getAllSettings = () => {
      getAllCalls++;
      return origGetAll();
    };
    const origPrepare = db.conn.prepare.bind(db.conn);
    db.conn.prepare = (...args) => {
      prepareCount++;
      return origPrepare(...args);
    };
    const aiCfg = readAiConfig(db);
    assert.equal(getAllCalls, 1);
    assert.equal(prepareCount, 1); // single SQL query compiled once
    const aiCfg2 = readAiConfig(db);
    assert.equal(getAllCalls, 2);
    assert.equal(prepareCount, 1); // prepared statement reused on subsequent calls
    assert.ok(aiCfg.supported_providers.includes("openai"));
    assert.equal(aiCfg2.provider, aiCfg.provider);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Agent v3.9 deep analytics, learning stats, rich task filters/sorting, trash restore, MCP resources & prompts", async () => {
  const { dir, dbPath } = tempDbPath();
  const db = new AgentTaskDb(dbPath);
  const now = Date.now();
  const hourMs = 3600 * 1000;
  const dayMs = 24 * hourMs;

  let tOnTime;
  let tLate;
  let tStale;
  let tSoonRec;
  let tDeleted;

  try {
    const created = db.createTasksBatch([
      { title: "按时上线", quadrant: 1, priority: 90, due_at: now + 2 * hourMs },
      { title: "延迟交付", quadrant: 2, priority: 70, due_at: now - 5 * hourMs },
      { title: "长期积压调研", quadrant: 2, priority: 50 },
      { title: "每周例会同步", quadrant: 1, priority: 60, due_at: now + 6 * hourMs, recurrence: "weekly" },
      { title: "误删任务", quadrant: 4, priority: 20 },
    ]);
    [tOnTime, tLate, tStale, tSoonRec, tDeleted] = created;

    // Backdate timestamps for deterministic cycle time, streak, stale age, and period-over-period checks.
    // tOnTime: created 4h ago, completed now (cycle=4h, on-time)
    db.setDone(tOnTime.id, true);
    db.conn
      .prepare("UPDATE tasks SET created_at = ?, completed_at = ? WHERE id = ?")
      .run(now - 4 * hourMs, now, tOnTime.id);

    // tLate: created 2 days ago, completed 1 day ago (cycle=24h, late vs due_at 5h ago -> make due_at 30h ago)
    db.setDone(tLate.id, true);
    db.conn
      .prepare("UPDATE tasks SET created_at = ?, completed_at = ?, due_at = ? WHERE id = ?")
      .run(now - 2 * dayMs, now - 1 * dayMs, now - 30 * hourMs, tLate.id);

    // tStale: created 10 days ago, still pending
    db.conn
      .prepare("UPDATE tasks SET created_at = ? WHERE id = ?")
      .run(now - 10 * dayMs, tStale.id);

    // tDeleted: soft-deleted
    db.deleteTask(tDeleted.id);

    // Insert 2 learning feedback rows: 1 exact quadrant match, 1 correction (+1 importance, -1 urgency)
    db.conn
      .prepare(
        `INSERT INTO feedback (task_title, ai_importance, ai_urgency, ai_quadrant, user_importance, user_urgency, user_quadrant, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?), (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        "核心架构重构", 2.0, 3.0, 3, 3.5, 2.0, 2, now - 2000,
        "生产故障修复", 3.5, 3.5, 1, 4.0, 3.5, 1, now - 1000,
      );
  } finally {
    db.close();
  }

  const client = new EisenhowerBridgeClient({ dbPath, preferStandalone: true });
  try {
    // 1. MCP eisenhower_get_analytics
    const analytics = await executeTool(client, "eisenhower_get_analytics", {
      days: 14,
      stale_days: 7,
    });
    assert.equal(analytics.window_days, 14);
    assert.equal(analytics.stale_days, 7);
    assert.equal(analytics.daily_series.length, 14);
    assert.equal(analytics.completed_in_window, 2);
    assert.equal(analytics.created_in_window, 4); // tDeleted pending excluded from created_in_window
    assert.equal(analytics.net_backlog_delta, 2);
    assert.equal(analytics.on_time_total, 2);
    assert.equal(analytics.on_time_count, 1);
    assert.equal(analytics.on_time_rate, 0.5);
    assert.equal(analytics.avg_cycle_hours, 14); // (4 + 24) / 2 = 14.0
    assert.equal(analytics.median_cycle_hours, 14);
    assert.equal(analytics.current_streak_days, 2);
    assert.equal(analytics.best_streak_days, 2);
    assert.equal(analytics.weekday_completed.reduce((a, b) => a + b, 0), 2);
    assert.equal(analytics.recurring_active_count, 1);
    assert.equal(analytics.deleted_count, 1);
    assert.equal(analytics.stale_tasks.length, 1);
    assert.equal(analytics.stale_tasks[0].task.id, tStale.id);
    assert.ok(analytics.stale_tasks[0].age_days >= 10);
    assert.equal(analytics.by_quadrant[1].completed_in_window, 1);
    assert.equal(analytics.by_quadrant[2].pending, 1);

    // 2. MCP eisenhower_get_learning_stats & context.learning
    const learning = await executeTool(client, "eisenhower_get_learning_stats", {});
    assert.equal(learning.total_corrections, 2);
    assert.equal(learning.accuracy_rate, 0.5);
    assert.equal(learning.importance_bias, 1); // ((3.5-2.0)+(4.0-3.5))/2 = 1.0
    assert.equal(learning.urgency_bias, -0.5); // ((2.0-3.0)+(3.5-3.5))/2 = -0.5
    assert.equal(learning.recent_corrections.length, 2);
    assert.equal(learning.recent_corrections[0].task_title, "生产故障修复");

    const ctx = await executeTool(client, "eisenhower_get_context", {});
    assert.equal(ctx.learning.total_corrections, 2);
    assert.equal(ctx.learning.accuracy_rate, 0.5);
    assert.equal(ctx.learning.importance_bias, 1);

    // 3. Enhanced eisenhower_list_tasks filters & sorting
    const onlyRecurring = await executeTool(client, "eisenhower_list_tasks", { recurring: true });
    assert.deepEqual(onlyRecurring.tasks.map((t) => t.id), [tSoonRec.id]);

    const dueSoon = await executeTool(client, "eisenhower_list_tasks", { due_within_hours: 12 });
    assert.deepEqual(dueSoon.tasks.map((t) => t.id), [tSoonRec.id]);

    const noDue = await executeTool(client, "eisenhower_list_tasks", { has_due: false });
    assert.deepEqual(noDue.tasks.map((t) => t.id), [tStale.id]);

    // completed_after without explicit `done` auto-queries completed tasks & sorts by completed_desc
    const recentDone = await executeTool(client, "eisenhower_list_tasks", {
      completed_after: now - 3 * dayMs,
      sort: "completed_desc",
    });
    assert.deepEqual(recentDone.tasks.map((t) => t.id), [tOnTime.id, tLate.id]);

    // sort=created_asc puts oldest stale task first
    const oldestFirst = await executeTool(client, "eisenhower_list_tasks", { sort: "created_asc" });
    assert.equal(oldestFirst.tasks[0].id, tStale.id);

    // 4. Trash view (`deleted_only`) and `eisenhower_restore_tasks`
    const trash = await executeTool(client, "eisenhower_list_tasks", { deleted_only: true });
    assert.deepEqual(trash.tasks.map((t) => t.id), [tDeleted.id]);

    const restored = await executeTool(client, "eisenhower_restore_tasks", { ids: [tDeleted.id] });
    assert.equal(restored.ok, true);
    assert.equal(restored.restored, 1);

    const trashAfter = await executeTool(client, "eisenhower_list_tasks", { deleted_only: true });
    assert.equal(trashAfter.count, 0);

    // 5. MCP resources & prompts
    const resList = await handleRpcMessage(client, { jsonrpc: "2.0", id: 201, method: "resources/list" });
    const uris = resList.result.resources.map((r) => r.uri);
    assert.ok(uris.includes("eisenhower://analytics"));
    assert.ok(uris.includes("eisenhower://triage"));
    assert.ok(uris.includes("eisenhower://learning"));

    const readAnalytics = await handleRpcMessage(client, {
      jsonrpc: "2.0",
      id: 202,
      method: "resources/read",
      params: { uri: "eisenhower://analytics" },
    });
    assert.equal(JSON.parse(readAnalytics.result.contents[0].text).completed_in_window, 2);

    const readLearning = await handleRpcMessage(client, {
      jsonrpc: "2.0",
      id: 203,
      method: "resources/read",
      params: { uri: "eisenhower://learning" },
    });
    assert.equal(JSON.parse(readLearning.result.contents[0].text).total_corrections, 2);

    const promptAnalytics = await handleRpcMessage(client, {
      jsonrpc: "2.0",
      id: 204,
      method: "prompts/get",
      params: { name: "analytics-review", arguments: { days: "7" } },
    });
    assert.match(promptAnalytics.result.messages[0].content.text, /eisenhower_get_analytics\(days=7\)/);

    const promptStale = await handleRpcMessage(client, {
      jsonrpc: "2.0",
      id: 205,
      method: "prompts/get",
      params: { name: "stale-cleanup", arguments: { stale_days: "14" } },
    });
    assert.match(promptStale.result.messages[0].content.text, /stale_days=14/);
  } finally {
    await client.close();
  }

  // 6. CLI parity checks: analytics, learning, list --recurring, delete + restore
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
    const cliAnalytics = await runCli(["analytics", "--db", dbPath, "--days", "14", "--stale-days", "7"]);
    assert.equal(cliAnalytics.completed_in_window, 2);
    assert.equal(cliAnalytics.stale_tasks.length, 1);

    const cliLearning = await runCli(["learning", "--db", dbPath]);
    assert.equal(cliLearning.total_corrections, 2);

    const cliRec = await runCli(["list", "--db", dbPath, "--recurring", "true"]);
    assert.deepEqual(cliRec.tasks.map((t) => t.id), [tSoonRec.id]);

    await runCli(["delete", String(tDeleted.id), "--db", dbPath]);
    const cliTrash = await runCli(["list", "--db", dbPath, "--deleted"]);
    assert.deepEqual(cliTrash.tasks.map((t) => t.id), [tDeleted.id]);

    const cliRestore = await runCli(["restore", String(tDeleted.id), "--db", dbPath]);
    assert.equal(cliRestore.restored, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Agent v3.10 #tag analytics/filtering, behavior trajectory (postpone/Q2->Q1/reopen), digest, and atomic batch_mutate", async () => {
  const { dir, dbPath } = tempDbPath();
  const client = new EisenhowerBridgeClient({ dbPath, preferStandalone: true });
  const now = Date.now();
  const hourMs = 3600 * 1000;

  try {
    // 1. Create tasks with inline #tags and structured tags array.
    const created = await executeTool(client, "eisenhower_create_tasks", {
      tasks: [
        {
          title: "重构支付网关 #支付 #API",
          quadrant: 2,
          due_at: now + 4 * hourMs,
          tags: ["支付", "核心"], // 支付 already present -> deduplicated; 核心 appended
        },
        {
          title: "优化首页加载",
          quadrant: 2,
          tags: ["前端"],
        },
      ],
    });
    const tPay = created.created[0];
    const tWeb = created.created[1];
    assert.equal(tPay.title, "重构支付网关 #支付 #API #核心");
    assert.equal(tWeb.title, "优化首页加载 #前端");

    // 2. Filter tasks by tag / tags (with or without leading #, case-insensitive).
    const byPay = await executeTool(client, "eisenhower_list_tasks", { tag: "#支付" });
    assert.deepEqual(byPay.tasks.map((t) => t.id), [tPay.id]);

    const byApi = await executeTool(client, "eisenhower_list_tasks", { tag: "api" });
    assert.deepEqual(byApi.tasks.map((t) => t.id), [tPay.id]);

    const byMulti = await executeTool(client, "eisenhower_list_tasks", { tags: ["前端", "核心"] });
    assert.equal(byMulti.count, 2);

    // 3. Trigger invisible behavior trajectory: postpone due_at + escalate Q2 -> Q1 + complete -> reopen.
    await executeTool(client, "eisenhower_update_task", {
      id: tPay.id,
      quadrant: 1,
      due_at: now + 24 * hourMs,
    });
    await executeTool(client, "eisenhower_update_task", { id: tPay.id, done: true });
    await executeTool(client, "eisenhower_update_task", { id: tPay.id, done: false });

    const history = await executeTool(client, "eisenhower_get_task_history", { id: tPay.id, limit: 10 });
    assert.equal(history.count, 5);
    assert.equal(history.events.filter((e) => e.kind === "status_changed").length, 2);
    const kinds = new Set(history.events.map((e) => e.kind));
    assert.ok(kinds.has("quadrant_moved"));
    assert.ok(kinds.has("due_postponed"));
    assert.ok(kinds.has("reopened"));

    // 4. Analytics exposes by_tag + behavior counts + procrastination_tasks.
    const analytics = await executeTool(client, "eisenhower_get_analytics", { days: 7 });
    assert.equal(analytics.postpone_events_in_window, 1);
    assert.equal(analytics.q2_to_q1_escalations_in_window, 1);
    assert.equal(analytics.reopen_events_in_window, 1);
    assert.ok(analytics.by_tag.some((t) => t.tag === "支付" && t.pending === 1));
    assert.ok(analytics.by_tag.some((t) => t.tag === "前端" && t.pending === 1));
    assert.equal(analytics.procrastination_tasks.length, 1);
    assert.equal(analytics.procrastination_tasks[0].task.id, tPay.id);
    assert.equal(analytics.procrastination_tasks[0].postpone_count, 1);
    assert.equal(analytics.procrastination_tasks[0].move_count, 1);
    assert.equal(analytics.procrastination_tasks[0].reopen_count, 1);

    // 5. Atomic batch_mutate: failing batch rolls back completely; valid batch applies mixed ops atomically.
    await assert.rejects(
      () =>
        executeTool(client, "eisenhower_batch_mutate", {
          ops: [
            { action: "create", title: "不应落库的任务", quadrant: 2, tags: ["测试"] },
            { action: "delete", id: 999999 },
          ],
        }),
      /不存在或已被删除/,
    );
    const afterRollback = await executeTool(client, "eisenhower_list_tasks", {});
    assert.equal(afterRollback.count, 2);

    const batchOk = await executeTool(client, "eisenhower_batch_mutate", {
      ops: [
        { action: "create", title: "补齐监控面板", quadrant: 2, tags: ["支付"], recurrence: "weekly" },
        { action: "complete", id: tWeb.id, done: true },
        { action: "update", id: tPay.id, priority: 95 },
      ],
    });
    assert.equal(batchOk.ok, true);
    assert.equal(batchOk.applied, 3);
    assert.equal(batchOk.created_ids.length, 1);
    assert.deepEqual(batchOk.updated_ids, [tWeb.id, tPay.id]);

    // 6. Condensed token-efficient digest (daily & weekly) + MCP resources & weekly-digest prompt.
    const digestWeekly = await executeTool(client, "eisenhower_get_digest", { period: "weekly" });
    assert.equal(digestWeekly.period, "weekly");
    assert.equal(digestWeekly.window_days, 7);
    assert.equal(digestWeekly.summary.completed_in_window, 1);
    assert.equal(digestWeekly.summary.postpone_events_in_window, 1);
    assert.equal(digestWeekly.summary.q2_to_q1_escalations_in_window, 1);
    assert.equal(digestWeekly.completed_highlights.length, 1);
    assert.equal(digestWeekly.completed_highlights[0].id, tWeb.id);
    assert.ok(digestWeekly.completed_highlights[0].tags.includes("前端"));
    assert.equal(digestWeekly.risk_watch.procrastination_top.length, 1);
    assert.ok(digestWeekly.top_tags.some((t) => t.tag === "支付"));

    const resDigest = await handleRpcMessage(client, {
      jsonrpc: "2.0",
      id: 301,
      method: "resources/read",
      params: { uri: "eisenhower://digest/weekly" },
    });
    assert.equal(JSON.parse(resDigest.result.contents[0].text).period, "weekly");

    const promptWeekly = await handleRpcMessage(client, {
      jsonrpc: "2.0",
      id: 302,
      method: "prompts/get",
      params: { name: "weekly-digest" },
    });
    assert.match(promptWeekly.result.messages[0].content.text, /eisenhower_get_digest/);
  } finally {
    await client.close();
  }

  // 7. CLI parity checks: digest, history, list --tag, batch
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
    const cliDigest = await runCli(["digest", "--period", "weekly", "--db", dbPath]);
    assert.equal(cliDigest.period, "weekly");
    assert.equal(cliDigest.summary.completed_in_window, 1);

    const cliByTag = await runCli(["list", "--tag", "支付", "--db", dbPath]);
    assert.equal(cliByTag.count, 2);

    const cliHistory = await runCli(["history", String(cliByTag.tasks[0].id), "--db", dbPath]);
    assert.ok(cliHistory.count >= 1);

    const cliBatch = await runCli([
      "batch",
      "--ops",
      JSON.stringify([{ action: "create", title: "CLI 批量创建", quadrant: 3, tags: ["运维"] }]),
      "--db",
      dbPath,
    ]);
    assert.equal(cliBatch.ok, true);
    assert.equal(cliBatch.created_ids.length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("EisenhowerBridgeClient skips redundant /v1/health probes and auto-reconnects when cached endpoint drops", async () => {
  const { dir, dbPath } = tempDbPath();

  // Part A: Standalone mode reuses in-process server with zero /v1/health probes.
  const standaloneClient = new EisenhowerBridgeClient({ dbPath, preferStandalone: true });
  try {
    await standaloneClient.ensureConnected();
    let healthHits = 0;
    const origDispatch = standaloneClient.standalone.dispatch.bind(standaloneClient.standalone);
    standaloneClient.standalone.dispatch = async (method, pathname, parsedUrl, req) => {
      if (pathname === "/v1/health") healthHits++;
      return origDispatch(method, pathname, parsedUrl, req);
    };

    await standaloneClient.call("/v1/stats");
    await standaloneClient.call("/v1/tasks");
    await standaloneClient.call("/v1/context");
    assert.equal(healthHits, 0);
  } finally {
    await standaloneClient.close();
  }

  // Part B: External remote endpoint caches verification within TTL and reconnects on ECONNREFUSED.
  const makeMockBridge = (label) => {
    let healthHits = 0;
    let dataHits = 0;
    const srv = http.createServer((req, res) => {
      const u = new URL(req.url || "/", "http://127.0.0.1");
      if (u.pathname === "/v1/health") {
        healthHits++;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, mode: "remote", label, task_planning: label === "second" }));
        return;
      }
      dataHits++;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, server: label, hits: dataHits }));
    });
    return {
      srv,
      getHealthHits: () => healthHits,
      getDataHits: () => dataHits,
      async start() {
        await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
        const addr = srv.address();
        return `http://127.0.0.1:${addr.port}`;
      },
      async stop() {
        await new Promise((resolve) => srv.close(() => resolve()));
      },
    };
  };

  const prevUrl = process.env.EISENHOWER_BRIDGE_URL;
  const prevToken = process.env.EISENHOWER_AGENT_TOKEN;
  const prevDbEnv = process.env.EISENHOWER_DB_PATH;
  delete process.env.EISENHOWER_DB_PATH;

  const srv1 = makeMockBridge("first");
  const srv2 = makeMockBridge("second");
  const url1 = await srv1.start();
  const url2 = await srv2.start();
  const client = new EisenhowerBridgeClient({ dbPath, preferStandalone: false });

  try {
    process.env.EISENHOWER_BRIDGE_URL = url1;
    process.env.EISENHOWER_AGENT_TOKEN = randomUUID();

    // First call probes /v1/health once; subsequent calls reuse cached endpoint without extra health probes.
    const r1 = await client.call("/v1/stats");
    const r2 = await client.call("/v1/stats");
    const r3 = await client.call("/v1/stats");
    assert.equal(r1.server, "first");
    assert.equal(r2.server, "first");
    assert.equal(r3.server, "first");
    // An older app must never acknowledge writes without saving their links.
    await assert.rejects(executeTool(client, "eisenhower_create_tasks", {
      tasks: [{ title: "验证", parent_id: 1 }],
    }), /不支持任务关系/);
    await assert.rejects(executeTool(client, "eisenhower_update_task", {
      id: 2, related_ids: [],
    }), /不支持任务关系/);
    await assert.rejects(executeTool(client, "eisenhower_list_tasks", { blocked: false }), /不支持任务关系/);
    await assert.rejects(executeTool(client, "eisenhower_list_tasks", { compact: true }), /不支持精简分页/);
    await assert.rejects(executeTool(client, "eisenhower_get_triage", { group_id: "example" }), /不支持简报/);
    await assert.rejects(client.call("/v1/context?group_id=example"), /不支持简报/);
    await assert.rejects(executeTool(client, "eisenhower_open_popup", { task_notes: { 1: "注意" } }), /不支持精简分页/);
    await assert.rejects(executeTool(client, "eisenhower_propose_changes", {
      proposals: [{ action: "restore", task_id: 1, title: "不能误建" }], wait: false,
    }), /UNSUPPORTED.*恢复提案/);
    await assert.rejects(client.call("/v1/popup", {
      method: "POST", body: { proposals: [{ action: "restroe", title: "不能误建" }] },
    }), /不支持的提案操作/);
    assert.equal(srv1.getHealthHits(), 1);
    assert.equal(srv1.getDataHits(), 3);

    // Simulate srv1 dying and environment/service switching to srv2 while still inside 30s TTL.
    await srv1.stop();
    process.env.EISENHOWER_BRIDGE_URL = url2;

    // Next call hits dead cached url1 -> ECONNREFUSED -> clears cache -> reconnects to srv2 -> succeeds!
    const r4 = await client.call("/v1/stats");
    assert.equal(r4.server, "second");
    assert.equal(srv2.getHealthHits(), 1);
    assert.equal(srv2.getDataHits(), 1);
    const planned = await executeTool(client, "eisenhower_list_tasks", { blocked: false });
    assert.equal(planned.server, "second");
    assert.equal(srv2.getDataHits(), 2);
  } finally {
    await client.close();
    await srv1.stop().catch(() => {});
    await srv2.stop().catch(() => {});
    if (prevUrl === undefined) delete process.env.EISENHOWER_BRIDGE_URL;
    else process.env.EISENHOWER_BRIDGE_URL = prevUrl;
    if (prevToken === undefined) delete process.env.EISENHOWER_AGENT_TOKEN;
    else process.env.EISENHOWER_AGENT_TOKEN = prevToken;
    if (prevDbEnv === undefined) delete process.env.EISENHOWER_DB_PATH;
    else process.env.EISENHOWER_DB_PATH = prevDbEnv;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("resolveApiKey caches keyring lookups with TTL, honors clearKeyringCache/applyAiConfigPatch, and bypasses cache for injected keyringLookup", () => {
  const { dir, dbPath } = tempDbPath();
  const db = new AgentTaskDb(dbPath);
  clearKeyringCache();

  try {
    db.setSettingsBatch([
      ["anthropic_api_key_set", "1"],
      ["openai_api_key_set", "1"],
    ]);

    // 1. Explicitly injected options.keyringLookup skips cache by default and runs on every call.
    let injectedCalls = 0;
    const injectedValues = [randomUUID(), randomUUID()];
    const injected = () => injectedValues[injectedCalls++];
    assert.equal(resolveApiKey(db, "anthropic", { env: {}, keyringLookup: injected }), injectedValues[0]);
    assert.equal(resolveApiKey(db, "anthropic", { env: {}, keyringLookup: injected }), injectedValues[1]);
    assert.equal(injectedCalls, 2);

    // 2. Cached lookup hits memory cache on repeated calls, and clearKeyringCache(slot) invalidates only that slot.
    let anthCalls = 0;
    let openaiCalls = 0;
    const anthValues = [randomUUID(), randomUUID(), randomUUID()];
    const anthLoader = () => anthValues[anthCalls++];
    const openaiValue = randomUUID();
    const openaiLoader = () => { openaiCalls++; return openaiValue; };

    assert.equal(
      resolveApiKey(db, "anthropic", { env: {}, keyringLookup: anthLoader, useKeyringCache: true }),
      anthValues[0],
    );
    assert.equal(
      resolveApiKey(db, "anthropic", { env: {}, keyringLookup: anthLoader, useKeyringCache: true }),
      anthValues[0],
    );
    assert.equal(anthCalls, 1);

    assert.equal(
      resolveApiKey(db, "openai", { env: {}, keyringLookup: openaiLoader, useKeyringCache: true }),
      openaiValue,
    );
    assert.equal(openaiCalls, 1);

    // bypassKeyringCache=true skips the cached value.
    assert.equal(
      resolveApiKey(db, "anthropic", {
        env: {},
        keyringLookup: anthLoader,
        useKeyringCache: true,
        bypassKeyringCache: true,
      }),
      anthValues[1],
    );
    assert.equal(anthCalls, 2);

    // Clearing anthropic_api_key slot leaves openai_api_key cached.
    clearKeyringCache("anthropic_api_key");
    assert.equal(
      resolveApiKey(db, "anthropic", { env: {}, keyringLookup: anthLoader, useKeyringCache: true }),
      anthValues[2],
    );
    assert.equal(anthCalls, 3);
    assert.equal(
      resolveApiKey(db, "openai", { env: {}, keyringLookup: openaiLoader, useKeyringCache: true }),
      openaiValue,
    );
    assert.equal(openaiCalls, 1);

    // 3. Negative cache caches null results so failed probes are not repeatedly spawned.
    clearKeyringCache();
    let missCalls = 0;
    const missLoader = () => {
      missCalls++;
      return null;
    };
    assert.equal(
      resolveApiKey(db, "anthropic", { env: {}, keyringLookup: missLoader, useKeyringCache: true }),
      null,
    );
    assert.equal(
      resolveApiKey(db, "anthropic", { env: {}, keyringLookup: missLoader, useKeyringCache: true }),
      null,
    );
    assert.equal(missCalls, 1);

    // 4. applyAiConfigPatch clears slot keyring cache when writing or clearing api_key.
    applyAiConfigPatch(db, {
      provider: "anthropic",
      model: "claude-sonnet-5-5",
      clear_api_key: true,
    });
    db.setSettingsBatch([["anthropic_api_key_set", "1"]]);
    assert.equal(
      resolveApiKey(db, "anthropic", { env: {}, keyringLookup: missLoader, useKeyringCache: true }),
      null,
    );
    assert.equal(missCalls, 2);

    // 5. Default path without keyringLookup works cleanly on unsupported platform (negative cached).
    clearKeyringCache();
    assert.equal(resolveApiKey(db, "anthropic", { env: {}, platform: "unsupported-test-os" }), null);
  } finally {
    clearKeyringCache();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("StandaloneAgentServer caches static files with stat revalidation and uses batch DB helpers", async () => {
  const { dir, dbPath } = tempDbPath();
  const distDir = path.join(dir, "dist");
  fs.mkdirSync(path.join(distDir, "assets"), { recursive: true });
  const indexHtml = path.join(distDir, "index.html");
  const assetJs = path.join(distDir, "assets", "app-abc123.js");
  fs.writeFileSync(indexHtml, "<!doctype html><html><body>v1</body></html>", "utf8");
  fs.writeFileSync(assetJs, "console.log('v1');", "utf8");

  const server = new StandaloneAgentServer({ dbPath, port: 0, distDir });
  const { url, token } = await server.start();

  try {
    // 1. Static cache populates and sends Cache-Control headers.
    const r1 = await fetch(`${url}/`);
    assert.equal(r1.status, 200);
    assert.equal(r1.headers.get("cache-control"), "no-cache");
    assert.match(await r1.text(), /v1/);
    assert.ok(server.staticCache.has(indexHtml));

    const rAsset = await fetch(`${url}/assets/app-abc123.js`);
    assert.equal(rAsset.status, 200);
    assert.match(rAsset.headers.get("cache-control") || "", /immutable/);
    assert.match(await rAsset.text(), /v1/);

    // 2. Updating file on disk invalidates cache via statSync check.
    fs.writeFileSync(indexHtml, "<!doctype html><html><body>v2-updated</body></html>", "utf8");
    const r2 = await fetch(`${url}/`);
    assert.equal(r2.status, 200);
    assert.match(await r2.text(), /v2-updated/);

    // 3. Batch POST /v1/tasks + POST /v1/popup/submit selected_task_ids work via batch helpers.
    const headers = {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
    };
    const batchRes = await (
      await fetch(`${url}/v1/tasks`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          tasks: [
            { title: "批量任务 A", quadrant: 1 },
            { title: "批量任务 B", quadrant: 2 },
          ],
        }),
      })
    ).json();
    assert.equal(batchRes.count, 2);

    const submitRes = await (
      await fetch(`${url}/v1/popup/submit`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          session_id: "sess-batch",
          action: "submitted",
          selected_task_ids: [batchRes.created[1].id, batchRes.created[0].id, 999999],
        }),
      })
    ).json();
    assert.deepEqual(
      submitRes.selected_tasks.map((t) => t.id),
      [batchRes.created[1].id, batchRes.created[0].id],
    );

    // A stale dist/ may still have a popup that turns restore into create.
    const open = await fetch(url + "/v1/popup", { method: "POST", headers,
      body: JSON.stringify({ no_browser: true, proposals: [{ action: "restore", task_id: 1 }] }) });
    assert.ok(open.ok);
    const popup = await fetch(server.popupUrl());
    assert.doesNotMatch(await popup.text(), /v2-updated/);
  } finally {
    await server.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Daily Triage endpoint (/v1/triage) and CLI triage / --recurrence flags work end-to-end", async () => {
  const { dir, dbPath } = tempDbPath();
  const server = new StandaloneAgentServer({ dbPath, port: 0 });
  const { url, token } = await server.start();
  try {
    const now = Date.now();
    const headers = {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
    };
    const created = await (
      await fetch(`${url}/v1/tasks`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          tasks: [
            { title: "已逾期 Q1", quadrant: 1, due_at: now - 3600_000, priority: 90 },
            { title: "临近截止 Q2", quadrant: 2, due_at: now + 6 * 3600_000, priority: 65, recurrence: "weekly" },
            { title: "远期 Q2", quadrant: 2, due_at: now + 10 * 86400_000, priority: 50 },
          ],
        }),
      })
    ).json();
    assert.equal(created.count, 3);

    const triage = await (await fetch(`${url}/v1/triage`, { headers })).json();
    assert.equal(triage.overdue.length, 1);
    assert.equal(triage.overdue[0].title, "已逾期 Q1");
    assert.equal(triage.promote_candidates.length, 1);
    assert.equal(triage.promote_candidates[0].task.title, "临近截止 Q2");
    assert.equal(triage.promote_candidates[0].task.recurrence, "weekly");
    assert.equal(triage.promote_candidates[0].suggested_quadrant, 1);
    assert.equal(triage.q1_focus.length, 1);
    assert.equal(triage.total_actionable, 2);
  } finally {
    await server.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const linkedFixture = JSON.parse(fs.readFileSync(new URL("./fixtures/linked-tasks.json", import.meta.url), "utf8"));
const taskIds = (items) => items.map((t) => t.id);

test("MCP reads direct links across pages without inventing scores, deadlines or recommendations", async () => {
  const { dir, dbPath } = tempDbPath();
  const client = new EisenhowerBridgeClient({ dbPath, preferStandalone: true });
  const tool = (name, args = {}) => executeTool(client, "eisenhower_" + name, args);
  try {
    const { created } = await tool("create_tasks", { tasks: linkedFixture.tasks });
    assert.deepEqual(created[0].plan, linkedFixture.first_plan);
    assert.deepEqual(created[1].plan.dependent_ids, [3]);
    assert.deepEqual(created[2].plan.depends_on_ids, [2]);
    assert.equal(created[1].priority, 12);
    assert.equal(created[1].due_at, null);
    assert.ok(!("effective_priority" in created[1].plan));
    assert.deepEqual(taskIds((await tool("list_tasks")).tasks), linkedFixture.priority_order);
    assert.deepEqual(taskIds((await tool("list_tasks", { blocked: false })).tasks), linkedFixture.ready);
    assert.deepEqual(taskIds((await tool("list_tasks", { blocked: true, parent_id: 1, limit: 1 })).tasks), [4]);
    const first = await tool("list_tasks", { compact: true, blocked: false, limit: 1 });
    assert.equal(first.next_offset, 1);
    assert.deepEqual(taskIds(first.tasks), [5]);
    const second = await tool("list_tasks", { compact: true, blocked: false, limit: 1, offset: first.next_offset });
    assert.equal(second.next_offset, null);
    assert.deepEqual(second.tasks[0], {
      id: 2, display_id: "2", title: "构建", quadrant: 4, priority: 12, due_at: null,
      status: "pending", archived: false, group_id: null, note_count: 0,
      done: false, tags: ["流水线"], plan: created[1].plan,
    });
    assert.deepEqual((await tool("list_tasks", { ids: [2, 2, 404] })).tasks, [created[1]]);
    await assert.rejects(tool("list_tasks", { sort: "execution" }), /Agent/);
    assert.ok(!("next_actions" in await tool("get_context", { max_per_quadrant: 1 })));
    const triage = await tool("get_triage");
    assert.ok(!("next_actions" in triage));
    assert.deepEqual(taskIds(triage.q1_focus), [1, 4]);
    assert.deepEqual(taskIds(triage.overdue), [1]);
    assert.deepEqual(taskIds((await tool("get_digest")).focus_top), [1, 4]);
    await tool("update_task", { id: 1, priority: 97, due_at: 2000 });
    const build = (await tool("list_tasks", { quadrant: 4 })).tasks[0];
    assert.equal(build.priority, 12);
    assert.equal(build.due_at, null);
    await tool("update_task", { id: 2, done: true });
    assert.deepEqual(taskIds((await tool("list_tasks", { blocked: false })).tasks), [5, 3]);
    await tool("batch_mutate", { ops: [{ action: "complete", id: 3 }, { action: "complete", id: 4 }] });
    assert.deepEqual(taskIds((await tool("list_tasks", { blocked: false })).tasks), [1, 5]);
    await tool("update_task", { id: 3, done: false });
    assert.deepEqual((await client.call("/v1/tasks/1")).task.plan.blocked_by_ids, [3]);
    assert.deepEqual((await tool("list_tasks", { done: true, blocked: false })).tasks, []);
  } finally {
    await client.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("links are durable, symmetric, removable and atomic even for mixed graph cycles", () => {
  const { dir, dbPath } = tempDbPath();
  let db = new AgentTaskDb(dbPath);
  try {
    db.createTasksBatch(linkedFixture.tasks);
    db.close();
    db = new AgentTaskDb(dbPath);
    assert.deepEqual(db.getTask(1).plan, linkedFixture.first_plan);
    for (const patch of [
      { parent_id: 1 }, { depends_on_ids: [1] }, { related_ids: [1] },
      { parent_id: 4 }, { related_ids: [12345] }, { depends_on_ids: null },
      { parent_id: "@missing" }, { depends_on_ids: ["2"] },
    ]) {
      assert.throws(() => db.patchTask(1, { ...patch, done: true, title: "应回滚" }));
    }
    assert.equal(db.getTask(1).title, "版本交付");
    assert.equal(db.getTask(1).done, false);
    assert.throws(() => db.executeBatchOps([
      { action: "create", title: "回滚", ref: "temp" },
      { action: "update", id: 5, parent_id: "@temp" },
      { action: "update", id: 2, depends_on_ids: [1], quadrant: 2 },
    ]), /循环/);
    assert.equal(db.getTasks().length, 5);
    assert.equal(db.getTaskEvents(2).length, 0);
    assert.throws(() => db.createTasksBatch([{ title: "A", ref: "x" }, { title: "B", ref: "x" }]));
    assert.throws(() => db.createTask({ title: "无效", ref: "x", parent_id: "@x" }));
    assert.throws(() => db.createTask({ title: "无效", parent_id: 404 }));
    assert.equal(db.getTasks().length, 5);
    db.patchTask(1, { related_ids: [] });
    assert.equal(db.getTask(5).plan, null);
    db.patchTask(1, { related_ids: [5, 5] });
    assert.deepEqual(db.getTask(5).plan.related_ids, [1]);
    db.deleteTask(3);
    assert.deepEqual(db.getTask(4).plan.blocked_by_ids, []);
    assert.deepEqual(db.filterTasks({ deleted_only: true, blocked: false }), []);
    assert.deepEqual(taskIds(db.filterTasks({ ids: [3,4], include_deleted: true, blocked: false })), [4]);
    assert.throws(() => db.executeBatchOps([{ action: "restore", id: 3, related_ids: [4] }]));
    assert.throws(() => db.executeBatchOps([{ action: "delete", id: 4, parent_id: null }]));
    assert.throws(() => db.executeBatchOps([{ action: "update", id: 4, ref: "invalid" }]));
    assert.deepEqual(db.getTask(1).plan.child_ids, [4]);
    assert.throws(() => db.patchTask(4, { depends_on_ids: [3] }), /删除/);
    assert.throws(() => db.patchTask(2, { depends_on_ids: [1] }), /循环/);
    db.restoreTasks([3]);
    assert.deepEqual(db.getTask(1).plan, linkedFixture.first_plan);
    db.patchTask(3, { parent_id: null, depends_on_ids: [] });
    assert.deepEqual(db.getTask(1).plan.child_ids, [4]);
    assert.equal(db.getTask(2).plan, null);
    assert.deepEqual(db.getTask(3).plan.dependent_ids, [4]);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("MCP restore proposals keep the original task through preview, cancellation and confirmation", async () => {
  const client = new EisenhowerBridgeClient({ dbPath: ":memory:", preferStandalone: true });
  const post = (route, body) => client.call("/v1/popup" + route, { method: "POST", body });
  try {
    const { result } = await handleRpcMessage(client, { jsonrpc: "2.0", id: 1, method: "tools/list" });
    const schema = result.tools.find(t => t.name === "eisenhower_propose_changes").inputSchema;
    assert.ok(schema.properties.proposals.items.properties.action.enum.includes("restore"));
    assert.equal((await client.call("/v1/health")).restore_proposals, true);
    const db = client.standalone.db;
    db.executeBatchOps([{ action: "create", title: "原任务", description: "保留", quadrant: 4 }]);
    db.executeBatchOps([{ action: "delete", id: 1 }]);
    for (const cancel of [true, false]) {
      const { session_id } = await executeTool(client, "eisenhower_propose_changes", {
        proposals: [{ id: "card-2", action: "restore", task_id: 1, ...(cancel ? {} : { title: "仅作提示" }) }],
        no_browser: true, wait: false,
      });
      const { proposals } = await client.call("/v1/popup/state");
      assert.equal(proposals[0].action, "restore");
      const body = { session_id, accepted_proposals: proposals };
      const preview = await post("/preview", body);
      assert.deepEqual(preview.provisional_ids, []);
      assert.equal(preview.changes[0].id, 1);
      assert.equal(preview.changes[0].title, "原任务");
      assert.equal(db.getTasks().length, 0);
      const receipt = await post("/submit", { ...body, action: cancel ? "cancelled" : "submitted",
        preconditions: preview.preconditions });
      assert.deepEqual(receipt.applied_task_ids, cancel ? [] : [1]);
      assert.equal(db.getTasks().length, cancel ? 0 : 1);
    }
    const task = db.getTask(1);
    assert.deepEqual([task.title, task.description, task.quadrant], ["原任务", "保留", 4]);
  } finally { await client.close(); }
});

test("invalid proposals cannot replace a pending review or turn a restore into a create", async () => {
  const client = new EisenhowerBridgeClient({ dbPath: ":memory:", preferStandalone: true });
  try {
    await client.ensureConnected();
    const server = client.standalone;
    const post = async (route, body) => {
      const res = await fetch(server.url + "/v1/popup" + route, {
        method: "POST", headers: { Authorization: "Bearer " + server.token }, body: JSON.stringify(body),
      });
      const reply = await res.json();
      if (!res.ok) throw new Error(reply.error);
      return reply;
    };
    const original = await post("", { proposals: [{ title: "兼容省略操作" }], no_browser: true });
    assert.equal(original.payload.proposals[0].action, "create");
    for (const proposal of [{ action: "unknown" }, { action: "" }, { action: "restore" }, { action: "create", task_id: 1 }]) {
      await assert.rejects(post("", { no_browser: true, proposals: [{ ...proposal, title: "不能误建" }] }), /提案|task_id/);
    }
    assert.equal(server.currentPopup.session_id, original.session_id);
    const stale = { accepted_proposals: [{ action: "create", task_id: 1, title: "误认的恢复" }] };
    await assert.rejects(post("/preview", stale), /task_id/);
    await assert.rejects(post("/submit", stale), /task_id/);
    assert.equal(server.db.getTasks().length, 0);
  } finally { await client.close(); }
});

test("review keeps sparse updates, resolves selected refs, rolls back orphaned proposals and advertises MCP schemas", async () => {
  const { dir, dbPath } = tempDbPath();
  const client = new EisenhowerBridgeClient({ dbPath, preferStandalone: true });
  try {
    const rpc = (method) => handleRpcMessage(client, { jsonrpc: "2.0", id: 1, method });
    const tools = (await rpc("tools/list")).result.tools;
    for (const name of ["create_tasks", "batch_mutate", "update_task", "propose_changes"]) {
      const tool = tools.find((t) => t.name === "eisenhower_" + name);
      const input = tool.inputSchema.properties;
      const props = (input.tasks || input.ops || input.proposals)?.items.properties ?? input;
      assert.ok(props.priority && props.depends_on_ids && props.parent_id && props.related_ids);
      assert.match(tool.description, /先查/);
    }
    assert.match((await rpc("initialize")).result.instructions, /优先/);
    const { task } = await client.call("/v1/tasks", { method: "POST", body: {
      title: "上线", description: "保留", quadrant: 1, priority: 92.5, due_at: 1000, recurrence: "weekly",
    } });
    await executeTool(client, "eisenhower_propose_changes", {
      no_browser: true, wait: false, proposals: [
        { action: "create", ref: "report", title: "交付报告", priority: 80 },
        { action: "create", ref: "qa", title: "验收", parent_id: "@report" },
        { action: "update", task_id: task.id, depends_on_ids: ["@qa"] },
      ],
    });
    const { proposals } = await client.call("/v1/popup/state");
    const simulate = (accepted_proposals) => client.call("/v1/popup/preview", {
      method: "POST", body: { accepted_proposals },
    });
    const projection = await simulate(proposals);
    assert.equal(projection.affected_count, 3);
    assert.ok(!("next_actions" in projection));
    assert.equal(projection.changes[2].title, "验收");
    assert.equal(projection.changes[2].after.state, "ready");
    assert.equal(projection.changes[0].after.state, "blocked");
    await assert.rejects(simulate(proposals.slice(1)), /@ref/);
    assert.deepEqual((await client.call("/v1/popup/state")).proposals, proposals);
    assert.deepEqual((await client.call("/v1/tasks")).tasks, [task]);
    const submit = (accepted_proposals) => client.call("/v1/popup/submit", {
      method: "POST", body: { action: "submitted", accepted_proposals },
    });
    const orphan = await submit(proposals.slice(1));
    assert.equal(orphan.errors.length, 1);
    assert.deepEqual(orphan.applied_tasks, []);
    assert.equal((await client.call("/v1/tasks")).count, 1);
    const reviewed = await submit(proposals);
    assert.deepEqual(reviewed.errors, []);
    assert.deepEqual((await client.call("/v1/popup/state")).proposals, []);
    const [report, qa, launch] = reviewed.applied_tasks;
    assert.deepEqual(report.plan.child_ids, [qa.id]);
    assert.equal(qa.plan.parent_id, report.id);
    assert.deepEqual(launch.plan.blocked_by_ids, [qa.id]);
    for (const field of ["title", "description", "quadrant", "priority", "due_at", "recurrence"]) {
      assert.equal(launch[field], task[field]);
    }
  } finally {
    await client.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("preview uses real validation and rolls back links, edits, history, new tasks and recurring instances", async () => {
  const { dir, dbPath } = tempDbPath();
  const client = new EisenhowerBridgeClient({ dbPath, preferStandalone: true });
  try {
    await executeTool(client, "eisenhower_create_tasks", { tasks: linkedFixture.tasks });
    const before = await client.call("/v1/tasks");
    const ops = [
      { action: "update", id: 1, priority: 99, due_at: 2000, quadrant: 2 },
      { action: "complete", id: 2, recurrence: "daily" },
      { action: "create", ref: "audit", title: "复核" },
      { action: "update", id: 4, depends_on_ids: [3, "@audit"] },
    ];
    const preview = await executeTool(client, "eisenhower_preview_changes", { ops });
    assert.equal(preview.preview, true);
    assert.equal(preview.provisional_ids.length, 2);
    const qa = preview.changes.find((t) => t.id === 3);
    assert.equal(qa.before.state, "blocked");
    assert.equal(qa.after.state, "ready");
    assert.equal(qa.after.priority, 45);
    assert.equal((await client.call("/v1/tasks/1/events")).count, 0);
    await assert.rejects(executeTool(client, "eisenhower_preview_changes", {
      ops: [{ action: "update", id: 2, depends_on_ids: [1] }],
    }), /循环.*#1 → #3 → #2 → #1/);
    await assert.rejects(executeTool(client, "eisenhower_preview_changes", {
      ops: [{ action: "create", ref: "check", title: "复核", parent_id: 2, depends_on_ids: [2] }],
    }), /循环.*#2 → @check → #2/);
    assert.deepEqual(await client.call("/v1/tasks"), before);
  } finally {
    await client.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI preview, add, update and list support links and explicit clearing", async () => {
  const { dir, dbPath } = tempDbPath();
  const { execFileSync } = await import("node:child_process");
  const run = (...args) => JSON.parse(execFileSync(process.execPath, [
    path.join(__dirname, "cli.mjs"), ...args, "--db", dbPath,
  ], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }));
  try {
    const parent = run("add", "验收", "--priority", "95").task;
    const first = run("add", "准备", "--parent", String(parent.id), "--priority", "20").task;
    const next = run("add", "演示", "--parent", String(parent.id), "--depends-on", String(first.id),
      "--related", String(parent.id)).task;
    assert.deepEqual(next.plan.blocked_by_ids, [first.id]);
    const page = run("list", "--compact", "--parent", String(parent.id), "--limit", "1");
    assert.deepEqual(taskIds(page.tasks), [next.id]);
    assert.equal(page.next_offset, 1);
    assert.deepEqual(taskIds(run("list", "--compact", "--parent", String(parent.id), "--offset", "1").tasks), [first.id]);
    const shown = run("popup", "--no-browser", "--mode", "focus", "--task-ids", first.id + "," + next.id,
      "--task-notes", JSON.stringify({ [first.id]: "先确认验收范围" }));
    assert.ok(!("popup_url" in shown) && !("token" in shown));
    assert.deepEqual(shown.payload.task_ids, [first.id, next.id]);
    assert.equal(shown.payload.task_notes[first.id], "先确认验收范围");
    const preview = run("preview", "--ops", JSON.stringify([{ action: "complete", id: first.id }]));
    assert.equal(preview.changes.find(t => t.id === next.id).after.state, "ready");
    assert.deepEqual(taskIds(run("list", "--blocked", "false").tasks), [first.id]);
    const cleared = run("update", String(next.id), "--parent", "none", "--depends-on", "none", "--related", "none");
    assert.equal(cleared.task.plan, null);
    assert.throws(() => run("update", String(next.id), "--parent", "zero"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("sibling order depends only on their own priorities", () => {
  const db = new AgentTaskDb(":memory:");
  try {
    db.createTasksBatch([
      { title: "项目", ref: "p", priority: 98, due_at: 1000 },
      { title: "稍后", parent_id: "@p", priority: 40 },
      { title: "优先", parent_id: "@p", priority: 50 },
    ]);
    assert.deepEqual(taskIds(db.filterTasks({ parent_id: 1 })), [3, 2]);
    db.patchTask(2, { priority: 60 });
    assert.deepEqual(taskIds(db.filterTasks({ parent_id: 1 })), [2, 3]);
  } finally {
    db.close();
  }
});

test("child numbers survive legacy migration, sorting, trash, reparenting and transaction rollback", () => {
  const { dir, dbPath } = tempDbPath();
  let db = new AgentTaskDb(dbPath);
  try {
    db.createTasksBatch(Array.from({ length: 14 }, (_, i) => ({ title: "任务 " + (i + 1) })));
    const children = db.createTasksBatch(Array.from({ length: 10 }, (_, i) =>
      ({ title: "子任务", parent_id: 14, priority: i + 1 })));
    assert.deepEqual(children.map(t => t.display_id), children.map((_, i) => "14." + (i + 1)));
    const [nested] = db.createTasksBatch([{ title: "下级", parent_id: 15 }]);
    assert.equal(nested.display_id, "14.1.1");
    assert.equal(db.getTask(14).display_id, "14");
    const before = db.getTasks();
    // Simulate the schema immediately before numbers were introduced.
    db.conn.exec("DROP TRIGGER task_slot_insert; DROP TRIGGER task_slot_update; DROP TABLE task_child_slots;");
    db.close();
    db = new AgentTaskDb(dbPath);
    assert.deepEqual(db.getTasks(), before);
    assert.equal(db.filterTasks({ parent_id: 14, limit: 1 })[0].display_id, "14.10");
    db.patchTask(15, { priority: 100 });
    assert.equal(db.filterTasks({ parent_id: 14, limit: 1 })[0].display_id, "14.1");
    db.executeBatchOps([{ action: "delete", id: 16 }]);
    assert.equal(db.filterTasks({ deleted_only: true })[0].display_id, "14.2");
    assert.equal(db.getTask(17).display_id, "14.3");
    const preview = db.executeBatchOps([{ action: "create", title: "候选", parent_id: 14 }], true);
    assert.equal(preview.changes[0].after.display_id, "14.11");
    assert.throws(() => db.executeBatchOps([
      { action: "create", title: "撤销", parent_id: 14 },
      { action: "update", id: 14, parent_id: nested.id },
    ]), /循环/);
    // An older task attached later gets a new slot, never a lower sibling's slot.
    db.patchTask(1, { parent_id: 14 });
    assert.equal(db.getTask(1).display_id, "14.11");
    db.executeBatchOps([{ action: "restore", id: 16 }]);
    assert.equal(db.getTask(16).display_id, "14.2");
    const move = [{ action: "update", id: 15, parent_id: 13 }];
    const change = db.executeBatchOps(move, true).changes.find(c => c.id === nested.id);
    assert.deepEqual([change.before.display_id, change.after.display_id], ["14.1.1", "13.1.1"]);
    assert.equal(db.getTask(nested.id).display_id, "14.1.1");
    db.executeBatchOps(move);
    assert.equal(db.getTask(nested.id).display_id, "13.1.1");
    assert.equal(db.getTask(16).display_id, "14.2");
    assert.deepEqual(db.filterTasks({ ids: "14.1" }), []);
    db.patchTask(15, { parent_id: null });
    assert.equal(db.getTask(nested.id).display_id, "15.1");
    db.patchTask(15, { parent_id: 14 });
    db.close();
    db = new AgentTaskDb(dbPath);
    assert.equal(db.getTask(nested.id).display_id, "14.1.1");
    assert.equal(db.getTask(1).display_id, "14.11");
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("MCP and CLI resolve exact dotted numbers, including 14.10 and hidden ancestors", async () => {
  const { dir, dbPath } = tempDbPath();
  const client = new EisenhowerBridgeClient({ dbPath, preferStandalone: true });
  const tool = (name, args) => executeTool(client, "eisenhower_" + name, args);
  const { execFileSync } = await import("node:child_process");
  const run = (...args) => JSON.parse(execFileSync(process.execPath, [
    path.join(__dirname, "cli.mjs"), ...args, "--db", dbPath,
  ], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }));
  try {
    await tool("create_tasks", { tasks: [
      ...Array.from({ length: 14 }, (_, i) => ({ title: "任务 " + (i + 1) })),
      ...Array.from({ length: 10 }, (_, i) => ({ title: "子任务", parent_id: 14, priority: i + 1 })),
    ] });
    const list = async args => (await tool("list_tasks", { compact: true, ...args })).tasks;
    assert.deepEqual(taskIds(await list({ ids: ["14.10", 15] })), [24, 15]);
    assert.deepEqual(taskIds(await list({ q: "#14.1" })), [15]);
    assert.deepEqual(taskIds(await list({ q: "14.10" })), [24]);
    assert.equal((await list({ parent_id: 14, offset: 9, limit: 1 }))[0].display_id, "14.1");
    assert.equal(run("add", "更深", "--parent", "14.10").task.display_id, "14.10.1");
    assert.equal(run("update", "14.10", "--title", "新版").task.id, 24);
    assert.equal((await list({ ids: ["14.1"] }))[0].title, "子任务");
    assert.deepEqual(taskIds(await list({ parent_id: "14.10" })), [25]);
    assert.deepEqual(await list({ parent_id: "14.1" }), []);
    assert.throws(() => run("delete", "14.0"));
    assert.throws(() => run("delete", "14.100"));
    run("delete", "14.1");
    assert.deepEqual(taskIds(await list({ ids: ["14.10"] })), [24]);
    run("restore", "14.1");
    run("toggle", "14.10");
    const m = await tool("find_similar_completed", { q: "#14.10" });
    assert.equal(m.matches[0].display_id, "14.10");
    assert.equal((await list({ ids: ["14.10.1"] }))[0].display_id, "14.10.1");
    assert.equal(run("list", "--ids", "14.1").tasks[0].id, 15);
  } finally {
    await client.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("long chains remain local on read and simulations never advance write cursors", () => {
  const db = new AgentTaskDb(":memory:");
  try {
    const length = 1200;
    const tasks = Array.from({ length }, (_, i) => ({
      ref: "t" + i, title: "步骤" + i, priority: 10,
      depends_on_ids: i ? ["@t" + (i - 1)] : [],
    }));
    db.createTasksBatch(tasks);
    const stamp = db.lastStamp;
    const changes = db.executeBatchOps([{ action: "update", id: length, priority: 98, due_at: 10 }], true);
    assert.equal(changes.affected_count, 1);
    assert.equal(changes.changes.length, 1);
    assert.equal(changes.changes[0].id, length);
    assert.deepEqual(changes.changes[0].after.plan.blocked_by_ids, [length - 1]);
    assert.throws(() => db.executeBatchOps([{ action: "update", id: 1, depends_on_ids: [length] }], true), /循环/);
    assert.equal(db.lastStamp, stamp);
    assert.equal(db.getTask(1).priority, 10);
    assert.equal(db.getTask(1).due_at, null);
  } finally {
    db.close();
  }
});

const workspaceFixture = JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures/workspace.json"), "utf8"));

test("workspace migrates legacy done without resetting stages, manual waiting or deadlines", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const { dir, dbPath } = tempDbPath();
  const old = new DatabaseSync(dbPath);
  old.exec(`CREATE TABLE tasks(id INTEGER PRIMARY KEY AUTOINCREMENT,title TEXT,description TEXT,
    quadrant INTEGER,priority REAL,importance_score REAL,urgency_score REAL,done INTEGER,created_at INTEGER,completed_at INTEGER);
    INSERT INTO tasks VALUES(1,'旧任务','原描述',1,60,2,2,1,100,999),(2,'待办','原文',2,60,2,2,0,100,NULL)`);
  old.close();
  let db = new AgentTaskDb(dbPath);
  try {
    assert.equal(db.getTask(1).status, "done");
    assert.equal(db.getTask(1).completed_at, 999);
    assert.equal(db.getTask(2).status, "pending");
    db.patchTask(2, { status: "in_progress", due_at: 1 });
    db.close();
    db = new AgentTaskDb(dbPath);
    assert.equal(db.patchTask(2, { title: "已改名", done: false }).status, "in_progress");
    const child = db.createTask({ title: "子项", parent_id: 2 });
    const dep = db.createTask({ title: "前置" });
    db.patchTask(2, { status: "waiting", depends_on_ids: [dep.id] });
    db.patchTask(child.id, { status: "canceled" });
    db.patchTask(dep.id, { status: "canceled" });
    assert.deepEqual(db.getTask(2).plan.blocked_by_ids, [dep.id]);
    assert.deepEqual(db.getTask(2).plan.canceled_dependency_ids, [dep.id]);
    assert.equal(db.getStats().total, 2);
    assert.equal(db.getStats().pending, 1);
    assert.equal(db.filterTasks({ status: "canceled" }).length, 2);
    db.setDone(dep.id, true);
    assert.deepEqual(db.getTask(2).plan.blocked_by_ids, []);
    assert.equal(db.getTask(2).status, "waiting");
    assert.equal(db.filterTasks({ actionable: true }).length, 0);
    db.patchTask(2, { status: "in_review" });
    assert.equal(db.filterTasks({ actionable: true }).length, 0);
    db.patchTask(2, { status: "in_progress" });
    assert.deepEqual(db.filterTasks({ actionable: true }).map(t => t.id), [2]);
    assert.equal(db.getTask(2).description, "原文");
    assert.equal(db.getTask(2).due_at, 1);
    assert.throws(() => db.patchTask(2, { status: "in_progress", done: true }), /冲突/);
    assert.throws(() => db.patchTask(2, { status: "blocked" }), /状态/);
    db.conn.exec("UPDATE tasks SET done=1,completed_at=999 WHERE id=2");
    assert.equal(db.getTask(2).status, "done");
    db.conn.exec("UPDATE tasks SET done=0,completed_at=NULL WHERE id=2");
    assert.equal(db.getTask(2).status, "pending");
  } finally { db.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test("workspace preview, group archive, opt-in notes, similarity and split keep earlier work intact", async () => {
  const client = new EisenhowerBridgeClient({ dbPath: ":memory:", preferStandalone: true });
  const tool = (name, args) => executeTool(client, "eisenhower_" + name, args);
  const list = async args => (await tool("list_tasks", args)).tasks;
  const run = ops => tool("batch_mutate", { ops });
  try {
    const { setup, finish } = workspaceFixture;
    await tool("preview_changes", { ops: setup });
    assert.equal((await tool("list_groups")).count, 0);
    const group = (await run(setup)).created_group_ids[0];
    assert.equal((await tool("list_groups")).groups[0].uid, group);
    assert.equal((await list({ group_id: group })).length, 4);
    await assert.rejects(run([{ action: "archive_group", group_id: group }]), /未完成/);
    await tool("preview_changes", { ops: finish });
    assert.equal((await tool("list_task_notes", { id: 1 })).count, 0);
    assert.deepEqual(await list({ done: true }), []);
    await run(finish);
    assert.equal((await list({ status: "done" })).length, 3);
    assert.equal((await list({ status: "canceled" }))[0].id, 4);
    await run([{ action: "archive_group", group_id: group }]);
    assert.equal((await list({ done: true, archived: true })).length, 3);
    await assert.rejects(tool("update_task", { id: 1, done: false }), /归档/);
    const reference = await tool("list_task_notes", { id: 1 });
    assert.equal(reference.count, 1);
    assert.equal(reference.notes[0].author, "agent");
    assert.equal(reference.notes[0].body, "双架构验收");
    const original = await list({ done: true });
    assert.equal(original.find(t => t.id === 1).note_count, 2);
    assert.ok(!JSON.stringify(original).includes("仅限详情"));
    assert.equal((await tool("find_similar_completed", { q: "仅限详情" })).count, 0);
    const noteHit = await tool("find_similar_completed", { q: "双架构" });
    assert.equal(noteHit.matches[0].id, 1);
    assert.deepEqual(noteHit.matches[0].reasons, ["可复用备注相关"]);
    const hit = await tool("find_similar_completed", { task_id: 5 });
    assert.equal(hit.matches[0].id, 1);
    assert.equal(hit.matches[0].steps, 2);
    const options = { mode: "split", source_id: 1, target_task_id: 5 };
    const missing = await tool("draft_history", { ...options, source_ids: [3] });
    assert.deepEqual(missing.ops, []);
    assert.equal(missing.missing[0].dependency_id, 2);
    const draft = await tool("draft_history", options);
    assert.equal(draft.ops.length, 2);
    assert.deepEqual(draft.ops[1].depends_on_ids, ["@s2"]);
    assert.deepEqual(draft.preview.provisional_ids, [6, 7]);
    assert.equal((await list({})).length, 1);
    await tool("update_task", { id: 5, status: "waiting" });
    await assert.rejects(run(draft.ops), /拆分目标已变化/);
    const final = await tool("draft_history", options);
    await run(final.ops);
    const pending = await list({});
    assert.equal(pending.find(t => t.id === 5).status, "waiting");
    assert.deepEqual(pending.find(t => t.id === 5).plan.child_ids, [6, 7]);
    assert.equal(pending.find(t => t.id === 6).due_at, null);
    assert.equal(pending.find(t => t.id === 7).origin_id, 3);
    assert.deepEqual(pending.find(t => t.id === 7).plan.blocked_by_ids, [6]);
    assert.deepEqual(await list({ done: true }), original);
    assert.equal((await tool("draft_history", options)).skipped.length, 2);
    await assert.rejects(run(final.ops), /同名步骤/);
    const reuse = await tool("draft_history", { mode: "reuse", source_group_id: group, group_name: "新一轮" });
    assert.equal(reuse.ops.length, 4);
    await tool("update_task", { id: 3, title: "来源已变" });
    await assert.rejects(run(reuse.ops), /来源任务已变化/);
    assert.equal((await tool("list_groups")).count, 1);
    await tool("delete_task", { id: 1 });
    assert.equal((await tool("find_similar_completed", { q: "双架构" })).count, 0);
    assert.equal((await tool("list_task_notes", { id: 1 })).count, 0);
  } finally { await client.close(); }
});

test("late review after timeout is idempotent, interleaved cancellation does not write", async () => {
  const client = new EisenhowerBridgeClient({ dbPath: ":memory:", preferStandalone: true });
  const tool = (name, args) => executeTool(client, "eisenhower_" + name, args);
  const lookup = session_id => tool("get_popup_session", { session_id });
  const submit = body => client.call("/v1/popup/submit", { method: "POST", body });
  try {
    const proposals = [{ action: "create_group", title: "本轮" },
      { action: "create", title: "验证", group_id: "@new", status: "in_progress" },
      { action: "create", title: "发布说明", group_id: "@new" }];
    const first = await tool("propose_changes", { proposals, no_browser: true, wait: true, timeout_ms: 1000 });
    assert.equal(first.status, "timeout");
    assert.equal((await lookup(first.session_id)).status, "pending");
    const second = await tool("propose_changes", { proposals, no_browser: true, wait: false });
    await submit({ session_id: second.session_id, action: "cancelled", accepted_proposals: proposals });
    const yes = { session_id: first.session_id, action: "submitted", accepted_proposals: proposals.slice(0,2), rejected_count: 1, note: "只要验证" };
    const accepted = await submit(yes);
    assert.deepEqual(await submit(yes), accepted);
    const reply = await lookup(first.session_id);
    assert.deepEqual(reply, await lookup(first.session_id));
    assert.equal(reply.result.applied_tasks[0].status, "in_progress");
    assert.equal(reply.result.rejected_count, 1);
    assert.equal(reply.result.note, "只要验证");
    assert.equal((await lookup(second.session_id)).status, "cancelled");
    assert.equal((await lookup("unknown")).status, "unknown");
    assert.equal((await tool("list_tasks")).count, 1);
    assert.equal((await tool("list_groups")).count, 1);
    await client.close();
    assert.equal((await lookup(first.session_id)).status, "unknown");
  } finally { await client.close(); }
});

test("guarded batches reject stale inbound links and dates, replay committed IDs across restart", async () => {
  const { dir, dbPath } = tempDbPath();
  const client = new EisenhowerBridgeClient({ dbPath, preferStandalone: true });
  const tool = (name, args) => executeTool(client, "eisenhower_" + name, args);
  const ops = workspaceFixture.guarded;
  const preview = () => tool("preview_changes", { ops });
  const commit = (preconditions, changes = ops) => tool("batch_mutate", {
    ops: changes, preconditions, idempotency_key: "workspace.execute-1",
  });
  try {
    await tool("batch_mutate", { ops: workspaceFixture.setup });
    const first = await preview();
    assert.equal(first.preconditions.request, workspaceFixture.fingerprint);
    assert.equal(JSON.stringify(first).includes(ops[1].note.body), false);
    await tool("update_task", { id: 2, due_at: 777 });
    await assert.rejects(commit(first.preconditions), /任务 #2.*重新查询/);
    const updated = await preview();
    await tool("create_tasks", { tasks: [{ title: "新增子项", parent_id: 5 }] });
    await assert.rejects(commit(updated.preconditions), /任务 #6/);
    const latest = await preview();
    const changed = structuredClone(ops);
    delete changed[0].parent_id;
    await assert.rejects(commit(latest.preconditions, changed), /操作内容已变化/);
    assert.equal((await tool("list_groups")).count, 1);
    assert.equal((await tool("list_task_notes", { id: 5 })).count, 0);
    await tool("update_task", { id: 4, title: "与本次操作无关" });
    const original = await commit(latest.preconditions);
    assert.deepEqual(original.created_ids, [7, 8]);
    await client.close();
    assert.deepEqual(await commit(latest.preconditions), original);
    await assert.rejects(commit(latest.preconditions, changed), /幂等键/);
    assert.equal((await tool("list_groups")).count, 2);
    assert.equal((await tool("list_task_notes", { id: 5 })).count, 1);
    assert.equal((await tool("list_tasks")).count, 8);
  } finally { await client.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test("single-page review keeps the reviewed recurrence even across the next deadline", t => {
  const start = new Date(2026, 0, 15, 11).getTime();
  let now = start;
  t.mock.method(Date, "now", () => now);
  const db = new AgentTaskDb(":memory:");
  t.after(() => db.close());
  db.executeBatchOps([{ action: "create", title: "日巡检", recurrence: "daily",
    due_at: new Date(2026, 0, 14, 11, 0, 5).getTime() }]);
  const ops = [{ action: "complete", id: 1 }];
  const page = db.executeBatchOps(ops, true);
  assert.equal(page.changes[1].after.due_at, start + 5000);
  now += 6000;
  const result = db.executeBatchOps(ops, false, page);
  assert.equal(result.spawned_tasks[0].due_at, page.changes[1].after.due_at);
});

test("recompleting a recurring task cannot spawn an unreviewed occurrence", t => {
  const start = new Date(2026, 0, 15, 11).getTime();
  let now = start;
  t.mock.method(Date, "now", () => now);
  const db = new AgentTaskDb(":memory:");
  t.after(() => db.close());
  const ops = [{ action: "complete", id: 1 }];
  db.executeBatchOps([{ action: "create", title: "日巡检", recurrence: "daily",
    due_at: new Date(2026, 0, 14, 11, 0, 5).getTime() }, ...ops, { action: "update", id: 1, done: false }]);
  const page = db.executeBatchOps(ops, true);
  assert.equal(page.affected_count, 1);
  now += 6000;
  assert.deepEqual(db.executeBatchOps(ops, false, page).spawned_tasks, []);
  assert.equal(db.getTasks().length, 2);
  db.executeBatchOps([{ action: "update", id: 1, done: false }]);
  const latest = db.executeBatchOps(ops, true);
  now += 900001;
  assert.throws(() => db.executeBatchOps(ops, false, latest), /STALE_PREVIEW/);
  assert.equal(db.getTask(1).done, false);
});

test("review rejects newly added grandchildren before a move can silently renumber a second page", async () => {
  const client = new EisenhowerBridgeClient({ dbPath: ":memory:", preferStandalone: true });
  const post = (path, body) => client.call("/v1/" + path, { method: "POST", body });
  try {
    await post("tasks/batch", { ops: [
      { action: "create", title: "上架", ref: "root" },
      { action: "create", title: "验收", parent_id: "@root" },
      { action: "create", title: "发布" },
    ] });
    const proposals = [{ action: "update", task_id: 1, parent_id: 3 }];
    const { session_id } = await post("popup", { proposals, no_browser: true });
    const preview = cursor => post("popup/preview", { accepted_proposals: proposals, cursor });
    const submit = preconditions => post("popup/submit", { session_id, accepted_proposals: proposals, preconditions });
    const first = await preview();
    assert.equal(first.affected_count, 3);
    await post("tasks/batch", { ops: Array.from({ length: 38 }, (_, i) =>
      ({ action: "create", title: "检查 " + i, parent_id: 2 })) });
    const stale = await submit(first.preconditions);
    assert.equal(stale.outcome, "failed");
    assert.equal(client.standalone.db.getTask(4).display_id, "1.1.1");
    const next = await preview();
    assert.equal(next.affected_count, 41);
    assert.ok(next.next_cursor);
    assert.equal((await submit((await preview(next.next_cursor)).preconditions)).outcome, "applied");
    assert.equal(client.standalone.db.getTask(4).display_id, "3.1.1.1");
  } finally { await client.close(); }
});

test("detaching a subtree watches descendants through deleted parents and ignores unrelated edits", () => {
  const db = new AgentTaskDb(":memory:");
  try {
    db.executeBatchOps([
      { action: "create", title: "发布", ref: "root" },
      { action: "create", title: "上架", ref: "stage", parent_id: "@root" },
      { action: "create", title: "验收", ref: "checks", parent_id: "@stage" },
      { action: "create", title: "清单", parent_id: "@checks" },
      { action: "create", title: "其他计划" },
    ]);
    db.executeBatchOps([{ action: "delete", id: 3 }]);
    const ops = [{ action: "update", task_id: 2, parent_id: null }];
    const preview = () => db.executeBatchOps(ops, true).preconditions;
    const commit = preconditions => db.executeBatchOps(ops, false, { preconditions });
    const first = preview();
    db.executeBatchOps([{ action: "update", id: 4, title: "新清单" }]);
    assert.throws(() => commit(first), /任务 #4/);
    assert.equal(db.getTask(4).display_id, "1.1.1.1");
    const next = preview();
    db.executeBatchOps([{ action: "update", id: 5, title: "另一个计划" }]);
    commit(next);
    assert.equal(db.getTask(4).display_id, "2.1.1");
  } finally { db.close(); }
});

test("restore previews detect newly visible dependencies in both directions", () => {
  const db = new AgentTaskDb(":memory:");
  try {
    db.executeBatchOps([
      { action: "create", title: "审核", ref: "review" },
      { action: "create", title: "上架", depends_on_ids: ["@review"] },
    ]);
    for (const id of [1, 2]) {
      const other = 3 - id;
      db.executeBatchOps([1, 2].map(id => ({ action: "delete", id })));
      const ops = [{ action: "restore", id }];
      const first = db.executeBatchOps(ops, true);
      assert.equal(first.affected_count, 1);
      db.executeBatchOps([{ action: "restore", id: other }]);
      assert.throws(() => db.executeBatchOps(ops, false, first), /已变化/);
      const next = db.executeBatchOps(ops, true);
      assert.equal(next.affected_count, 2);
      db.executeBatchOps(ops, false, next);
      assert.deepEqual(db.getTask(2).plan.blocked_by_ids, [1]);
    }
  } finally { db.close(); }
});

test("split of a single nested step guards its historical root and reusable notes", async () => {
  const client = new EisenhowerBridgeClient({ dbPath: ":memory:", preferStandalone: true });
  const tool = (name, args) => executeTool(client, "eisenhower_" + name, args);
  const batch = ops => tool("batch_mutate", { ops });
  const draft = () => tool("draft_history", { mode: "split", source_id: 1, target_task_id: 4, source_ids: [3] });
  const commit = ({ ops, preview }) => tool("batch_mutate", { ops, preconditions: preview.preconditions });
  try {
    await batch([
      { action: "create", title: "上次发布", ref: "release" },
      { action: "create", title: "安装验证", ref: "check", parent_id: "@release" },
      { action: "create", title: "核对清单", parent_id: "@check" },
      { action: "create", title: "本次发布" },
    ]);
    await batch([3, 2, 1].map(id => ({ action: "complete", id })));
    const first = await draft();
    await batch([{ action: "add_note", id: 1, note: { body: "暂停发布", reusable: true } }]);
    await assert.rejects(commit(first), /复用备注 #1/);
    const second = await draft();
    await batch([{ action: "update", id: 1, title: "上次发版" }]);
    await assert.rejects(commit(second), /任务 #1/);
    const latest = await draft();
    await batch([{ action: "add_note", id: 1, note: { body: "个人记录" } }]);
    assert.deepEqual((await commit(latest)).created_ids, [5]);
  } finally { await client.close(); }
});

test("moving a task rechecks reserved child numbers and the destination path", () => {
  const db = new AgentTaskDb(":memory:");
  try {
    db.executeBatchOps([
      { action: "create", title: "准备" },
      { action: "create", title: "其他" },
      { action: "create", title: "交付", ref: "root" },
      { action: "create", title: "验收", parent_id: "@root" },
    ]);
    const ops = [{ action: "update", id: 1, parent_id: 4 }];
    const preview = () => db.executeBatchOps(ops, true);
    const commit = page => db.executeBatchOps(ops, false, page);
    const first = preview();
    assert.equal(first.changes[0].after.display_id, "3.1.1");
    db.executeBatchOps([{ action: "update", id: 2, parent_id: 4 }, { action: "update", id: 2, parent_id: null }]);
    assert.throws(() => commit(first), /已变化/);
    const second = preview();
    assert.equal(second.changes[0].after.display_id, "3.1.2");
    db.executeBatchOps([{ action: "delete", id: 3 }]);
    const hidden = preview();
    assert.equal(hidden.changes.find(c => c.id === 4).after.plan.parent_id, null);
    assert.throws(() => commit(second), /已变化/);
    db.executeBatchOps([{ action: "restore", id: 3 }]);
    assert.throws(() => commit(hidden), /已变化/);
    const visible = preview();
    db.executeBatchOps([{ action: "update", id: 3, parent_id: 2 }]);
    assert.throws(() => commit(visible), /已变化/);
    assert.equal(db.getTask(1).display_id, "1");
    commit(preview());
    assert.equal(db.getTask(1).display_id, "2.1.1.2");
  } finally { db.close(); }
});

test("deletion needs fresh approval after a new note, even when it is private", t => {
  const db = new AgentTaskDb(":memory:");
  t.after(() => db.close());
  db.executeBatchOps([{ action: "create", title: "上线决策" }]);
  const ops = [{ action: "delete", id: 1 }];
  const preview = db.executeBatchOps(ops, true);
  db.executeBatchOps([{ action: "add_note", id: 1, note: { body: "还有问题待处理", kind: "decision" } }]);
  assert.throws(() => db.executeBatchOps(ops, false, preview), /已变化/);
  assert.equal(db.getTask(1).note_count, 1);
  db.executeBatchOps(ops, false, db.executeBatchOps(ops, true));
  assert.equal(db.getTask(1), null);
});

test("deleting or restoring a history source previews all copies and guards new ones", async () => {
  const { client, db, group, outside, post } = await setupAccess();
  try {
    const copy = i => ({ action: "create", title: "复用步骤 " + i, group_id: outside,
      origin_id: 3, origin_updated_at: db.getTask(3).updated_at });
    const remove = [{ action: "delete", id: 3 }];
    const first = await post("tasks/preview", { ops: remove });
    db.executeBatchOps(Array.from({ length: 40 }, (_, i) => copy(i)));
    await assert.rejects(post("tasks/batch", { ops: remove, preconditions: first.preconditions }), /已变化/);
    for (const action of ["delete", "restore"]) {
      const ops = [{ action, id: 3 }];
      setTestAccess(db, "direct", [group]);
      await assert.rejects(post("tasks/preview", { ops }), /ACCESS_DENIED/);
      await assert.rejects(post("tasks/batch", { ops }), /ACCESS_DENIED/);
      setTestAccess(db, "direct", [group, outside]);
      const page = await post("tasks/preview", { ops });
      assert.equal(page.affected_count, 41);
      assert.ok(page.next_cursor);
      const last = await post("tasks/preview", { ops, cursor: page.next_cursor });
      const [before, after] = action === "delete" ? [3, null] : [null, 3];
      const copies = [...page.changes.slice(1), ...last.changes];
      assert.equal(copies.length, 40);
      for (const change of copies) {
        assert.equal(change.before.origin_id, before);
        assert.equal(change.after.origin_id, after);
      }
      await post("tasks/batch", { ops, preconditions: last.preconditions });
      assert.equal(db.getTask(9).origin_id, after);
    }
  } finally { await client.close(); }
});

test("repeat splits reuse nested copies and attach later selections to their copied parent", async () => {
  const client = new EisenhowerBridgeClient({ dbPath: ":memory:", preferStandalone: true });
  const tool = (name, args) => executeTool(client, "eisenhower_" + name, args);
  const run = ops => tool("batch_mutate", { ops });
  const draft = extra => tool("draft_history", { mode: "split", source_id: 1, target_task_id: 5, ...extra });
  try {
    await run([
      { action: "create", title: "历史发布", ref: "root" },
      { action: "create", title: "验收", ref: "check", parent_id: "@root" },
      { action: "create", title: "签名", ref: "sign", parent_id: "@check" },
      { action: "create", title: "安装", parent_id: "@check", depends_on_ids: ["@sign"] },
      { action: "create", title: "本次发布" },
    ]);
    await run([3, 4, 2, 1].map(id => ({ action: "complete", id })));
    const selection = { source_ids: [2, 3] };
    await run((await draft(selection)).ops);
    const repeated = await draft(selection);
    assert.deepEqual(repeated.ops, []);
    assert.deepEqual(repeated.skipped.map(s => [s.id, s.existing_id]), [[2, 6], [3, 7]]);
    await run([{ action: "update", id: 6, title: "本轮验收" }, { action: "update", id: 7, title: "校验签名" }]);
    const gap = await draft({ source_ids: [3, 4] });
    assert.deepEqual(gap.ops, []);
    assert.equal(gap.missing[0].existing_id, 7);
    const remaining = await draft({ source_ids: [3, 4], dependency_map: { 3: 7 } });
    assert.deepEqual(remaining.ops[0].depends_on_ids, [7]);
    assert.deepEqual(remaining.ops.map(op => [op.origin_id, op.parent_id]), [[4, 6]]);
    await run(remaining.ops);
    assert.deepEqual((await draft()).ops, []);
    assert.deepEqual((await tool("list_tasks", { parent_id: 6 })).tasks.map(t => t.id).sort(), [7, 8]);
  } finally { await client.close(); }
});

test("split ignores canceled, deleted or unrelated copies and same titles on other branches", async () => {
  const client = new EisenhowerBridgeClient({ dbPath: ":memory:", preferStandalone: true });
  const tool = (name, args) => executeTool(client, "eisenhower_" + name, args);
  const run = ops => tool("batch_mutate", { ops });
  const draft = target_task_id => tool("draft_history", { mode: "split", source_id: 1, target_task_id });
  try {
    await run([
      { action: "create", title: "历史发布", ref: "root" },
      { action: "create", title: "验收", ref: "check", parent_id: "@root" },
      { action: "create", title: "安装", parent_id: "@check" },
      { action: "create", title: "另一轮" },
      { action: "create", title: "本次发布", ref: "target" },
      { action: "create", title: "手动步骤", ref: "manual", parent_id: "@target" },
      { action: "create", title: "安装", parent_id: "@manual" },
    ]);
    await run([3, 2, 1].map(id => ({ action: "complete", id })));
    await run((await draft(4)).ops);
    const { created_ids } = await run((await draft(5)).ops);
    assert.deepEqual(created_ids, [10, 11]);
    await run([{ action: "set_status", id: 11, status: "canceled" }]);
    const replacement = await draft(5);
    assert.deepEqual(replacement.ops.map(op => [op.origin_id, op.parent_id]), [[3, 10]]);
    await run(replacement.ops);
    await run([{ action: "delete", id: 12 }]);
    assert.deepEqual((await draft(5)).ops.map(op => [op.origin_id, op.parent_id]), [[3, 10]]);
  } finally { await client.close(); }
});

async function splitFixture(t) {
  const client = new EisenhowerBridgeClient({ dbPath: ":memory:", preferStandalone: true });
  t.after(() => client.close());
  const run = ops => executeTool(client, "eisenhower_batch_mutate", { ops });
  const { created_group_ids: [group] } = await run([
    { action: "create_group", title: "发布" },
    { action: "create", title: "上次发布", ref: "root" },
    { action: "create", title: "验收", parent_id: "@root", ref: "check", group_id: "@new" },
    { action: "create", title: "签名", parent_id: "@check", ref: "sign", group_id: "@new" },
    { action: "create", title: "安装", parent_id: "@check", depends_on_ids: ["@sign"] },
    { action: "create", title: "本次发布", group_id: "@new" },
  ]);
  await run([3, 4, 2, 1].map(id => ({ action: "complete", id })));
  const options = { mode: "split", source_id: 1, target_task_id: 5 };
  const draft = async extra => {
    const args = { ...options, ...extra };
    const result = await executeTool(client, "eisenhower_draft_history", args);
    const legacy = { call: client.call.bind(client) };
    assert.deepEqual(result, await executeTool(legacy, "eisenhower_draft_history", args));
    const { preview, ...plan } = result;
    assert.deepEqual(plan, draftHistory(client.standalone.db.getTasks(), args));
    return result;
  };
  await run((await draft({ source_ids: [2, 3], title_overrides: { 3: "校验签名" } })).ops);
  return { run, draft, group, scope: () => client.call("/v1/history/scope", { method: "POST", body: options }) };
}

test("a renamed nested dependency can be suggested but still requires explicit replacement", async t => {
  const { draft } = await splitFixture(t);
  const gap = await draft({ source_ids: [4] });
  assert.deepEqual(gap.ops, []);
  assert.equal(gap.missing[0].existing_id, 7);
  const linked = await draft({ source_ids: [4], dependency_map: { 3: 7 } });
  assert.deepEqual(linked.ops[0].depends_on_ids, [7]);
  assert.equal(linked.ops[0].parent_id, 6);
});

test("split retains pending copies below consecutive canceled parents", async t => {
  const { run, draft } = await splitFixture(t);
  await run([
    { action: "create", title: "上一阶段", parent_id: 5, ref: "outer" },
    { action: "create", title: "原计划", parent_id: "@outer", ref: "inner" },
    { action: "update", id: 6, parent_id: "@inner" },
    { action: "set_status", id: 9, status: "canceled" },
    { action: "set_status", id: 8, status: "canceled" },
  ]);
  const repeated = await draft({ source_ids: [2, 3] });
  assert.deepEqual(repeated.ops, []);
  assert.deepEqual(repeated.skipped.map(s => s.existing_id), [6, 7]);
});

test("split keeps completed copies in the source group from becoming new steps", async t => {
  const { run, draft, group } = await splitFixture(t);
  await run([7, 6].map(id => ({ action: "complete", id })));
  const repeated = await draft({ source_id: undefined, source_group_id: group });
  assert.deepEqual(repeated.ops, []);
  assert.ok(repeated.skipped.some(s => s.id === 7 && s.existing_id === 7));
});

test("split checks same-title siblings under a copied parent without loading unrelated branches", async t => {
  const { run, draft, scope } = await splitFixture(t);
  await run([
    { action: "create", title: "其他阶段", parent_id: 5, ref: "other" },
    { action: "create", title: "安装", parent_id: "@other" },
    { action: "create", title: "安装", parent_id: 6 },
    { action: "create", title: "与拆分无关", parent_id: 7 },
  ]);
  const result = await draft({ source_ids: [4] });
  assert.deepEqual(result.skipped.map(s => s.existing_id), [10]);
  assert.deepEqual(result.missing, []);
  assert.ok(!(await scope()).tasks.some(t => t.id === 9 || t.id === 11));
});

test("split only suggests an eligible replacement for a copied dependency", async t => {
  const { run, draft } = await splitFixture(t);
  await run([{ action: "complete", id: 7 }]);
  const choice = { source_ids: [4] };
  assert.equal((await draft(choice)).missing[0].existing_id, 7);
  await run([{ action: "update", id: 7, archived: true }]);
  const gap = await draft(choice);
  assert.deepEqual(gap.ops, []);
  assert.equal(gap.missing[0].existing_id, undefined);
  await assert.rejects(draft({ ...choice, dependency_map: { 3: 7 } }), /本轮可用/);
});

test("restoring a copy rechecks its source's visibility, not edits to the source title", () => {
  const db = new AgentTaskDb(":memory:");
  try {
    db.executeBatchOps([{ action: "create", title: "旧步骤" }, { action: "complete", id: 1 }]);
    db.executeBatchOps([{ action: "create", title: "本轮", origin_id: 1, origin_updated_at: db.getTask(1).updated_at },
      { action: "delete", id: 2 }]);
    const ops = [{ action: "restore", id: 2 }];
    for (const action of ["delete", "restore"]) {
      const page = db.executeBatchOps(ops, true);
      assert.equal(page.changes[0].after.origin_id, action === "delete" ? 1 : null);
      db.executeBatchOps([{ action, id: 1 }]);
      assert.throws(() => db.executeBatchOps(ops, false, page), /已变化/);
      assert.equal(db.getTask(2), null);
    }
    const page = db.executeBatchOps(ops, true);
    db.executeBatchOps([{ action: "update", id: 1, title: "改名" }]);
    db.executeBatchOps(ops, false, page);
    assert.equal(db.getTask(2).origin_id, 1);
  } finally { db.close(); }
});

test("another prerequisite or child changing the unlock result invalidates a review", () => {
  for (const parent of [false, true]) {
    const db = new AgentTaskDb(":memory:");
    try {
      db.executeBatchOps([
        { action: "create", title: "校验" },
        { action: "create", title: "签名" },
        { action: "create", title: "发布", depends_on_ids: parent ? [1] : [1, 2] },
        ...(parent ? [{ action: "update", id: 2, parent_id: 3 }] : []),
      ]);
      const ops = [{ action: "complete", id: 1 }];
      for (const action of ["delete", "restore", "complete"]) {
        const first = db.executeBatchOps(ops, true);
        db.executeBatchOps([{ action, id: 2 }]);
        assert.notEqual(db.executeBatchOps(ops, true).unlocked_count, first.unlocked_count);
        assert.throws(() => db.executeBatchOps(ops, false, first), /已变化/);
        assert.equal(db.getTask(1).done, false);
      }
      const page = db.executeBatchOps(ops, true);
      db.executeBatchOps([{ action: "update", id: 2, title: "更新签名说明" }]);
      db.executeBatchOps(ops, false, page);
      assert.deepEqual(db.getTask(3).plan.blocked_by_ids, []);
    } finally { db.close(); }
  }
});

test("clearing relations cannot remove an incoming link added and trashed after preview", () => {
  const db = new AgentTaskDb(":memory:");
  try {
    db.executeBatchOps([{ action: "create", title: "校验" }]);
    const ops = [{ action: "update", id: 1, related_ids: [] }];
    const first = db.executeBatchOps(ops, true);
    db.executeBatchOps([{ action: "create", title: "签名", related_ids: [1] }, { action: "delete", id: 2 }]);
    assert.throws(() => db.executeBatchOps(ops, false, first), /已变化/);
    db.executeBatchOps([{ action: "restore", id: 2 }]);
    assert.deepEqual(db.getTask(2).plan.related_ids, [1]);
  } finally { db.close(); }
});

test("returning to a reserved number ignores unrelated reservations but a fresh child needs the next number", () => {
  const db = new AgentTaskDb(":memory:");
  try {
    db.executeBatchOps([{ action: "create", title: "发布" }, { action: "create", title: "签名", parent_id: 1 },
      { action: "create", title: "其他" }, { action: "update", id: 2, parent_id: null }]);
    const move = [{ action: "update", id: 2, parent_id: 1 }];
    const mixed = [...move, { action: "create", title: "验收", parent_id: 1 }];
    const saved = db.executeBatchOps(move, true);
    const both = db.executeBatchOps(mixed, true);
    db.executeBatchOps([{ action: "update", id: 3, parent_id: 1 }, { action: "update", id: 3, parent_id: null }]);
    assert.throws(() => db.executeBatchOps(mixed, false, both), /已变化/);
    assert.deepEqual(db.executeBatchOps(move, true).changes, saved.changes);
    db.executeBatchOps(move, false, saved);
    assert.equal(db.getTask(2).display_id, "1.1");
  } finally { db.close(); }
});

test("a split ignores unrelated manual grandchildren but rejects a concurrent nested copy", () => {
  const db = new AgentTaskDb(":memory:");
  try {
    db.executeBatchOps(workspaceFixture.setup);
    db.executeBatchOps(workspaceFixture.finish);
    db.executeBatchOps([{ action: "create", title: "手动步骤", parent_id: 5 },
      { action: "create", title: "其他分支", parent_id: 6 }]);
    const ops = [{ action: "create", title: "校验", parent_id: 5, target_id: 5,
      target_updated_at: db.getTask(5).updated_at, origin_id: 2, origin_updated_at: db.getTask(2).updated_at }];
    const page = db.executeBatchOps(ops, true);
    db.executeBatchOps([{ action: "update", id: 7, title: "不影响本次拆分" }]);
    db.executeBatchOps([{ action: "complete", id: 7 }]);
    assert.deepEqual(db.executeBatchOps(ops, true).changes, page.changes);
    db.executeBatchOps(ops, false, page);
    const next = [{ ...ops[0], title: "签名", origin_id: 3, origin_updated_at: db.getTask(3).updated_at }];
    const second = db.executeBatchOps(next, true);
    db.executeBatchOps([{ ...next[0], title: "校验签名", parent_id: 7 }]);
    assert.throws(() => db.executeBatchOps(next, false, second), /已变化/);
    assert.equal(db.getTasks().filter(t => t.origin_id === 3).length, 1);
  } finally { db.close(); }
});

test("the writer rejects a stale split into a copied parent that already has that child", () => {
  const db = new AgentTaskDb(":memory:");
  try {
    db.executeBatchOps(workspaceFixture.setup);
    db.executeBatchOps(workspaceFixture.finish);
    const target = { target_id: 5, target_updated_at: db.getTask(5).updated_at };
    db.executeBatchOps([{ action: "create", ...target, parent_id: 5, title: "本轮验收",
      origin_id: 2, origin_updated_at: db.getTask(2).updated_at }]);
    const steps = [{ action: "create", ...target, title: "核对签名", parent_id: 6,
      origin_id: 3, origin_updated_at: db.getTask(3).updated_at }];
    db.executeBatchOps(steps, true);
    db.executeBatchOps([{ action: "create", parent_id: 6, title: "核对签名" }]);
    assert.throws(() => db.executeBatchOps(steps, true), /同名步骤/);
    assert.throws(() => db.executeBatchOps(steps), /同名步骤/);
    assert.deepEqual(db.getTask(6).plan.child_ids, [7]);
    db.executeBatchOps([{ action: "set_status", id: 7, status: "canceled" }]);
    db.executeBatchOps(steps);
    assert.equal(db.getTask(8).plan.parent_id, 6);
  } finally { db.close(); }
});

test("guarded review checks only reusable source notes and commits the final selection once", async () => {
  const { dir, dbPath } = tempDbPath();
  const client = new EisenhowerBridgeClient({ dbPath, preferStandalone: true });
  const post = (path, body) => client.call("/v1/" + path, { method: "POST", body });
  try {
    await post("tasks/batch", { ops: workspaceFixture.setup });
    await post("tasks/batch", { ops: workspaceFixture.finish });
    const draft = await executeTool(client, "eisenhower_draft_history", { mode: "reuse", source_id: 1 });
    const accepted_proposals = draft.proposals.slice(0, 2);
    const { session_id } = await post("popup", { proposals: draft.proposals, no_browser: true });
    const project = () => post("popup/preview", { accepted_proposals });
    const submit = preconditions => post("popup/submit", { accepted_proposals, session_id, preconditions,
      rejected_count: 2, action: "submitted", idempotency_key: "review." + session_id });
    const first = await project();
    const note = reusable => post("tasks/batch", { ops: [{ action: "add_note", id: 1, note: { body: "验收变更", reusable } }] });
    await note(true);
    const stale = await submit(first.preconditions);
    assert.deepEqual(stale.applied_tasks, []);
    assert.match(stale.errors[0], /复用备注 #1/);
    assert.equal((await client.call("/v1/groups")).count, 1);
    const next = await project();
    await note(false);
    const applied = await submit(next.preconditions);
    assert.equal(applied.applied_count, 2);
    assert.equal(applied.applied_tasks[0].origin_id, 1);
    assert.equal(applied.created_group_ids[0], applied.applied_tasks[0].group_id);
    await client.close();
    const replay = await submit(next.preconditions);
    assert.deepEqual(replay.created_group_ids, applied.created_group_ids);
    assert.deepEqual(replay.applied_tasks, applied.applied_tasks);
    assert.equal((await client.call("/v1/groups")).count, 2);
    assert.equal((await client.call("/v1/tasks?include_done=true")).count, 5);
  } finally { await client.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test("split keeps missing prerequisites visible until a current step is chosen or explicitly released", async () => {
  const client = new EisenhowerBridgeClient({ dbPath: ":memory:", preferStandalone: true });
  const tool = (name, args) => executeTool(client, "eisenhower_" + name, args);
  const batch = ops => tool("batch_mutate", { ops });
  const draft = extra => tool("draft_history", { mode: "split", source_id: 1, target_task_id: 5, ...extra });
  try {
    await batch(workspaceFixture.setup);
    await batch(workspaceFixture.finish);
    await batch([{ action: "create", title: "检查 Windows 包", parent_id: 5 }]);
    const gap = await draft({});
    assert.deepEqual(gap.ops, []);
    assert.deepEqual(gap.proposals, []);
    assert.equal(gap.skipped[0].existing_id, 6);
    assert.equal(gap.missing[0].existing_id, 6);
    assert.equal(gap.missing[0].dependency_id, 2);
    const released = await draft({ source_ids: [3], release_missing: true });
    assert.deepEqual(released.ops[0].depends_on_ids, []);
    assert.equal(released.missing.length, 1);
    for (const invalid of [1, 2, 3, 4, 5, 900]) {
      await assert.rejects(draft({ source_ids: [3], dependency_map: { 2: invalid } }), /本轮可用/);
    }
    await assert.rejects(draft({ dependency_map: { 12: 6 } }), /不需要替换/);
    await assert.rejects(draft({ source_ids: [3], title_overrides: { 2: "未选步骤" } }), /未选中/);
    await assert.rejects(draft({ title_overrides: { 2: "同名", 3: " 同名 " } }), /同名/);
    const args = { source_ids: [3], title_overrides: { 3: "核对本轮清单" }, dependency_map: { 2: 6 } };
    const plan = await draft(args);
    assert.equal(plan.ops[0].title, "核对本轮清单");
    assert.equal(plan.ops[0].origin_id, 3);
    assert.deepEqual(plan.proposals[0].depends_on_ids, [6]);
    assert.deepEqual(plan.preview.changes[0].after.plan.blocked_by_ids, [6]);
    assert.equal((await tool("list_tasks")).count, 2);
    const commit = draft => tool("batch_mutate", { ops: draft.ops, preconditions: draft.preview.preconditions });
    await batch([{ action: "update", id: 6, title: "检查安装版" }]);
    await assert.rejects(commit(plan), /任务 #6/);
    const next = await draft(args);
    await batch([{ action: "add_note", id: 1, note: { body: "复盘已变", reusable: true } }]);
    await assert.rejects(commit(next), /复用备注 #1/);
    assert.equal((await tool("list_tasks")).count, 2);
    const result = await commit(await draft(args));
    assert.deepEqual(result.created_ids, [7]);
    assert.deepEqual((await tool("list_tasks", { ids: [7] })).tasks[0].plan.depends_on_ids, [6]);
    assert.deepEqual((await tool("list_tasks", { ids: [3], done: true })).tasks[0].plan.depends_on_ids, [2]);
  } finally { await client.close(); }
});

test("history can copy a parent depending on its child while rejecting real cycles and incomplete selections", async () => {
  const client = new EisenhowerBridgeClient({ dbPath: ":memory:", preferStandalone: true });
  const tool = (name, args) => executeTool(client, "eisenhower_" + name, args);
  const run = ops => tool("batch_mutate", { ops });
  try {
    await run(workspaceFixture.setup);
    await run(workspaceFixture.finish);
    await run([{ action: "update", id: 1, depends_on_ids: [3] }]);
    const draft = await tool("draft_history", { mode: "reuse", source_id: 1 });
    assert.equal(draft.ops.length, 4);
    const [group, root, win, check] = draft.ops;
    assert.deepEqual(root.depends_on_ids, ["@s3"]);
    assert.equal(win.parent_id, "@s1");
    assert.equal(check.parent_id, "@s1");
    await assert.rejects(run([group, root, win]), /@ref/);
    await assert.rejects(run([group, root, { ...win, depends_on_ids: ["@s1"] }, check]), /循环/);
    await assert.rejects(run([{ action: "create", title: "普通任务", depends_on_ids: ["@later"] },
      { action: "create", title: "常规后项", ref: "later" }]), /@ref/);
    assert.equal((await tool("list_groups")).count, 1);
    assert.equal((await tool("list_tasks")).count, 1);
    const result = await tool("batch_mutate", { ops: draft.ops, preconditions: draft.preview.preconditions });
    const [p, w, c] = result.created_ids;
    const created = (await tool("list_tasks", { group_id: result.created_group_ids[0] })).tasks;
    const parent = created.find(t => t.id === p);
    assert.deepEqual(parent.plan.child_ids, [w, c]);
    assert.deepEqual(parent.plan.depends_on_ids, [c]);
    assert.deepEqual(parent.plan.blocked_by_ids, [w, c]);
    assert.deepEqual(created.find(t => t.id === c).plan.depends_on_ids, [w]);
    assert.deepEqual((await tool("list_tasks", { ids: [1], done: true })).tasks[0].plan.depends_on_ids, [3]);
  } finally { await client.close(); }
});

test("checklist suggestions span note pages, stay optional and exclude ordinary notes", async () => {
  const client = new EisenhowerBridgeClient({ dbPath: ":memory:", preferStandalone: true });
  const tool = (name, args) => executeTool(client, "eisenhower_" + name, args);
  const run = ops => tool("batch_mutate", { ops });
  const options = { mode: "split", source_id: 1, target_task_id: 2 };
  try {
    await run([
      { action: "create", title: "上轮发版", description: "准备工作\n- [x] 验证安装包\n2、核对说明" },
      { action: "create", title: "本轮发版", quadrant: 1 },
      { action: "complete", id: 1 },
      { action: "add_note", id: 1, note: { body: "- 个人备忘" } },
      { action: "add_note", id: 1, note: { body: "* 核对说明\n- 比对校验清单", reusable: true } },
    ]);
    await run(Array.from({ length: 100 }, () => ({ action: "add_note", id: 1, note: { body: "进展", reusable: true } })));
    const draft = await tool("draft_history", options);
    assert.deepEqual(draft.ops, []);
    assert.deepEqual(draft.proposals, []);
    assert.deepEqual(draft.suggestions.map(s => s.title), ["验证安装包", "核对说明", "比对校验清单"]);
    assert.ok(draft.suggestions.every(s => s.parent_id === 2 && s.origin_id === 1 && s.reason.includes("建议")));
    assert.equal((await tool("draft_history", { ...options, source_ids: [] })).suggestions, undefined);
    assert.equal((await tool("list_tasks")).count, 1);
    assert.equal((await tool("list_groups")).count, 0);
  } finally { await client.close(); }
});

test("checklist drafts reject changes between the source and notes or between note pages", async () => {
  const client = new EisenhowerBridgeClient({ dbPath: ":memory:", preferStandalone: true });
  const options = { mode: "split", source_id: 1, target_task_id: 2 };
  const note = body => ({ action: "add_note", id: 1, note: { body, reusable: true } });
  const draft = bridge => executeTool(bridge, "eisenhower_draft_history", options);
  try {
    await client.ensureConnected();
    const db = client.standalone.db;
    db.executeBatchOps([
      { action: "create", title: "上次检查" }, { action: "complete", id: 1 },
      { action: "create", title: "再次检查" }, note("- 核对清单"),
    ]);
    db.executeBatchOps(Array.from({length: 100}, () => note("进度")));
    for (const after of ["/v1/history/scope", "/v1/tasks/1/notes"]) {
      let changed = false;
      const interleaved = {
        ensureConnected: () => client.ensureConnected(),
        async call(route, request) {
          const page = await client.call(route, request);
          if (!changed && route.split("?")[0] === after) {
            changed = true;
            db.executeBatchOps([note("- 新增步骤")]);
          }
          return page;
        },
      };
      await assert.rejects(draft(interleaved), /STALE_CURSOR/);
      assert.ok(changed);
    }
    const current = await draft(client);
    assert.deepEqual(current.suggestions.map(s => s.title).sort(), ["新增步骤", "核对清单"]);
    assert.deepEqual(current, await draft({ call: client.call.bind(client) }));
  } finally { await client.close(); }
});

test("CLI workspace queries, draft edits and guarded retries use the same task IDs", async () => {
  const { dir, dbPath } = tempDbPath();
  const { execFileSync } = await import("node:child_process");
  const run = (...args) => JSON.parse(execFileSync(process.execPath, [
    path.join(__dirname, "cli.mjs"), ...args, "--db", dbPath,
  ], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }));
  try {
    const group = run("batch", "--ops", JSON.stringify(workspaceFixture.setup)).created_group_ids[0];
    assert.equal(run("context", "--group", group).pending_count, 4);
    assert.equal(run("triage", "--group", group).pending_count, 4);
    run("batch", "--ops", JSON.stringify(workspaceFixture.finish));
    assert.equal(run("groups", "--limit", "1").groups[0].uid, group);
    assert.deepEqual(run("notes", "1").notes.map(n => n.body), ["双架构验收"]);
    assert.equal(run("list", "--status", "done", "--group", group).count, 3);
    assert.equal(run("list", "--status", "canceled").tasks[0].id, 4);
    assert.deepEqual(taskIds(run("list", "--actionable", "true").tasks), [5]);
    assert.equal(run("similar", "--task", "5", "--group", group).matches[0].id, 1);
    assert.equal(run("similar", "双架构", "--completed-before", "1000").count, 0);
    const current = run("add", "本轮包", "--status", "in_review").task;
    assert.equal(current.status, "in_review");
    const args = ["draft", "split", "--source", "1", "--target", "5", "--ids", "3"];
    assert.equal(run(...args).missing[0].dependency_id, 2);
    assert.deepEqual(run(...args, "--release-missing").ops[0].depends_on_ids, []);
    const draft = run(...args, "--titles", '{"3":"核对本轮"}', "--dependency-map", JSON.stringify({ 2: current.id }));
    assert.equal(draft.ops[0].title, "核对本轮");
    assert.deepEqual(draft.ops[0].depends_on_ids, [current.id]);
    assert.equal(run("list").count, 2);
    const confirm = () => run("batch", "--ops", JSON.stringify(draft.ops),
      "--preconditions", JSON.stringify(draft.preview.preconditions), "--idempotency-key", "cli.test");
    assert.deepEqual(confirm().created_ids, [7]);
    assert.deepEqual(confirm().created_ids, [7]);
    assert.equal(run("list").count, 3);
    assert.equal(run("session", "unknown").status, "unknown");
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("the integration guide lists the MCP tools and both distributed skills describe the workspace", async () => {
  const client = new EisenhowerBridgeClient({ dbPath: ":memory:", preferStandalone: true });
  try {
    const reply = await handleRpcMessage(client, { jsonrpc: "2.0", id: 1, method: "tools/list" });
    const guide = fs.readFileSync(path.join(REPO_ROOT, "docs/agent-integration.md"), "utf8");
    const documented = [...guide.matchAll(/^\| `(eisenhower_\w+)` \|/gm)].map(m => m[1]);
    assert.deepEqual(documented.sort(), reply.result.tools.map(t => t.name).sort());
    const skill = fs.readFileSync(path.join(__dirname, "skill/SKILL.md"), "utf8");
    assert.equal(skill, fs.readFileSync(path.join(REPO_ROOT, ".claude/skills/eisenhower-matrix/SKILL.md"), "utf8"));
    for (const name of ["list_groups", "list_task_notes", "find_similar_completed", "draft_history", "get_popup_session"]) {
      assert.ok(skill.includes("eisenhower_" + name));
    }
  } finally { await client.close(); }
});

const briefing = JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures/briefing.json"), "utf8"));

test("brief differentiates actionable work from attention, bounds details and preserves old context", async () => {
  const client = new EisenhowerBridgeClient({ dbPath: ":memory:", preferStandalone:true });
  const call = (name,args) => executeTool(client, "eisenhower_" + name,args);
  try {
    await call("batch_mutate",{ops:briefing.ops});
    for (const name of ["get_context","get_triage"]) {
      const view=await call(name,{view:"brief"});
      for (const key of ["attention_count","ready_count","blocked_count","waiting_count","in_review_count"]) {
        assert.equal(view[key],briefing[key],key);
      }
      assert.deepEqual(view.sections.ready.ids,briefing.ready);
      assert.deepEqual(view.tasks.find(t=>t.id===1).unlocks,briefing.unlocks);
      assert.equal(view.tasks.find(t=>t.id===3).blocked_count,1);
      assert.equal(view.tasks.find(t=>t.id===3).reason,"waiting");
      assert.equal(view.tasks.length,4);
      assert.equal((await call(name,{view:"brief",group_id:"empty"})).pending_count,0);
      assert.equal((await call(name,{group_id:"empty"})).pending_count,0);
      const route = "/v1/" + name.slice(4);
      assert.equal((await client.call(route + "?group_id=empty")).pending_count, 0);
      await assert.rejects(client.call(route + "?group_id=%20"), /任务组/);
      await assert.rejects(call(name,{group_id:""}),/任务组/);
    }
    const more=Array.from({length:40},(_,i)=>({action:"create",title:"很长的标题".repeat(100),
      description:"正文应当省略",quadrant:1+i%4,priority:99,due_at:1680000000000}));
    await call("batch_mutate",{ops:more});
    const reply=await handleRpcMessage(client,{jsonrpc:"2.0",id:1,method:"tools/call",
      params:{name:"eisenhower_get_context",arguments:{view:"brief"}}});
    const text=reply.result.content[0].text;
    assert.ok(Buffer.byteLength(text)<=16384);
    assert.ok(!text.includes("正文应当省略"));
    const {tasks,sections}=JSON.parse(text);
    assert.equal(sections.overdue.count,44);
    assert.equal(sections.overdue.ids.length,5);
    assert.equal(sections.overdue.truncated,true);
    assert.equal(sections.ready.ids.length,3);
    assert.ok(tasks.some(t=>t.truncated));
    assert.equal((await call("get_context",{max_per_quadrant:1})).overdue.length,44);
  } finally { await client.close(); }
});

test("consistent reads survive restart and previews, reject stale task, group or note pages across connections",async()=>{
  const {dir,dbPath}=tempDbPath();
  const a=new EisenhowerBridgeClient({dbPath,preferStandalone:true});
  const b=new EisenhowerBridgeClient({dbPath,preferStandalone:true});
  const list=(args={})=>executeTool(a,"eisenhower_list_tasks",{compact:true,consistent:true,limit:2,...args});
  const mutate=ops=>executeTool(b,"eisenhower_batch_mutate",{ops});
  try {
    await mutate(briefing.ops);
    const first=await list();
    assert.deepEqual(first.tasks.map(t=>t.id),briefing.first);
    const cursor=first.next_cursor;
    assert.ok(cursor && first.change_cursor && !("next_offset" in first));
    const id=first.tasks[0].task_uid;
    assert.equal((await list({uids:[id]})).tasks[0].id,2);
    await a.close();
    const second=await list({cursor});
    assert.deepEqual(second.tasks.map(t=>t.id),briefing.second);
    assert.equal(second.next_cursor,null);
    assert.equal(first.change_cursor,second.change_cursor);
    for(const args of [{limit:1},{sort:"due_asc"},{tag:"foo"},{group_id:"new"}]) {
      await assert.rejects(list({...args,cursor}),/STALE_CURSOR/);
    }
    await assert.rejects(list({offset:0}),/offset/);
    const preview=await executeTool(b,"eisenhower_preview_changes",{ops:[{action:"update",id:2,priority:71}]});
    assert.deepEqual(preview.changes[0].before.plan,first.tasks[0].plan);
    assert.equal(preview.changes[0].after.priority,71);
    assert.deepEqual(await list({cursor}),second);
    await mutate([{action:"complete",id:2}]);
    await assert.rejects(list({cursor}),/STALE_CURSOR/);
    const stale=(await list()).next_cursor;
    await mutate([{action:"update",id:1,priority:100}]);
    await assert.rejects(list({cursor:stale}),/STALE_CURSOR/);
    for (let i=0;i<2;i++) {
      await mutate([{action:"create_group",title:"项目 "+i},{action:"add_note",id:1,note:{body:"资料 "+i,reusable:true}}]);
    }
    for (const name of ["eisenhower_list_groups","eisenhower_list_task_notes"]) {
      const args={consistent:true,limit:1,...(name.endsWith("notes")?{id:1}:{})};
      const p=await executeTool(a,name,args);
      assert.ok(p.next_cursor);
      assert.equal((await executeTool(a,name,{...args,cursor:p.next_cursor})).next_cursor,null);
      await mutate(name.endsWith("notes") ? [{action:"add_note",id:1,note:{body:"更多资料",reusable:true}}]
        : [{action:"create_group",title:"另一个项目"}]);
      await assert.rejects(executeTool(a,name,{...args,cursor:p.next_cursor}),/STALE_CURSOR/);
    }
    const prev=await list();
    b.standalone.db.conn.exec("UPDATE agent_store SET epoch=lower(hex(randomblob(16)))");
    await assert.rejects(list({cursor:prev.next_cursor}),/STALE_CURSOR/);
  } finally {
    await a.close();await b.close();fs.rmSync(dir,{recursive:true,force:true});
  }
});

test("review receipts survive eviction and restart, exclude content, distinguish partial, cancel, skip, feedback and expiry",async()=>{
  const {dir,dbPath}=tempDbPath();
  const client=new EisenhowerBridgeClient({dbPath,preferStandalone:true});
  const post=(path,body)=>client.call("/v1/popup"+path,{method:"POST",body});
  const open=async(proposals=[])=> (await post("",{proposals,no_browser:true})).session_id;
  const get=session_id=>executeTool(client,"eisenhower_get_popup_session",{session_id});
  const submit=(session_id,opts={})=>post("/submit",{session_id,action:"submitted",...opts});
  try {
    const accepted_proposals=[{action:"create",title:"只在任务表",description:"隐私描述"}];
    const first=await open(accepted_proposals);
    const {preconditions}=await post("/preview",{accepted_proposals});
    const submitFirst=()=>submit(first,{accepted_proposals,preconditions,idempotency_key:"r1",note:"私密附言",rejected_count:1});
    assert.equal((await submitFirst()).outcome,"applied");
    const partial=await open();
    assert.equal((await submit(partial,{accepted_proposals:[...accepted_proposals,{action:"delete",task_id:12345}]})).outcome,"partial");
    const cancel=await open(),skip=await open(),feedback=await open();
    await submit(cancel,{action:"cancelled",accepted_proposals});
    await submit(skip,{rejected_count:2});
    await submit(feedback,{selected_task_ids:[1]});
    for(let i=0;i<65;i++)await submit(await open(),{rejected_count:1});
    assert.ok(!client.standalone.submissions.has(first));
    assert.equal((await get(first)).recovered,true);
    const outstanding=await open();
    await client.close();
    assert.equal((await get(outstanding)).status,"unknown");
    const recovered=await get(first);
    assert.equal(recovered.status,"submitted");
    assert.equal(recovered.result.applied_count,1);
    assert.equal(recovered.result.rejected_count,1);
    assert.deepEqual(recovered.result.applied_task_ids,[1]);
    assert.doesNotMatch(JSON.stringify(recovered),/只在任务表|隐私描述|私密附言/);
    assert.equal((await get(cancel)).status,"cancelled");
    assert.equal((await get(skip)).result.outcome,"skipped");
    assert.equal((await get(feedback)).result.outcome,"feedback");
    assert.deepEqual((await get(partial)).result.failed_indices,[1]);
    await submitFirst();
    await assert.rejects(submit(first,{accepted_proposals:[{title:"不同内容"}]}),/REVIEW_CONFLICT/);
    const db=client.standalone.db;
    assert.equal(db.getTasks().length,2);
    db.conn.prepare("UPDATE agent_reviews SET saved_at=1 WHERE session_id=?").run(first);
    assert.equal((await get(first)).status,"expired");
    await assert.rejects(submitFirst(),/REVIEW_EXPIRED/);
    db.conn.exec("UPDATE agent_store SET epoch=lower(hex(randomblob(16))); DELETE FROM agent_reviews;");
    assert.equal((await get(first)).status,"unknown");
    await assert.rejects(submitFirst(),/REVIEW_UNKNOWN/);
  }finally{await client.close();fs.rmSync(dir,{recursive:true,force:true});}
});

test("closing a pending asynchronous review records cancellation without overwriting a submitted outcome", async () => {
  const { dir, dbPath } = tempDbPath();
  const client = new EisenhowerBridgeClient({dbPath, preferStandalone: true});
  const post = (route, body = {}) => client.call("/v1/popup" + route, { method: "POST", body });
  const proposals = [{action: "create", title: "待审核"}];
  const open = () => post("", {proposals, wait: false, no_browser: true});
  const status = id => client.call("/v1/popup/session/" + id);
  try {
    const first = (await open()).session_id;
    assert.equal((await status(first)).status, "pending");
    await post("/close");
    await post("/close");
    assert.equal((await status(first)).status, "cancelled");
    await assert.rejects(post("/submit", {session_id: first, accepted_proposals: proposals}), /REVIEW_CONFLICT/);
    assert.equal(client.standalone.db.getTasks().length, 0);
    const second = (await open()).session_id;
    await post("/submit", {session_id: second, accepted_proposals: proposals});
    await post("/close");
    const failed = (await open()).session_id;
    await post("/submit", {session_id: failed, accepted_proposals: [{action:"delete", task_id:1234}]});
    await post("/close");
    await client.close();
    assert.equal((await status(first)).status, "cancelled");
    assert.equal((await status(second)).result.outcome, "applied");
    assert.equal((await status(failed)).result.outcome, "failed");
  } finally { await client.close(); fs.rmSync(dir, {recursive: true, force: true}); }
});

test("receipt write failure rolls back tasks, idempotency and revision in the same transaction",async()=>{
  const client=new EisenhowerBridgeClient({dbPath:":memory:",preferStandalone:true});
  try {
    const accepted_proposals=[{action:"create",title:"回滚"}];
    const post=(path,body)=>client.call("/v1/popup"+path,{method:"POST",body});
    const {session_id}=await post("",{no_browser:true,proposals:accepted_proposals});
    const {preconditions}=await post("/preview",{accepted_proposals});
    const commit=()=>post("/submit",{session_id,accepted_proposals,preconditions,idempotency_key:"roll-back"});
    const db=client.standalone.db;
    db.conn.exec("CREATE TRIGGER failed_receipt BEFORE INSERT ON agent_reviews BEGIN SELECT RAISE(ABORT,'receipt failed'); END;");
    await assert.rejects(commit(),/receipt failed/);
    assert.equal(db.getTasks().length,0);
    assert.equal(db.conn.prepare("SELECT count(*) AS n FROM batch_receipts").get().n,0);
    assert.equal(db.conn.prepare("SELECT rev FROM agent_revision").get().rev,0);
    db.conn.exec("DROP TRIGGER failed_receipt");
    await commit();
    assert.equal(db.getTasks().length,1);
  } finally {await client.close();}
});

test("39, 40, 41 and 121 preview impacts are complete, bound to a snapshot and applied once", async () => {
  const { dir, dbPath } = tempDbPath();
  const client = new EisenhowerBridgeClient({ dbPath, preferStandalone: true });
  const tool = (name, args) => executeTool(client, "eisenhower_" + name, args);
  const ops = [{ action: "complete", id: 1 }];
  const project = cursor => tool("preview_changes", { ops, cursor });
  const commit = preconditions => tool("batch_mutate", { ops, preconditions, idempotency_key: "pages" });
  try {
    await tool("batch_mutate", { ops: [{ action: "create", title: "核对" }] });
    let count = 1;
    for (const total of [39, 40, 41, 121]) {
      await tool("batch_mutate", { ops: Array.from({ length: total - count }, () =>
        ({ action: "create", title: "下游" + ++count, depends_on_ids: [1] })) });
      let page = await project();
      assert.equal(page.affected_count, total);
      assert.equal(page.direct_count, 1);
      assert.equal(page.unlocked_count, total - 1);
      assert.equal(page.changes.length, Math.min(total, 40));
      const cursor = page.next_cursor;
      const ids = [];
      for (;;) {
        assert.equal(page.offset, ids.length);
        ids.push(...page.changes.map(c => c.id));
        if (!page.next_cursor) break;
        await assert.rejects(commit(page.preconditions), /INCOMPLETE_PREVIEW/);
        await client.close();
        page = await project(page.next_cursor);
      }
      assert.deepEqual(ids, Array.from({ length: total }, (_, i) => i + 1));
      assert.equal((await tool("list_tasks", { ids: [1] })).count, 1);
      if (total > 40) {
        await assert.rejects(project(cursor + "x"), /STALE_PREVIEW/);
        await assert.rejects(tool("preview_changes", { ops: [{ action: "complete", id: 2 }], cursor }), /STALE_PREVIEW/);
        const peer = new AgentTaskDb(dbPath);
        try { peer.executeBatchOps([{ action: "update", id: total, priority: 98 }]); } finally { peer.close(); }
        await assert.rejects(project(cursor), /STALE_PREVIEW/);
        await assert.rejects(commit(page.preconditions), /STALE_PREVIEW/);
      }
    }
    let page = await project();
    while (page.next_cursor) page = await project(page.next_cursor);
    const done = await commit(page.preconditions);
    assert.deepEqual(done.updated_ids, [1]);
    assert.deepEqual(await commit(page.preconditions), done);
    assert.equal((await tool("list_tasks", { actionable: true })).count, 120);
  } finally { await client.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test("popup paged creation rejects expired, incomplete or edited selections and replays the final review", async () => {
  const client = new EisenhowerBridgeClient({ dbPath: ":memory:", preferStandalone: true });
  const post = (path, body) => client.call("/v1/popup" + path, { method: "POST", body });
  try {
    const accepted_proposals = [{ action: "create_group", title: "新计划" }, ...Array.from({ length: 41 },
      (_, i) => ({ action: "create", title: "任务" + i, group_id: "@new" }))];
    const { session_id } = await post("", { proposals: accepted_proposals, no_browser: true });
    const first = await post("/preview", { accepted_proposals });
    const cursor = first.next_cursor;
    const submit = preconditions => post("/submit", { session_id, accepted_proposals, preconditions,
      idempotency_key: "review.pages" });
    assert.match((await submit(first.preconditions)).errors[0], /INCOMPLETE_PREVIEW/);
    await assert.rejects(post("/preview", { accepted_proposals: accepted_proposals.slice(1), cursor }), /STALE_PREVIEW/);
    const last = await post("/preview", { accepted_proposals, cursor });
    assert.equal(last.changes[0].after.group_id, "@new");
    assert.equal(last.changes[0].id, 41);
    assert.equal(last.next_cursor, null);
    const now = Date.now;
    try {
      Date.now = () => now() + 901000;
      await assert.rejects(post("/preview", { accepted_proposals, cursor }), /STALE_PREVIEW/);
      assert.match((await submit(last.preconditions)).errors[0], /STALE_PREVIEW/);
    } finally { Date.now = now; }
    assert.equal((await client.call("/v1/groups")).count, 0);
    const result = await submit(last.preconditions);
    assert.equal(result.applied_count, 42);
    assert.deepEqual(await submit(last.preconditions), result);
    assert.equal((await client.call("/v1/groups")).count, 1);
  } finally { await client.close(); }
});

test("scoped history preserves original rankings, evidence, filtered step counts and drafts without full reads", async () => {
  const client = new EisenhowerBridgeClient({ dbPath: ":memory:", preferStandalone: true });
  const tool = (name, args) => executeTool(client, "eisenhower_" + name, args);
  const cases = JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures/history.json"), "utf8"));
  try {
    const endpoint = await client.ensureConnected();
    const group_id = (await tool("batch_mutate", { ops: workspaceFixture.setup })).created_group_ids[0];
    await tool("batch_mutate", { ops: workspaceFixture.finish });
    const legacy = { call: client.call.bind(client) };
    for (const [q, expected] of cases) {
      const result = await tool("find_similar_completed", { q });
      assert.deepEqual(result.matches.map(t => [t.id, t.display_id, t.steps, t.reasons]), expected);
    }
    assert.equal(endpoint.historyReads, true);
    const db = client.standalone.db;
    const last = db.getTask(1).completed_at;
    for (let i = 0; i < 3; i++) {
      db.executeBatchOps(Array.from({ length: 70 }, (_, j) => ({
        action: "create", title: "无关项" + (70*i+j), description: "不要返回".repeat(50),
      })));
    }
    await tool("batch_mutate", { ops: [
      { action: "create", title: "核对工作项 #蓝图", description: "归档说明", group_id, ref: "x" },
      { action: "create", title: "复核工作项", parent_id: "@x", group_id },
      { action: "create", title: "工作项𠮷野家", parent_id: 5 },
    ] });
    await tool("batch_mutate", { ops: [216,217,218].map(id => ({ action: "complete", id })) });
    const queries = cases.map(([q]) => ({ q })).concat([
      { q: "工作项", group_id }, { q: "工作项", task_id: 5 }, { task_id: 5 }, { q: "#216.1" },
      { q: "𠮷野" }, { q: "归档V2" }, { q: "#蓝图" }, { q: "1.1" }, { q: "核对", task_id: 216 },
      { q: "发布", completed_before: last }, { q: "#1", completed_after: last },
      { q: "#1", group_id: "absent" }, { q: "发布", completed_after: last + 1 },
    ]);
    for (const query of queries) {
      const expected = await executeTool(legacy, "eisenhower_find_similar_completed", query);
      const reads = [];
      const call = client.call.bind(client);
      client.call = async (...params) => {
        const data = await call(...params);
        reads.push([params[0], Buffer.byteLength(JSON.stringify(data))]);
        return data;
      };
      const actual = await tool("find_similar_completed", query);
      client.call = call;
      assert.deepEqual(actual, expected);
      assert.equal(reads.length, 1);
      assert.equal(reads[0][0], "/v1/history/find");
      assert.ok(reads[0][1] < 65536);
    }
    for (const input of [
      { mode: "split", source_id: 1, target_task_id: 5 },
      { mode: "reuse", source_id: 1, target_group_id: group_id },
      { mode: "reuse", source_group_id: group_id },
      { mode: "split", source_id: 1, target_task_id: 5, source_ids: [3], dependency_map: { 2: 7 } },
    ]) {
      const rows = await client.call("/v1/history/scope", { method: "POST", body: input });
      assert.ok(rows.tasks.length < 10);
      assert.ok(!JSON.stringify(rows).includes("不要返回"));
      assert.deepEqual(await tool("draft_history", input), await executeTool(legacy, "eisenhower_draft_history", input));
    }
  } finally { await client.close(); }
});

test("digest limits detail reads while preserving triage priorities, ties, recurrence and history order", () => {
  const db = new AgentTaskDb(":memory:");
  try {
    db.executeBatchOps(Array.from({length: 60}, (_,i) => ({
      action:"create", title: "事项 " + i + " #日报", priority: i % 3 === 0 ? 70 : 50,
      quadrant: i%4+1, due_at: i<35 ? null : 10000 + i%3, ...(i===42 ? { recurrence:"daily" } : {}),
    })));
    db.executeBatchOps(Array.from({length:18},(_,i) => ({action:"complete",id:i+1})));
    db.executeBatchOps([{action:"delete",id:18},{action:"set_status",id:37,status:"canceled"}]);
    for (const reduce of [false, true]) {
      if (reduce) db.conn.exec("UPDATE tasks SET due_at=NULL WHERE id>38");
      const triage = db.buildTriage();
      const order = [...new Set([...triage.overdue,...triage.due_today,...triage.q1_focus].map(t=>t.id))].slice(0,5);
      const completed = db.filterTasks({done:true, sort:"completed_desc",limit:15});
      const digest = db.getDigest({period:"weekly"});
      assert.equal(digest.summary.overdue,triage.overdue.length);
      assert.equal(digest.summary.due_today,triage.due_today.length);
      assert.equal(digest.risk_watch.promote_candidates_count,triage.promote_candidates.length);
      assert.deepEqual(digest.focus_top.map(t=>t.id),order);
      assert.deepEqual(digest.completed_highlights.map(t=>t.id),completed.map(t=>t.id));
      assert.ok(digest.focus_top.every(t=>t.tags.includes("日报")));
    }
  } finally { db.close(); }
});

const changeFixture = JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures/changes.json"), "utf8"));

test("group deltas spanning restarts match full snapshots for links, paths, notes, moves, restores and archives", async () => {
  const { dir, dbPath } = tempDbPath();
  const a = new EisenhowerBridgeClient({ dbPath, preferStandalone: true });
  const b = new EisenhowerBridgeClient({ dbPath, preferStandalone: true });
  const run = ops => executeTool(b, "eisenhower_batch_mutate", { ops });
  const delta = args => executeTool(a, "eisenhower_get_changes", args);
  try {
    const group_id = (await run(changeFixture.setup)).created_group_ids[0];
    const snapshot = () => executeTool(a, "eisenhower_list_tasks", { group_id, compact: true, consistent: true, include_done: true });
    const first = await snapshot();
    let since = first.change_cursor;
    const cache = new Map(first.tasks.map(task => [task.task_uid, task]));
    const removed = first.tasks.find(t => t.id === 4).task_uid;
    const collect = async () => {
      let cursor;
      const all = [];
      do {
        const page = await delta({ group_id, since, limit: 2, cursor });
        assert.equal(page.reset_required, false);
        assert.ok(!JSON.stringify(page).includes("内部细节"));
        assert.ok(!JSON.stringify(page).includes("外部"));
        all.push(...page.changes);
        cursor = page.next_cursor;
        if (cursor) {
          assert.equal(page.change_cursor, null);
          await a.close();
        } else since = page.change_cursor;
      } while (cursor);
      assert.equal(new Set(all.map(r => r.uid)).size, all.length);
      for (const r of all) {
        if (r.kind === "group") continue;
        if (r.action === "remove") cache.delete(r.uid);
        else {
          const { updated_at, ...task } = r.task;
          assert.equal(typeof updated_at, "number");
          cache.set(r.uid, task);
        }
      }
      const fresh = await snapshot();
      assert.equal(fresh.change_cursor, since);
      assert.deepEqual(cache, new Map(fresh.tasks.map(t => [t.task_uid,t])));
      return all;
    };
    assert.deepEqual(await collect(), []);
    await executeTool(b, "eisenhower_preview_changes", { ops: changeFixture.move });
    assert.deepEqual(await collect(), []);
    for (const name of ["move","complete","note","remove","restore","unlink","leave","finish"]) {
      await run(changeFixture[name]);
      const changes = await collect();
      if (name === "move") assert.equal(changes.find(c => c.task?.id === 3).task.display_id, changeFixture.after_move);
      if (name === "complete") assert.deepEqual(changes.find(c => c.task?.id === 4).task.plan.blocked_by_ids, []);
      if (name === "note") assert.equal(changes.find(c => c.task?.id === 4).notes_changed, true);
      if (name === "unlink") assert.ok(changes.some(c => c.task?.id === 2));
      if (name === "leave") assert.deepEqual(changes, [{ kind: "task", uid: removed, action: "remove" }]);
    }
    await run([{ action:"archive_group",group_id }]);
    const archived = await collect();
    assert.equal(archived[0].kind, "group");
    assert.ok(archived[0].group.archived_at);
    assert.ok([...cache.values()].every(t => t.archived));
    b.standalone.db.conn.exec("UPDATE tasks SET title='旧时间合入',updated_at=1 WHERE id=6");
    const one = await collect();
    assert.equal(one.length, 1);
    assert.equal(one[0].task.updated_at, 1);
    assert.equal(one[0].task.title, "旧时间合入");
    b.standalone.db.conn.exec("UPDATE task_comments SET reusable=1");
    const outside = await delta({ since,group_id });
    assert.equal(outside.count, 0);
    assert.notEqual(outside.change_cursor, since);
    const global = await delta({ since });
    assert.ok(global.changes.some(c => c.notes_changed));
    assert.ok(!JSON.stringify(global).includes("内部细节"));
    assert.equal((await collect()).length, 0);
    const before = since;
    await run([{ action:"archive_group",group_id,archived:false }]);
    const page = await delta({ since,group_id,limit:1 });
    assert.ok(page.next_cursor);
    assert.equal((await delta({since,limit:1,cursor:page.next_cursor})).reset_required,true);
    await run([{ action:"update",id:6,priority:5 }]);
    assert.equal((await delta({since,group_id,limit:1,cursor:page.next_cursor})).reset_required,true);
    await collect();
    const conn=b.standalone.db.conn;
    conn.exec("DELETE FROM agent_changes WHERE seq=(SELECT max(seq)-1 FROM agent_changes)");
    assert.equal((await delta({since:before})).reset_required,true);
    conn.exec("UPDATE agent_store SET epoch=lower(hex(randomblob(16)))");
    assert.equal((await delta({since})).reset_required,true);
  } finally { await a.close(); await b.close(); fs.rmSync(dir,{recursive:true,force:true}); }
});

test("change feed handles log retention, empty reads, reset events and cross-database cursors",async()=>{
  const a=new EisenhowerBridgeClient({dbPath:":memory:",preferStandalone:true});
  const b=new EisenhowerBridgeClient({dbPath:":memory:",preferStandalone:true});
  try {
    const { change_cursor: since }=await executeTool(a,"eisenhower_get_context",{view:"brief"});
    const delta=client=>executeTool(client,"eisenhower_get_changes",{since});
    assert.equal((await delta(b)).reset_required,true);
    assert.equal((await delta(a)).refresh_time_filters,true);
    assert.equal((await delta(a)).change_cursor,since);
    const db=a.standalone.db;
    db.conn.exec("INSERT INTO agent_changes(kind,uid) VALUES('reset','')");
    assert.equal((await delta(a)).reset_required,true);
    const fresh=(await executeTool(a,"eisenhower_get_context",{view:"brief"})).change_cursor;
    db.conn.exec("WITH RECURSIVE src(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM src WHERE i<52000) INSERT INTO agent_changes(kind,uid) SELECT 'task','test' FROM src");
    const lost=await executeTool(a,"eisenhower_get_changes",{since:fresh});
    assert.equal(lost.code,"RESET_REQUIRED");
    assert.equal(lost.change_cursor,null);
    await assert.rejects(executeTool(a,"eisenhower_get_changes",{}),/since/);
  }finally{await a.close();await b.close();}
});

test("migrated reverse links and scoped task plans agree with full graphs through moves and tombstones", async () => {
  const {dir,dbPath}=tempDbPath();
  let db=new AgentTaskDb(dbPath);
  try {
    db.executeBatchOps(changeFixture.setup);
    db.conn.exec("DROP TRIGGER agent_links_insert; DROP TRIGGER agent_links_update; DROP TRIGGER agent_links_delete; DROP TABLE agent_links; DROP TABLE agent_migrations");
    db.close();
    db=new AgentTaskDb(dbPath);
    for(const ops of [[],changeFixture.move,changeFixture.complete,changeFixture.remove,changeFixture.restore,changeFixture.unlink]){
      if(ops.length) db.executeBatchOps(ops);
      const expected=db.getTasks();
      for(const task of expected) assert.deepEqual(db.getTasksByIds([task.id]),[task]);
      const graph=db.stmt("SELECT count(*) AS count FROM agent_links").get().count;
      db.executeBatchOps([{action:"create",title:"预演",depends_on_ids:[1]}],true);
      assert.equal(db.stmt("SELECT count(*) AS count FROM agent_links").get().count,graph);
    }
  }finally{db.close();fs.rmSync(dir,{recursive:true,force:true});}
});

test("handoffs are local, checked, read-only on resume and separate approval from current task state", async () => {
  const { dir, dbPath } = tempDbPath();
  const a = new EisenhowerBridgeClient({ dbPath, preferStandalone:true });
  const b = new EisenhowerBridgeClient({ dbPath, preferStandalone:true });
  const tool = (client,name,args) => executeTool(client,"eisenhower_"+name,args);
  const run = ops => tool(b,"batch_mutate",{ ops });
  const load = group_id => tool(a,"resume_handoff",{group_id});
  const save = data => tool(a,"save_handoff",data);
  try {
    const group_id = (await run(changeFixture.setup)).created_group_ids[0];
    const { session_id } = await tool(b,"propose_changes",{proposals:[{action:"complete",task_id:2}],no_browser:true,wait:false});
    const first = await load(group_id);
    assert.equal(first.found,false);
    assert.deepEqual(await load(),{found:false});
    const {tasks}=await tool(a,"list_tasks",{group_id,compact:true,consistent:true});
    const task_uids=[2,4].map(id=>tasks.find(t=>t.id===id).task_uid);
    const input={group_id,change_cursor:first.change_cursor,goal:"完成本轮",progress:"已送审",pending:"核对部署窗口",
      next:"等待确认",result:"测试报告", task_uids, session_ids:[session_id], extra:"不会被保存"};
    await assert.rejects(save({...input,task_uids:["unknown"]}),/组内任务/);
    await assert.rejects(save({...input,task_uids:[...task_uids,...task_uids]}),/无效或重复/);
    await assert.rejects(save({...input,progress:"字".repeat(1001)}),/1000/);
    await assert.rejects(save({group_id,change_cursor:first.change_cursor}),/填写交接/);
    const created=await save(input);
    assert.ok(created.version);
    assert.equal(created.change_cursor,first.change_cursor);
    await assert.rejects(tool(b,"save_handoff",input),/HANDOFF_CONFLICT/);
    assert.equal((await load()).reviews[0].status,"unknown");
    const accepted_proposals=[{action:"complete",task_id:2}];
    const {preconditions}=await b.call("/v1/popup/preview",{method:"POST",body:{accepted_proposals}});
    await b.call("/v1/popup/submit",{method:"POST",body:{session_id,accepted_proposals,rejected_count:1,
      note:"私密留言",preconditions,idempotency_key:"handoff-1"}});
    await run(changeFixture.leave);
    await run([{action:"update",id:4,title:"外部新标题"}]);
    await a.close();
    await b.close();
    const latest=await load();
    assert.equal(latest.found,true);
    assert.equal(latest.handoff.progress,"已送审");
    assert.equal(latest.handoff.change_cursor,first.change_cursor);
    assert.equal(latest.handoff.version,created.version);
    assert.equal(latest.tasks[0].status,"done");
    assert.equal(latest.tasks[1].unavailable,true);
    assert.equal(latest.reviews[0].outcome,"applied");
    assert.equal(latest.reviews[0].rejected_count,1);
    assert.equal(latest.reviews[0].applied_count,1);
    assert.ok(latest.delta.changes.some(r=>r.uid===task_uids[1]&&r.action==="remove"));
    assert.ok(!/私密留言|外部新标题|不会被保存/.test(JSON.stringify(latest)));
    const db=a.standalone.db;
    const writes=()=>db.stmt("SELECT total_changes() AS n").get().n;
    const before=writes();
    assert.equal((await load(group_id)).change_cursor,latest.change_cursor);
    assert.equal(writes(),before);
    const data = {...input,task_uids:[task_uids[0]],expected_version:created.version};
    await assert.rejects(save(data),/STALE_HANDOFF/);
    data.change_cursor=latest.change_cursor;
    const updated=await save(data);
    assert.notEqual(updated.version,created.version);
    await assert.rejects(save({...data,clear:true}),/HANDOFF_CONFLICT/);
    db.conn.exec("UPDATE agent_reviews SET saved_at=0");
    assert.equal((await load()).reviews[0].status,"expired");
    assert.equal((await load()).delta.count,0);
    const {cleared}=await save({...data,clear:true,expected_version:updated.version});
    assert.ok(cleared);
    assert.equal((await load()).found,false);
    assert.ok(db.getTask(2).done);
    await save({...data,expected_version:undefined});
    db.conn.exec("UPDATE agent_store SET epoch=lower(hex(randomblob(16)))");
    assert.deepEqual(await load(),{found:false});
  } finally { await a.close();await b.close();fs.rmSync(dir,{recursive:true,force:true}); }
});

test("handoff refreshes time without writes, and resumes large change sets through the same next cursor",async()=>{
  const c=new EisenhowerBridgeClient({dbPath:":memory:",preferStandalone:true});
  const call=(name,args={})=>executeTool(c,"eisenhower_"+name,args);
  const now=Date.now;
  try {
    const t=now();
    Date.now=()=>t;
    const {created_group_ids:[group_id]}=await call("batch_mutate",{ops:[{action:"create_group",title:"交接"},
      {action:"create",title:"即将到期",due_at:t+60000,group_id:"@new"}]});
    const {change_cursor}=await call("resume_handoff",{group_id});
    await call("save_handoff",{group_id,change_cursor,next:"检查到期"});
    Date.now=()=>t+86400000;
    const later=await call("resume_handoff");
    assert.equal(later.brief.sections.overdue.count,1);
    assert.equal(later.delta.count,0);
    assert.equal(later.change_cursor,change_cursor);
    await call("batch_mutate",{ops:Array.from({length:25},(_,i)=>({action:"create",title:"新增"+i,group_id}))});
    const {delta}=await call("resume_handoff");
    assert.equal(delta.count,20);
    assert.equal(delta.change_cursor,null);
    const tail=await call("get_changes",{group_id,since:change_cursor,limit:20,cursor:delta.next_cursor});
    assert.equal(tail.count,5);
    assert.equal(new Set([...delta.changes,...tail.changes].map(r=>r.uid)).size,25);
    assert.ok(tail.change_cursor);
  }finally{Date.now=now;await c.close();}
});

test("blocker evidence distinguishes child, wait, review, cancelled prerequisite and ordinary association", async () => {
  const c=new EisenhowerBridgeClient({dbPath:":memory:",preferStandalone:true});
  const tool=(name,args)=>executeTool(c,"eisenhower_"+name,args);
  try {
    await tool("batch_mutate",{ops:[
      {action:"create",title:"普通关联",ref:"r"},
      {action:"create",title:"已取消",ref:"no",status:"canceled"},
      {action:"create",title:"等反馈",ref:"w",status:"waiting"},
      {action:"create",title:"待验收",ref:"accept",status:"in_review",depends_on_ids:["@w","@no"]},
      {action:"create",title:"主任务",ref:"root",depends_on_ids:["@accept"],related_ids:["@r"]},
      {action:"create",title:"子任务",parent_id:"@root",depends_on_ids:["@w"]},
    ]});
    const evidence=await tool("explain_blockers",{id:5});
    assert.equal(evidence.truncated,false);
    assert.equal(evidence.needs_decision,true);
    assert.deepEqual(evidence.related_ids,[1]);
    assert.deepEqual(evidence.nodes.map(n=>n.id),[5,4,6,2,3]);
    assert.equal(evidence.edges.length,5);
    assert.ok(evidence.edges.some(e=>e.from===5&&e.to===6&&e.kind==="child"));
    assert.ok(evidence.edges.some(e=>e.from===4&&e.to===2&&e.kind==="canceled_dependency"));
    assert.ok(evidence.nodes.find(n=>n.id===3).reasons.includes("waiting"));
    assert.ok(evidence.nodes.find(n=>n.id===4).reasons.includes("in_review"));
    const firstLevel = await tool("explain_blockers",{id:5,max_depth:1});
    assert.equal(firstLevel.truncated,true);
    assert.equal(firstLevel.needs_decision,true);
    assert.deepEqual((await tool("explain_blockers",{id:1})).edges,[]);
    await assert.rejects(tool("explain_blockers",{id:999}),/未找到/);
    await assert.rejects(tool("explain_blockers",{id:1,max_depth:25}),/最大层数/);
  } finally {await c.close();}
});

test("duplicates use only active same-group titles across pages and never merge",async()=>{
  const c=new EisenhowerBridgeClient({dbPath:":memory:",preferStandalone:true});
  const tool=(name,args)=>executeTool(c,"eisenhower_"+name,args);
  try {
    const {created_group_ids:[group_id]}=await tool("batch_mutate",{ops:[
      {action:"create_group",title:"发布"},
      {action:"create",title:"核对安装包",priority:1,group_id:"@new"},
      {action:"create",title:"核对安装包",group_id:"@new",status:"canceled"},
      {action:"create",title:"核对安装包"},
      {action:"create",title:"核对安装包及说明",group_id:"@new"},
      {action:"create",title:"核对安装包",group_id:"@new"},
    ]});
    await tool("batch_mutate",{ops:Array.from({length:100},(_,i)=>({action:"create",title:"无关"+i,group_id,priority:99}))});
    await tool("batch_mutate",{ops:[{action:"complete",id:5}]});
    for (let i=0; i<4; i++) await tool("batch_mutate",{ops:Array.from({length:100},(_,j)=>({action:"create",title:"其他"+j,group_id}))});
    await tool("batch_mutate",{ops:[{action:"create",title:"核对安装包支持",group_id}]});
    const page=await c.call("/v1/duplicates/titles?group_id="+group_id);
    assert.equal(page.titles.length,500);
    assert.equal(page.titles[0].length,3);
    assert.ok(page.next_id);
    const first=await tool("get_context",{view:"brief"});
    const input={title:"核对安装包",priority:90,group_id};
    const result=await tool("find_duplicates",input);
    assert.deepEqual(result.matches.map(t=>t.id),[1,4,506]);
    assert.deepEqual(result.matches[0].differences,["priority"]);
    assert.deepEqual((await tool("find_duplicates",{...input,task_id:1})).matches.map(t=>t.id),[4,506]);
    assert.deepEqual((await tool("find_duplicates",{title:input.title})).matches.map(t=>t.id),[3]);
    const proposals = [{action:"create", ...input}, {action:"create", title:input.title},
      {action:"create", ...input, group_id:"@new"}, {action:"update", ...input, task_id:1}];
    await c.call("/v1/popup", {method:"POST", body:{proposals, no_browser:true}});
    assert.equal((await c.call("/v1/popup/state")).duplicates, undefined);
    const {duplicates} = await c.call("/v1/popup/state?duplicates=true");
    assert.deepEqual(duplicates.map(hits => hits.map(hit => hit.task.id)), [[1,4,506],[3],[],[]]);
    assert.deepEqual(duplicates[0][0].differences, ["priority"]);
    assert.equal(duplicates[0][0].task.updated_at, c.standalone.db.getTask(1).updated_at);
    assert.ok(!("description" in duplicates[0][0].task));
    const last=await tool("get_context",{view:"brief"});
    assert.equal(first.change_cursor,last.change_cursor);
  } finally{await c.close();}
});

const accessFixture = JSON.parse(fs.readFileSync(new URL("./fixtures/access.json",import.meta.url)));
function setTestAccess(db, mode, groups = null) {
  db.stmt("UPDATE agent_access SET mode=?,group_ids=?,version=lower(hex(randomblob(16)))")
    .run(mode,groups === null ? null : JSON.stringify(groups));
}
async function setupAccess(dbPath = ":memory:") {
  const client = new EisenhowerBridgeClient({dbPath, preferStandalone:true});
  await client.ensureConnected();
  const db = client.standalone.db;
  const [group, outside] = ["setup","outside"].map(phase => db.executeBatchOps(accessFixture[phase]).created_group_ids[0]);
  const tool = (name,args = {}) => executeTool(client,"eisenhower_"+name,args);
  const post = (route,body = {}) => client.call("/v1/"+route,{method:"POST",body});
  return {client,db,group,outside,tool,post};
}

test("one local access policy scopes reads, history, dependencies and deltas across independent services", async () => {
  const {dir,dbPath} = tempDbPath();
  const {client,db,group,outside,tool,post} = await setupAccess(dbPath);
  const owner = new AgentTaskDb(dbPath);
  try {
    assert.equal((await tool("get_access")).mode,"direct");
    const initial = await tool("list_tasks",{consistent:true,compact:true,limit:1});
    const secret = db.stmt("SELECT uid FROM tasks WHERE id=7").get().uid;
    setTestAccess(owner,"read_only",[group]);
    await assert.rejects(tool("list_tasks",{consistent:true,compact:true,limit:1,cursor:initial.next_cursor}),/STALE_CURSOR/);
    const access = await tool("get_access");
    assert.deepEqual(access.groups,[{uid:group,name:"可见组"}]);
    assert.equal(access.mode,"read_only");
    const safe = data => {
      assert.doesNotMatch(JSON.stringify(data),/外部|不可见组|不在组内/);
      assert.ok(!JSON.stringify(data).includes(secret));
      assert.ok(!JSON.stringify(data).includes(outside));
      return data;
    };
    const list = safe(await tool("list_tasks",{include_done:true}));
    assert.deepEqual(list.tasks.map(t=>t.id).sort(),[1,2,3,4,6]);
    assert.equal(safe(await tool("list_tasks",{uids:[secret]})).count,0);
    assert.equal(safe(await tool("list_groups")).count,1);
    assert.equal(safe(await tool("list_task_notes",{id:8})).count,0);
    assert.equal(safe(await client.call("/v1/history/notes")).count,1);
    assert.equal(safe(await client.call("/v1/tasks/7/events")).count,0);
    await assert.rejects(client.call("/v1/tasks/7"),/不存在/);
    const history = safe(await tool("find_similar_completed",{q:"资料"}));
    assert.deepEqual(history.matches.map(t=>t.id),[3]);
    assert.equal(safe(await post("history/scope",{mode:"reuse",source_id:8})).tasks.length,0);
    const card = safe(await client.call("/v1/tasks/2")).task;
    assert.deepEqual(card.plan.depends_on_ids,[]);
    assert.deepEqual(card.plan.related_ids,[]);
    assert.equal(card.plan.blocked_outside_scope,true);
    assert.deepEqual((await tool("list_tasks",{blocked:true})).tasks.map(t=>t.id).sort(),[2,4]);
    assert.deepEqual((await tool("list_tasks",{actionable:true})).tasks.map(t=>t.id).sort(),[1,6]);
    const blockers = safe(await tool("explain_blockers",{id:2}));
    assert.equal(blockers.nodes[0].actionable,false);
    assert.equal(blockers.truncated,true);
    assert.equal(safe(await tool("find_duplicates",{title:"外部资料",group_id:outside})).count,0);
    const context = safe(await tool("get_context",{view:"brief"}));
    assert.equal(context.pending_count,4);
    assert.equal(context.ready_count,2);
    assert.equal(context.tasks.find(t=>t.id===2).blocked_outside_scope,true);
    assert.equal(safe(await tool("resume_handoff",{group_id:group})).found,false);
    await assert.rejects(tool("resume_handoff",{group_id:outside}),/不存在/);
    for(const route of ["events","digest","context","analytics","learning","stats","changes?since=x","changes?since=x&group_id="+outside]) {
      await assert.rejects(client.call("/v1/"+route),/ACCESS_DENIED/);
    }
    owner.executeBatchOps([{action:"complete",id:7}]);
    const delta = safe(await tool("get_changes",{since:context.change_cursor,group_id:group}));
    assert.deepEqual(delta.changes.map(t=>t.task.id).sort(),[2,4]);
    assert.ok(delta.changes.every(t=>!t.task.plan?.blocked_outside_scope));
    assert.equal((await tool("get_context",{view:"brief"})).ready_count,3);
    assert.equal(db.getTasks().length,8);
    await client.close();
    assert.deepEqual((await tool("get_access")).group_ids,[group]);
    setTestAccess(owner,"read_only",[]);
    assert.equal((await tool("list_tasks")).count,0);
    assert.equal((await tool("get_context",{view:"brief"})).pending_count,0);
    setTestAccess(owner,"direct");
    assert.equal((await tool("list_tasks",{include_done:true})).count,8);
  } finally {owner.close();await client.close();fs.rmSync(dir,{recursive:true,force:true});}
});

test("read-only denies mutations, and propose requires current UI approval with fresh preconditions", async () => {
  const {client,db,group,post} = await setupAccess();
  try {
    const proposals = [{action:"update",task_id:1,title:"核对交付"}];
    const open = () => post("popup",{no_browser:true,proposals});
    const preview = () => post("popup/preview",{accepted_proposals:proposals});
    const submit = async (token,body) => {
      const res = await fetch(client.standalone.url+"/v1/popup/submit",{
        method:"POST",body:JSON.stringify(body),headers:{Authorization:"Bearer "+token}
      });
      if(!res.ok) throw new Error((await res.json()).error);
      return res.json();
    };
    const before = db.getTask(1);
    setTestAccess(db,"read_only");
    for(const [route,method] of [["tasks","POST"],["tasks/1","PUT"],["tasks/1","PATCH"],["tasks/1","DELETE"],
      ["tasks/1/toggle","POST"],["tasks/restore","POST"],["tasks/reorder","POST"],["handoff","POST"],
      ["ai/config","PUT"],["tasks/batch","POST"],["popup/submit","POST"],["access","POST"]]) {
      await assert.rejects(client.call("/v1/"+route,{method,body:{title:"禁止写入"}}),/ACCESS_DENIED/);
    }
    await assert.rejects(open(),/ACCESS_DENIED/);
    await assert.rejects(preview(),/ACCESS_DENIED/);
    const pick = await post("popup",{no_browser:true,mode:"pick",task_ids:[1]});
    const response = await submit(client.standalone.approvalToken,{session_id:pick.session_id,action:"submitted",selected_task_ids:[1]});
    assert.equal(response.selected_tasks.length,1);
    assert.deepEqual(db.getTask(1),before);
    setTestAccess(db,"propose",[group]);
    const first = await open();
    const expiredToken = client.standalone.approvalToken;
    assert.ok(!JSON.stringify(first).includes(expiredToken));
    const {session_id} = await open();
    const token = client.standalone.approvalToken;
    const body = {session_id,action:"submitted",accepted_proposals:proposals,idempotency_key:randomUUID()};
    await assert.rejects(submit(token,body),/ACCESS_DENIED/);
    body.preconditions = (await preview()).preconditions;
    await assert.rejects(post("popup/submit",body),/ACCESS_DENIED/);
    await assert.rejects(post("tasks/batch",{ops:[{action:"complete",id:1}]}),/ACCESS_DENIED/);
    await assert.rejects(submit(expiredToken,body),/unauthorized/);
    await assert.rejects(submit(token,{...body,session_id:first.session_id}),/ACCESS_DENIED/);
    await assert.rejects(submit(token,{...body,selected_task_ids:[7]}),/ACCESS_DENIED/);
    assert.deepEqual(db.getTask(1),before);
    const replyBody = {...body,selected_task_ids:[2]};
    const ok = await submit(token,replyBody);
    assert.deepEqual(await submit(token,replyBody),ok);
    assert.deepEqual(ok.selected_tasks[0].plan.depends_on_ids,[]);
    assert.equal(ok.selected_tasks[0].plan.blocked_outside_scope,true);
    assert.equal(ok.applied_count,1);
    assert.equal(db.getTask(1).title,"核对交付");
    const status = () => client.call("/v1/popup/session/"+session_id);
    assert.equal((await status()).result.selected_tasks[0].plan.blocked_outside_scope,true);
    db.executeBatchOps([{action:"update",id:1,group_id:null}]);
    assert.ok(!JSON.stringify(await status()).includes("核对交付"));
    const next = await post("popup",{no_browser:true,proposals:[{action:"create",title:"重查",group_id:group}]});
    setTestAccess(db,"read_only",[group]);
    await assert.rejects(submit(client.standalone.approvalToken,{...body,session_id:next.session_id}),/ACCESS_DENIED/);
    assert.equal(db.getTasks().length,8);
  } finally { await client.close(); }
});

test("scoped writes validate every reference and mixed batch, including recurrence and receipt replay", async () => {
  const {client,db,group,outside,post} = await setupAccess();
  try {
    setTestAccess(db,"direct",[group]);
    const change={action:"update",id:1,title:"组内核对"};
    const before=db.getTask(1);
    for(const op of [...accessFixture.denied,{action:"update",id:1,group_id:outside},{action:"create",title:"其他",group_id:outside}]) {
      for(const route of ["tasks/preview","tasks/batch"]) {
        await assert.rejects(post(route,{ops:[change,op]}),/ACCESS_DENIED/);
      }
    }
    assert.deepEqual(db.getTask(1),before);
    assert.equal(db.getTasks().length,8);
    const ops = [change,{action:"create",title:"新项",group_id:group,ref:"new"},{action:"create",title:"子项",group_id:group,parent_id:"@new"}];
    const {preconditions} = await post("tasks/preview",{ops});
    const request={ops,preconditions,idempotency_key:randomUUID()};
    const result = await post("tasks/batch",request);
    assert.deepEqual(await post("tasks/batch",request),result);
    assert.equal(result.applied,3);
    db.executeBatchOps([{action:"update",id:result.created_ids[0],group_id:outside}]);
    await assert.rejects(post("tasks/batch",request),/ACCESS_DENIED/);
    assert.equal(db.getTasks().length,10);
  } finally {await client.close();}
});

test("a permission change before the SQLite writer lock also stops a legacy Bridge update", async () => {
  const {dir, dbPath} = tempDbPath();
  const {client, db} = await setupAccess(dbPath);
  const owner = new AgentTaskDb(dbPath);
  const execute = db.conn.exec.bind(db.conn);
  let switched = false;
  try {
    db.conn.exec = sql => {
      if (!switched && sql === "BEGIN IMMEDIATE") {
        switched = true;
        setTestAccess(owner,"read_only");
      }
      return execute(sql);
    };
    await assert.rejects(client.call("/v1/tasks/1",{method:"PATCH",body:{title:"不能写入"}}), /ACCESS_DENIED/);
    assert.ok(switched);
    assert.equal(owner.getTask(1).title,"准备交付");
    setTestAccess(owner,"direct");
    assert.equal((await client.call("/v1/tasks/1",{method:"PATCH",body:{title:"再次授权"}})).task.title,"再次授权");
  } finally {
    db.conn.exec = execute;
    owner.close();
    await client.close();
    fs.rmSync(dir,{recursive:true,force:true});
  }
});

test("CLI --pretty preserves numbering, status, ordering and paging while scripts still receive JSON", async t => {
  const { spawnSync } = await import("node:child_process");
  const { dir, dbPath } = tempDbPath();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const run = (...args) => spawnSync(process.execPath, [
    path.join(__dirname, "cli.mjs"), ...args, "--db", dbPath,
  ], { encoding: "utf8" });
  function output(...args) {
    const result = run(...args);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  }
  const ops = [{ action: "create", ref: "plan", title: "访谈" }];
  for (let i = 1; i <= 10; i++) {
    ops.push({ action: "create", title: i === 10 ? "会议记录" : "准备 " + i, quadrant: 2, parent_id: "@plan",
      priority: i * 9, ...(i === 1 ? { ref: "first" } : i === 10 ? { depends_on_ids: ["@first"] } : {}) });
  }
  output("batch", "--ops", JSON.stringify(ops));
  const list = ["list", "--compact", "--parent", "1"];
  const original = output(...list);
  assert.equal(original.split("\n").length, 1);
  assert.equal(JSON.parse(original).tasks[0].display_id, "1.10");
  const text = output(...list, "--pretty");
  assert.match(text, /Q2.*#1\.10.*会议记录/);
  assert.match(text, /等待 #1\.1\b/);
  assert.ok(text.indexOf("会议记录") < text.indexOf("准备 9"));
  assert.doesNotMatch(text, /\x1b|blocked_by_ids/);
  assert.match(output(...list, "--limit", "1", "--pretty"), /--offset 1\b/);
  assert.match(output(...list, "--limit", "1", "--consistent", "--pretty"), /--cursor /);
  assert.match(output("context", "--pretty"), /四象限.*待办 11/);
  assert.match(output("--pretty", "triage", "--brief"), /需关注 0.*可推进 0/);
  assert.match(output("access", "--pretty"), /按授权直接写入 · 全部任务组及未分组/);
  const preview = ["preview", "--ops", JSON.stringify([{ action: "complete", id: 2 }])];
  const human = output(...preview, "--pretty");
  assert.match(human, /预演.*影响 .*个任务/);
  assert.match(human, /#1\.10.*会议记录[\s\S]*可推进/);
  assert.doesNotMatch(human, /preconditions/);
  assert.ok(JSON.parse(output(...preview)).preconditions.request);
  assert.notEqual(run("delete", "11", "--pretty").status, 0);
  assert.equal(output(...list), original);
});

test("terminal summaries keep scope, stale results and user-entered text visible without control codes", () => {
  const item = { id: 15, title: "首行\n\u001b[31m次行\u001b[0m", quadrant: 4, priority: 5,
    plan: { blocked_by_ids: [], blocked_outside_scope: true } };
  const list = formatTerminal("list", { tasks: [item] });
  assert.match(list, /#15  首行 次行/);
  assert.match(list, /范围外有阻塞/);
  assert.doesNotMatch(list, /\x1b|等待 #/);
  const triage = formatTerminal("triage", { overdue: [item], due_today: [], q1_focus: [],
    promote_candidates: [{ task: item, suggested_quadrant: 3 }] });
  assert.equal(triage.match(/首行/g).length, 1);
  assert.match(triage, /建议转到 Q3/);
  const receipt = formatTerminal("session", { status: "submitted", recovered: true, result: {
    outcome: "partial", applied_task_ids: [15], applied_count: 1, rejected_count: 1, errors: ["REVIEW_ITEM_FAILED"],
  } });
  assert.match(receipt, /部分应用/);
  assert.match(receipt, /已恢复审核摘要/);
  assert.match(receipt, /整数 ID · 15/);
  assert.match(receipt, /REVIEW_ITEM_FAILED/);
  assert.match(formatTerminal("popup", { status: "timeout" }), /等待超时[\s\S]*避免重复提交/);
});
