import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { EisenhowerBridgeClient } from "./bridge-client.mjs";
import { executeTool, handleRpcMessage } from "./mcp-server.mjs";
import { StandaloneAgentServer } from "./standalone-server.mjs";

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
