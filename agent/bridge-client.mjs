import { spawn } from "node:child_process";
import fs from "node:fs";
import { getDbPath, getDiscoveryPath } from "./paths.mjs";
import { hasLinks, proposalAction } from "./planning.mjs";
import { StandaloneAgentServer } from "./standalone-server.mjs";

const ENDPOINT_VERIFY_TTL_MS = 30_000;

function capabilities(health) {
  return {
    taskPlanning: health.task_planning, compactTasks: health.compact_tasks, taskWorkspace: health.task_workspace,
    agentReads: health.agent_reads, previewPages: health.preview_pages, guardedBatches: health.guarded_batches,
    historyReads: health.history_reads, changeFeed: health.change_feed, handoffs: health.handoffs,
    duplicateTitles: health.duplicate_titles, accessPolicy: health.access_policy,
    restoreProposals: health.restore_proposals === true,
  };
}

// Older bridges accept unknown JSON fields and silently discard links. Refuse
// only the unsupported operation, without switching to a different database.
function checkBridgeSupport(endpoint, path, body) {
  const [route, search] = path.split("?");
  const query = new URLSearchParams(search);
  if (route === "/v1/popup" && Array.isArray(body?.proposals)) {
    for (const proposal of body.proposals) {
      if (proposalAction(proposal) === "restore" && !endpoint.restoreProposals) {
        throw new Error("UNSUPPORTED 当前 Bridge 不支持恢复提案，请升级并重启桌面应用或独立服务。");
      }
    }
  }
  if (!endpoint.accessPolicy && route === "/v1/access") {
    throw new Error("UNSUPPORTED 当前 Bridge 不支持接入权限，请升级并重启。");
  }
  if (!endpoint.duplicateTitles && route === "/v1/duplicates/titles") {
    throw new Error("UNSUPPORTED 当前 Bridge 不支持同组查重，请升级并重启。");
  }
  if (!endpoint.handoffs && route === "/v1/handoff") {
    throw new Error("UNSUPPORTED 当前 Bridge 不支持交接，请升级并重启。");
  }
  if (!endpoint.changeFeed && route === "/v1/changes") {
    throw new Error("UNSUPPORTED 当前 Bridge 不支持增量查询，请升级或按原范围重新查询。");
  }
  if (!endpoint.agentReads && (query.get("view") === "brief" ||
      (["/v1/context", "/v1/triage"].includes(route) && query.has("group_id")) ||
      ["consistent", "cursor", "uids", "include_uid"].some(k=>query.has(k)))) {
    throw new Error("UNSUPPORTED 当前 Bridge 不支持简报、稳定编号或一致分页，请升级并重启。");
  }
  if (!endpoint.previewPages && ((route.endsWith("/preview") && body?.cursor != null) ||
      body?.preconditions?.versions?.["预演分页"] != null)) {
    throw new Error("UNSUPPORTED 当前 Bridge 不支持分页预演，请升级并重启。");
  }
  if (!endpoint.guardedBatches && (body?.preconditions != null || body?.idempotency_key != null)) {
    throw new Error("当前 Bridge 不支持预演版本检查和幂等提交，请升级并重启。");
  }
  if (!endpoint.compactTasks && ((route === "/v1/tasks" && (query.has("compact") || query.has("offset"))) ||
      (route === "/v1/popup" && body?.task_notes != null))) {
    throw new Error("当前 Bridge 不支持精简分页或任务说明，请升级并重启，或先用普通 list 查询。");
  }
  const fields = ["status", "group_id", "archived", "origin_id", "expected_updated_at", "target_updated_at"];
  const workspaceOp = (item) => item && (fields.some(key => item[key] !== undefined) ||
    ["create_group", "archive_group", "add_note", "set_status", "move_to_group"].includes(item.action));
  if (!endpoint.taskWorkspace && (route === "/v1/groups" || route.endsWith("/notes") ||
      (route === "/v1/tasks" && [...fields, "actionable"].some(key => query.has(key))) ||
      workspaceOp(body) || [body?.tasks, body?.ops, body?.proposals, body?.accepted_proposals]
        .some(group => Array.isArray(group) && group.some(workspaceOp)))) {
    throw new Error("当前 Bridge 不支持任务状态、备注或任务组，请升级并重启后再操作。");
  }
  if (endpoint.taskPlanning) return;
  const linked = (item) => item && (item.ref != null || hasLinks(item));
  if (route === "/v1/tasks/preview" || route === "/v1/popup/preview" ||
      (route === "/v1/tasks" && (query.has("parent_id") || query.has("blocked"))) ||
      linked(body) || [body?.tasks, body?.ops, body?.proposals, body?.accepted_proposals]
        .some((group) => Array.isArray(group) && group.some(linked))) {
    throw new Error("当前 Bridge 不支持任务关系，请升级并重启已连接的四象限应用或 Agent 服务。");
  }
}

function extractErrorCodes(err) {
  const codes = [];
  if (err?.code) codes.push(err.code);
  if (err?.cause?.code) codes.push(err.cause.code);
  if (Array.isArray(err?.cause?.errors)) {
    for (const sub of err.cause.errors) {
      if (sub?.code) codes.push(sub.code);
    }
  }
  return codes;
}

function isConnectionError(err) {
  if (!err || err.isHttpError || err.name === "AbortError") return false;
  const codes = extractErrorCodes(err);
  const connCodes = new Set([
    "ECONNREFUSED",
    "ECONNRESET",
    "EPIPE",
    "ENOTFOUND",
    "EHOSTUNREACH",
    "UND_ERR_CONNECT_TIMEOUT",
    "UND_ERR_SOCKET",
  ]);
  if (codes.some((c) => connCodes.has(c))) return true;
  if (err instanceof TypeError) return true;
  const msg = String(err.message || "");
  if (/fetch failed|ECONNREFUSED|ECONNRESET/i.test(msg)) return true;
  return false;
}

function isSafeToRetry(method, err) {
  const upper = String(method || "GET").toUpperCase();
  if (upper === "GET" || upper === "HEAD" || upper === "OPTIONS" || upper === "PUT" || upper === "DELETE") {
    return true;
  }
  const codes = extractErrorCodes(err);
  const neverConnected = new Set(["ECONNREFUSED", "ENOTFOUND", "EHOSTUNREACH", "UND_ERR_CONNECT_TIMEOUT"]);
  if (codes.some((c) => neverConnected.has(c))) return true;
  return false;
}

async function fetchJson(url, token, options = {}) {
  const controller = new AbortController();
  const timeout = options.timeoutMs ?? 15_000;
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const res = await fetch(url, {
      method: options.method || "GET",
      headers: {
        "Content-Type": "application/json",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
      signal: controller.signal,
    });
    const text = await res.text();
    let data;
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      // A SyntaxError can include a fragment of the response body.
      throw new Error(`Bridge 返回的 JSON 无效（HTTP ${res.status}）`);
    }
    if (!res.ok) {
      const message = typeof data?.error === "string" ? data.error : "";
      const sensitive = token && (message.includes(token) || message.includes(encodeURIComponent(token)));
      const err = new Error(message && !sensitive ? message : `HTTP ${res.status}`);
      err.isHttpError = true;
      err.status = res.status;
      throw err;
    }
    // Older standalone bridges included their bearer URL in popup results.
    // Strip connection metadata before either the CLI or MCP serializes it.
    if (data && typeof data === "object" && /\/v1\/(?:popup|health)(?:\?|$)/.test(url)) {
      delete data.popup_url;
      delete data.token;
    }
    return data;
  } finally {
    clearTimeout(timer);
  }
}

function readDiscovery() {
  const file = getDiscoveryPath();
  if (!fs.existsSync(file)) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8"));
    if (typeof raw?.url === "string" && typeof raw?.token === "string") {
      return raw;
    }
  } catch {
    /* ignore corrupt or partial file */
  }
  return null;
}

async function probeBridge(url, token) {
  try {
    const health = await fetchJson(`${url.replace(/\/+$/, "")}/v1/health`, token, {
      timeoutMs: 1500,
    });
    return health?.ok ? health : null;
  } catch {
    return null;
  }
}

async function tryLaunchDesktopApp() {
  const bin = process.env.EISENHOWER_APP_BIN?.trim();
  if (!bin || !fs.existsSync(bin)) return null;
  try {
    const child = spawn(bin, ["--popup"], {
      detached: true,
      stdio: "ignore",
    });
    child.unref();
  } catch {
    return null;
  }
  const deadline = Date.now() + 4500;
  while (Date.now() < deadline) {
    const disc = readDiscovery();
    if (disc) {
      const ok = await probeBridge(disc.url, disc.token);
      if (ok) return { url: disc.url, token: disc.token, mode: ok.mode || "tauri", ...capabilities(ok) };
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  return null;
}

export class EisenhowerBridgeClient {
  constructor({
    dbPath = getDbPath(),
    preferStandalone = false,
    endpointVerifyTtlMs = ENDPOINT_VERIFY_TTL_MS,
  } = {}) {
    this.dbPath = dbPath;
    this.preferStandalone = preferStandalone || Boolean(process.env.EISENHOWER_DB_PATH?.trim());
    this.endpointVerifyTtlMs = endpointVerifyTtlMs;
    this.endpoint = null;
    this.endpointVerifiedAt = 0;
    this.standalone = null;
  }

  async ensureConnected({ launchDesktopIfConfigured = false } = {}) {
    // 1. Reuse live endpoint without unnecessary health probes.
    if (this.endpoint) {
      if (this.endpoint.mode === "standalone") {
        if (this.standalone && this.standalone.server) {
          return this.endpoint;
        }
        this.endpoint = null;
        this.endpointVerifiedAt = 0;
        this.standalone = null;
      } else {
        if (Date.now() - this.endpointVerifiedAt < this.endpointVerifyTtlMs) {
          return this.endpoint;
        }
        const ok = await probeBridge(this.endpoint.url, this.endpoint.token);
        if (ok) {
          Object.assign(this.endpoint, capabilities(ok));
          this.endpointVerifiedAt = Date.now();
          return this.endpoint;
        }
        this.endpoint = null;
        this.endpointVerifiedAt = 0;
      }
    }

    if (!this.preferStandalone) {
      // 2. Explicit env override.
      const envUrl = process.env.EISENHOWER_BRIDGE_URL?.trim();
      const envToken = process.env.EISENHOWER_AGENT_TOKEN?.trim() || "";
      if (envUrl) {
        const ok = await probeBridge(envUrl, envToken);
        if (ok) {
          this.endpoint = { url: envUrl.replace(/\/+$/, ""), token: envToken, mode: ok.mode || "remote", ...capabilities(ok) };
          this.endpointVerifiedAt = Date.now();
          return this.endpoint;
        }
      }

      // 3. Running Tauri app via discovery file.
      const disc = readDiscovery();
      if (disc) {
        const ok = await probeBridge(disc.url, disc.token);
        if (ok) {
          this.endpoint = { url: disc.url.replace(/\/+$/, ""), token: disc.token, mode: ok.mode || "tauri", ...capabilities(ok) };
          this.endpointVerifiedAt = Date.now();
          return this.endpoint;
        }
      }

      // 4. Optional desktop auto-launch when configured.
      if (launchDesktopIfConfigured) {
        const launched = await tryLaunchDesktopApp();
        if (launched) {
          this.endpoint = launched;
          this.endpointVerifiedAt = Date.now();
          return this.endpoint;
        }
      }
    }

    // 5. Built-in standalone Bridge + SQLite (shares the exact same tasks.db).
    if (!this.standalone || !this.standalone.server) {
      this.standalone = new StandaloneAgentServer({ dbPath: this.dbPath, port: 0 });
      await this.standalone.start();
    }
    this.endpoint = {
      url: this.standalone.url,
      token: this.standalone.token,
      mode: "standalone",
      taskPlanning: true,
      compactTasks: true,
      taskWorkspace: true,
      guardedBatches: true,
      agentReads: true,
      previewPages: true,
      historyReads: true,
      changeFeed: true,
      handoffs: true,
      duplicateTitles: true, accessPolicy: true, restoreProposals: true,
    };
    this.endpointVerifiedAt = Date.now();
    return this.endpoint;
  }

  async call(path, { method = "GET", body, timeoutMs = 20_000, launchDesktop = false } = {}) {
    const prevEndpoint = this.endpoint;
    const prevVerifiedAt = this.endpointVerifiedAt;
    const ep = await this.ensureConnected({ launchDesktopIfConfigured: launchDesktop });
    checkBridgeSupport(ep, path, body);
    const reusedCachedEndpoint =
      prevEndpoint !== null &&
      ep === prevEndpoint &&
      (ep.mode === "standalone" || this.endpointVerifiedAt === prevVerifiedAt);

    try {
      const data = await fetchJson(`${ep.url}${path}`, ep.token, { method, body, timeoutMs });
      if (ep.mode !== "standalone") {
        this.endpointVerifiedAt = Date.now();
      }
      return data;
    } catch (err) {
      if (reusedCachedEndpoint && isConnectionError(err)) {
        this.endpoint = null;
        this.endpointVerifiedAt = 0;
        if (ep.mode === "standalone" && (!this.standalone || !this.standalone.server)) {
          this.standalone = null;
        }
        if (isSafeToRetry(method, err)) {
          const nextEp = await this.ensureConnected({ launchDesktopIfConfigured: launchDesktop });
          checkBridgeSupport(nextEp, path, body);
          const data = await fetchJson(`${nextEp.url}${path}`, nextEp.token, { method, body, timeoutMs });
          if (nextEp.mode !== "standalone") {
            this.endpointVerifiedAt = Date.now();
          }
          return data;
        }
      }
      throw err;
    }
  }

  async close() {
    if (this.standalone) {
      await this.standalone.stop();
      this.standalone = null;
    }
    this.endpoint = null;
    this.endpointVerifiedAt = 0;
  }
}
