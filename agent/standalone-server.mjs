import { directMutation, policy, checkRoute, checkOps, checkIds, checkSession, describeAccess, deny, restrictReply } from "./access.mjs";
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { applyAiConfigPatch, classifyWithDb, readAiConfig } from "./ai.mjs";
import { findHistory, historyScope } from "./history-reads.mjs";
import { resumeHandoff, saveHandoff } from "./handoffs.mjs";
import { changes } from "./changes.mjs";
import { duplicateTitles, reviewDuplicates, brief, readCollection, snapshot } from "./reads.mjs";
import { AgentTaskDb } from "./db.mjs";
import { proposalAction, proposalActions } from "./planning.mjs";
import { commitReview, freshSession, sessionStatus } from "./reviews.mjs";
import { getDbPath } from "./paths.mjs";
import { fetchLatestRelease, savePendingUpdateToDb } from "./updater.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const DIST_DIR = path.join(REPO_ROOT, "dist");

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".json": "application/json; charset=utf-8",
};

const MAX_EVENTS = 200;
const MAX_SESSIONS = 64;
const DEFAULT_WAIT_MS = 180_000;
const MAX_WAIT_MS = 600_000;

function constantTimeEq(a, b) {
  const bufA = Buffer.from(String(a));
  const bufB = Buffer.from(String(b));
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function readJsonBody(req, limitBytes = 4 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > limitBytes) {
        reject(new Error("请求体过大"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8").trim();
      if (!text) return resolve({});
      try {
        resolve(JSON.parse(text));
      } catch (err) {
        reject(new Error(`JSON 解析失败: ${err.message}`));
      }
    });
    req.on("error", reject);
  });
}

const commandExistsCache = new Map();

function commandExists(cmd) {
  const key = `${process.platform}:${cmd}`;
  if (commandExistsCache.has(key)) {
    return commandExistsCache.get(key);
  }
  const probe = process.platform === "win32" ? "where" : "which";
  const res = spawnSync(probe, [cmd], { stdio: "ignore" });
  const exists = res.status === 0;
  commandExistsCache.set(key, exists);
  return exists;
}

function statFileSync(filePath) {
  try {
    return fs.statSync(filePath);
  } catch {
    return null;
  }
}

/**
 * Opens the mini popup URL in an app-style chromeless small window when a Chromium-family
 * browser is available, falling back to the OS default browser.
 */
export function launchBrowserPopup(url, { width = 480, height = 640 } = {}) {
  const w = Math.max(360, Math.min(1200, Math.round(width)));
  const h = Math.max(420, Math.min(1000, Math.round(height)));

  const detach = (cmd, args) => {
    try {
      const child = spawn(cmd, args, {
        detached: true,
        stdio: "ignore",
      });
      child.unref();
      return { launched: true, launcher: cmd };
    } catch {
      return { launched: false, launcher: null };
    }
  };

  if (process.platform === "darwin") {
    for (const app of ["Google Chrome", "Microsoft Edge", "Chromium", "Brave Browser"]) {
      const appPath = `/Applications/${app}.app`;
      if (fs.existsSync(appPath)) {
        const res = detach("open", [
          "-na",
          app,
          "--args",
          `--app=${url}`,
          `--window-size=${w},${h}`,
        ]);
        if (res.launched) return res;
      }
    }
    return detach("open", [url]);
  }

  if (process.platform === "win32") {
    for (const bin of ["msedge.exe", "chrome.exe", "brave.exe"]) {
      if (commandExists(bin)) {
        const res = detach(bin, [`--app=${url}`, `--window-size=${w},${h}`]);
        if (res.launched) return res;
      }
    }
    return detach("cmd", ["/c", "start", "", url]);
  }

  // Linux
  for (const bin of [
    "google-chrome",
    "google-chrome-stable",
    "chromium",
    "chromium-browser",
    "microsoft-edge",
    "microsoft-edge-stable",
    "brave-browser",
  ]) {
    if (commandExists(bin)) {
      const res = detach(bin, [`--app=${url}`, `--window-size=${w},${h}`]);
      if (res.launched) return res;
    }
  }
  if (commandExists("xdg-open")) {
    return detach("xdg-open", [url]);
  }
  return { launched: false, launcher: null };
}

// Installed agents may have no dist/ or Vue runtime. Inline the same styles
// and review rules once so the standalone page needs no extra requests.
function fallbackPopupHtml() {
  const read = file => fs.readFileSync(new URL(file, import.meta.url), "utf8");
  return read("./standalone-popup.html")
    .replace("/* shared styles */", () => read("./ui-base.css") + "\n" + read("./popup.css"))
    .replace("/* shared review */", () => [
      read("./preview-labels.mjs"),
      read("./popup-review.mjs"),
      `const proposalActions = ${JSON.stringify(proposalActions)};`,
    ].join("\n"));
}

const FALLBACK_POPUP_BUFFER = Buffer.from(fallbackPopupHtml(), "utf8");

export class StandaloneAgentServer {
  constructor({ dbPath = getDbPath(), port = 0, token = "", distDir = DIST_DIR } = {}) {
    this.db = new AgentTaskDb(dbPath);
    this.preferredPort = port;
    this.token = token || crypto.randomBytes(24).toString("hex");
    this.distDir = distDir;
    this.server = null;
    this.url = "";
    this.port = 0;
    this.staticCache = new Map();
    this.approvalToken = null;

    this.eventSeq = 0;
    this.events = [];
    this.currentPopup = {
      session_id: "",
      mode: "board",
      title: "四象限 · Agent 迷你窗",
      message: "",
      quadrant: null,
      task_ids: [],
      task_notes: {},
      include_done: false,
      proposals: [],
      always_on_top: true,
      waiting: false,
      created_at: 0,
    };
    this.waiters = new Map();
    this.submissions = new Map();
    this.sessionOrder = [];
  }

  pushEvent(kind, payload) {
    const ev = {
      seq: ++this.eventSeq,
      kind,
      timestamp: Date.now(),
      payload,
    };
    this.events.push(ev);
    if (this.events.length > MAX_EVENTS) {
      this.events.splice(0, this.events.length - MAX_EVENTS);
    }
    return ev;
  }

  recordSubmission(submission) {
    const id = submission.session_id;
    if (this.currentPopup.session_id === id) {
      this.currentPopup.waiting = false;
      if (submission.action === "cancelled" || (submission.action === "submitted" && (!submission.errors.length || submission.applied_count))) {
        this.currentPopup.proposals = [];
        if (this.currentPopup.mode === "review") this.currentPopup.mode = "board";
      }
    }
    const waiters = this.waiters.get(id);
    if (waiters) {
      this.waiters.delete(id);
      for (const resolve of waiters) resolve(submission);
    }
    if (id) {
      if (!this.submissions.has(id)) {
        this.sessionOrder.push(id);
        while (this.sessionOrder.length > MAX_SESSIONS) {
          const old = this.sessionOrder.shift();
          this.submissions.delete(old);
        }
      }
      this.submissions.set(id, submission);
    }
  }

  waitForSession(sessionId, timeoutMs) {
    if (this.submissions.has(sessionId)) {
      return Promise.resolve(this.submissions.get(sessionId));
    }
    return new Promise((resolve) => {
      const list = this.waiters.get(sessionId) ?? [];
      let timer = null;
      const onDone = (sub) => {
        if (timer) clearTimeout(timer);
        resolve(sub);
      };
      list.push(onDone);
      this.waiters.set(sessionId, list);
      timer = setTimeout(() => {
        const cur = this.waiters.get(sessionId);
        if (cur) {
          const next = cur.filter((fn) => fn !== onDone);
          if (next.length) this.waiters.set(sessionId, next);
          else this.waiters.delete(sessionId);
        }
        resolve(null);
      }, timeoutMs);
    });
  }

  popupUrl() {
    return `${this.url}/?mode=agent-popup&token=${encodeURIComponent(this.approvalToken ?? this.token)}`;
  }

  async start() {
    if (this.server) return { url: this.url, port: this.port, token: this.token };
    this.server = http.createServer((req, res) => {
      void this.handleRequest(req, res);
    });

    await new Promise((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(this.preferredPort, "127.0.0.1", () => {
        const addr = this.server.address();
        this.port = typeof addr === "object" && addr ? addr.port : this.preferredPort;
        this.url = `http://127.0.0.1:${this.port}`;
        resolve();
      });
    });
    return { url: this.url, port: this.port, token: this.token };
  }

  async stop() {
    if (this.server) {
      await new Promise((resolve) => this.server.close(() => resolve()));
      this.server = null;
    }
    this.staticCache.clear();
    this.db.close();
  }

  isAuthorized(req, parsedUrl) {
    const auth = req.headers.authorization || "";
    if (auth.startsWith("Bearer ") && constantTimeEq(auth.slice(7).trim(), this.token)) {
      return true;
    }
    const qToken = parsedUrl.searchParams.get("token");
    if (qToken && constantTimeEq(qToken.trim(), this.token)) {
      return true;
    }
    return false;
  }

  sendJson(res, status, data, origin = "") {
    const body = JSON.stringify(data);
    const headers = {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Length": Buffer.byteLength(body),
    };
    if (origin) {
      headers["Access-Control-Allow-Origin"] = origin;
      headers["Access-Control-Allow-Methods"] = "GET, POST, PATCH, PUT, DELETE, OPTIONS";
      headers["Access-Control-Allow-Headers"] = "Authorization, Content-Type";
      headers["Vary"] = "Origin";
    }
    res.writeHead(status, headers);
    res.end(body);
  }

  serveStatic(parsedUrl, res) {
    const indexPath = path.join(this.distDir, "index.html");
    const indexStat = statFileSync(indexPath);
    const serveFallback = () => {
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Content-Length": FALLBACK_POPUP_BUFFER.length,
        "Cache-Control": "no-cache",
      });
      res.end(FALLBACK_POPUP_BUFFER);
    };
    if (!indexStat?.isFile()) return serveFallback();

    const reqPath = parsedUrl.pathname === "/" ? "/index.html" : parsedUrl.pathname;
    const safePath = path.normalize(reqPath).replace(/^(\.\.(\/|\\|$))+/, "");
    let filePath = path.join(this.distDir, safePath);
    const insideDist =
      filePath === this.distDir || filePath.startsWith(this.distDir + path.sep);
    let stat = insideDist ? statFileSync(filePath) : null;
    if (!stat || !stat.isFile()) {
      filePath = indexPath;
      stat = indexStat;
    }

    let entry = this.staticCache.get(filePath);
    if (!entry || entry.mtimeMs !== stat.mtimeMs || entry.size !== stat.size) {
      const ext = path.extname(filePath).toLowerCase();
      const content = fs.readFileSync(filePath);
      entry = {
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        content,
        contentType: MIME[ext] || "application/octet-stream",
      };
      this.staticCache.set(filePath, entry);
    }

    const isHtml = entry.contentType.startsWith("text/html");
    // A source installation can retain an older dist/ after updating the Agent.
    if (isHtml && parsedUrl.searchParams.get("mode") === "agent-popup" &&
        this.currentPopup.proposals.some(p => p.action === "restore") &&
        !entry.content.includes("data-restore-proposals")) return serveFallback();
    const cacheControl = isHtml
      ? "no-cache"
      : parsedUrl.pathname.startsWith("/assets/")
        ? "public, max-age=31536000, immutable"
        : "public, max-age=300";

    res.writeHead(200, {
      "Content-Type": entry.contentType,
      "Content-Length": entry.content.length,
      "Cache-Control": cacheControl,
    });
    res.end(entry.content);
  }

  async handleRequest(req, res) {
    const parsedUrl = new URL(req.url || "/", `http://${req.headers.host || "127.0.0.1"}`);
    const pathname = parsedUrl.pathname;
    const method = (req.method || "GET").toUpperCase();
    const originHeader = String(req.headers.origin || "");
    const corsOrigin = /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(originHeader)
      ? originHeader
      : "";

    if (!pathname.startsWith("/v1/")) {
      if (method === "GET") {
        this.serveStatic(parsedUrl, res);
      } else {
        this.sendJson(res, 405, { error: "Method Not Allowed" }, corsOrigin);
      }
      return;
    }

    if (method === "OPTIONS") {
      res.writeHead(204, {
        ...(corsOrigin
          ? {
              "Access-Control-Allow-Origin": corsOrigin,
              "Access-Control-Allow-Methods": "GET, POST, PATCH, PUT, DELETE, OPTIONS",
              "Access-Control-Allow-Headers": "Authorization, Content-Type",
            }
          : {}),
      });
      res.end();
      return;
    }

    // A browser approval credential is confined to this one opened window.
    // The Agent bearer must not be able to approve its own proposal.
    const browser = this.approvalToken &&
      constantTimeEq(req.headers.authorization || "", "Bearer " + this.approvalToken)
      ? this.approvalToken : null;
    if (!browser && !this.isAuthorized(req, parsedUrl)) {
      this.sendJson(res, 401, { error: "unauthorized" }, corsOrigin);
      return;
    }

    try {
      const result = await this.dispatch(method, pathname, parsedUrl, req, browser);
      this.sendJson(res, 200, result, corsOrigin);
    } catch (err) {
      const status = err.statusCode || 400;
      this.sendJson(res, status, { error: err.message || String(err) }, corsOrigin);
    }
  }

  async dispatch(method, pathname, parsedUrl, req, browser = null) {
    const query = Object.fromEntries(parsedUrl.searchParams.entries());
    const overview = method === "GET" && ["/v1/context", "/v1/triage"].includes(pathname);
    if (overview && query.group_id !== undefined) {
      if (!query.group_id.trim()) throw new Error("请指定有效的任务组 UID");
      query.view = "brief";
    }
    const input = ["POST", "PUT", "PATCH"].includes(method) ? await readJsonBody(req) : {};
    const access = policy(this.db);
    if (browser) {
      if (!this.currentPopup.session_id.startsWith(access.prefix) || browser !== this.approvalToken || !["/v1/popup/state", "/v1/popup/preview",
          "/v1/popup/submit", "/v1/popup/close", "/v1/tasks"].includes(pathname) ||
          (pathname === "/v1/tasks" && method !== "GET")) deny();
      checkSession(access, this.currentPopup.session_id);
    }
    checkRoute(access, method, pathname, query, browser);
    const writeDirect = write => directMutation(this.db, write);
    const readSnapshot = read => snapshot(this.db, read, access.version);
    const sessionReply = id => readSnapshot(() => {
      checkSession(access, id);
      return restrictReply(this.db, access, sessionStatus(this, id));
    });
    if (method === "GET" && pathname === "/v1/access") return describeAccess(this.db, access);

    if (method === "GET" && pathname === "/v1/health") {
      return {
        ok: true,
        service: "eisenhower-matrix",
        mode: "standalone",
        task_planning: true,
        compact_tasks: true,
        task_workspace: true,
        guarded_batches: true,
        preview_pages: true,
        restore_proposals: true,
        history_reads: true,
        change_feed: true,
        handoffs: true,
        duplicate_titles: true,
        agent_reads: true,
        durable_reviews: true,
        access_policy: true,
        url: this.url,
      };
    }

    if (overview && query.view === "brief") {
      return readSnapshot(() => brief(this.db,query));
    }
    if (method === "GET" && pathname === "/v1/context") {
      const includeDone = ["1", "true", "yes"].includes(String(query.include_done || "").toLowerCase());
      const maxPerQuadrant = Math.max(1, Math.min(500, Number(query.max_per_quadrant) || 30));
      return this.db.buildContext({
        includeDone,
        maxPerQuadrant,
        recentEvents: this.events.slice(-20),
      });
    }

    if (method === "POST" && ["/v1/history/find", "/v1/history/scope"].includes(pathname)) {
      const read = pathname.endsWith("/find") ? findHistory : historyScope;
      return readSnapshot(() => read(this.db, input));
    }
    if (method === "GET" && pathname === "/v1/duplicates/titles") {
      return readSnapshot(() => duplicateTitles(this.db,query));
    }
    if (method === "GET" && pathname === "/v1/handoff") {
      return readSnapshot(() => resumeHandoff(this.db, query));
    }
    if (method === "POST" && pathname === "/v1/handoff") {
      return saveHandoff(this.db, input, true);
    }
    if (method === "GET" && pathname === "/v1/changes") {
      return readSnapshot(() => changes(this.db, query));
    }
    if (method === "GET" && pathname === "/v1/stats") {
      return this.db.getStats();
    }

    if (method === "GET" && pathname === "/v1/analytics") {
      const days = query.days ? Number(query.days) : 30;
      const staleDays = query.stale_days ? Number(query.stale_days) : 7;
      return readSnapshot(() => this.db.getAnalytics({ days, staleDays }));
    }

    if (method === "GET" && pathname === "/v1/learning") {
      return this.db.getLearningStats();
    }

    if (method === "GET" && pathname === "/v1/digest") {
      const period = query.period || "daily";
      const days = query.days ? Number(query.days) : undefined;
      return readSnapshot(() => this.db.getDigest({ period, days }));
    }

    if (method === "GET" && pathname === "/v1/triage") {
      return this.db.buildTriage();
    }

    if (method === "GET" && pathname === "/v1/update/check") {
      const info = await fetchLatestRelease();
      savePendingUpdateToDb(this.db, info);
      return info;
    }

    if (method === "GET" && pathname === "/v1/ai/config") {
      return readAiConfig(this.db);
    }

    if ((method === "PUT" || method === "POST") && pathname === "/v1/ai/config") {
      const body = input;
      const config = applyAiConfigPatch(this.db, body);
      const out = { ok: true, config };
      if (body?.test) {
        try {
          out.test_result = await classifyWithDb(
            this.db,
            "测试任务：明天上午发布核心服务安全补丁",
          );
          out.test_ok = true;
        } catch (err) {
          out.test_ok = false;
          out.test_error = err.message || String(err);
        }
      }
      return out;
    }

    if (method === "POST" && pathname === "/v1/ai/classify") {
      const body = input;
      const description = String(body?.description || "").trim();
      if (!description) throw new Error("description 不能为空");
      return await classifyWithDb(this.db, description);
    }

    if (method === "GET" && (["/v1/tasks","/v1/history/notes","/v1/groups"].includes(pathname)
        || /^\/v1\/tasks\/\d+\/notes$/.test(pathname))) {
      return readSnapshot(() => readCollection(this.db,pathname,query));
    }

    if (method === "POST" && pathname === "/v1/tasks") {
      const body = input;
      if (Array.isArray(body.tasks)) {
        if (!body.tasks.length) throw new Error("tasks 不能为空");
        const created = writeDirect(() => this.db.createTasksBatch(body.tasks, true));
        return { created, count: created.length };
      }
      const [task] = writeDirect(() => this.db.createTasksBatch([body], true));
      return { task };
    }

    if (method === "POST" && pathname === "/v1/tasks/reorder") {
      const body = input;
      writeDirect(() => this.db.reorderTasks(body.moves || [], true));
      return { ok: true, moved: (body.moves || []).length };
    }

    if (method === "POST" && pathname === "/v1/tasks/restore") {
      const body = input;
      const ids = Array.isArray(body.ids) ? body.ids : [];
      if (!ids.length) throw new Error("ids 不能为空");
      return writeDirect(() => {
        const restored = this.db.restoreTasks(ids, true);
        return { ok: true, restored, tasks: this.db.getTasksByIds(ids) };
      });
    }

    if (method === "POST" && ["/v1/tasks/batch", "/v1/tasks/preview"].includes(pathname)) {
      const body = input;
      return this.db.executeBatchOps(body.ops, pathname === "/v1/tasks/preview", body, false, true);
    }

    if (method === "GET" && pathname === "/v1/popup/state") {
      if (this.currentPopup.session_id) checkSession(access, this.currentPopup.session_id);
      const state = { ...this.currentPopup, access: describeAccess(this.db, access) };
      if (query.duplicates === "true" && state.proposals.length) {
        state.duplicates = readSnapshot(() => reviewDuplicates(this.db, state.proposals));
      }
      return state;
    }

    if (method === "POST" && pathname === "/v1/popup/preview") {
      const { accepted_proposals, cursor } = input;
      if (!Array.isArray(accepted_proposals)) throw new Error("accepted_proposals 必须是数组");
      return this.db.executeBatchOps(this.db.proposalOps(accepted_proposals), true, { cursor }, false, true);
    }

    if (method === "POST" && pathname === "/v1/popup") {
      const body = input;
      const notes = body.task_notes === undefined ? {} : body.task_notes;
      if (!notes || Array.isArray(notes) || typeof notes !== "object" || Object.values(notes).some((value) => typeof value !== "string")) {
        throw new Error("task_notes 需要以任务 ID 为键、纯文本为值的对象");
      }
      const proposals = Array.isArray(body.proposals)
        ? body.proposals.map((p, idx) => ({
            id: p.id || `p-${idx + 1}`,
            action: proposalAction(p),
            task_id: p.task_id ?? null,
            title: p.title ?? "",
            description: p.description ?? null,
            quadrant: [1, 2, 3, 4].includes(Number(p.quadrant)) ? Number(p.quadrant) : null,
            priority: p.priority ?? null,
            importance_score: p.importance_score ?? null,
            urgency_score: p.urgency_score ?? null,
            due_at: p.due_at,
            recurrence: p.recurrence,
            status: p.status,
            group_id: p.group_id,
            archived: p.archived,
            note: p.note,
            origin_id: p.origin_id,
            origin_updated_at: p.origin_updated_at,
            target_id: p.target_id,
            target_updated_at: p.target_updated_at,
            expected_updated_at: p.expected_updated_at,
            ref: p.ref,
            parent_id: p.parent_id,
            depends_on_ids: p.depends_on_ids,
            related_ids: p.related_ids,
            done: p.done ?? null,
            reason: p.reason ?? "",
          }))
        : [];
      const mode = body.mode || (proposals.length ? "review" : "board");
      if (access.limited) {
        if (proposals.length) checkOps(this.db, access, this.db.proposalOps(proposals), true);
        checkIds(this.db, access, [...(body.task_ids ?? []), ...Object.keys(notes)].map(Number));
      }
      const sessionId = access.limited ? access.prefix + crypto.randomUUID() : body.session_id?.trim() || freshSession(this.db);
      if (this.db.stmt("SELECT 1 FROM agent_reviews WHERE session_id=?").get(sessionId))
        throw new Error("REVIEW_CONFLICT 该审核已有记录，请查询原会话");
      this.approvalToken = access.limited ? crypto.randomBytes(32).toString("hex") : null;
      this.currentPopup = {
        access: describeAccess(this.db, access),
        session_id: sessionId,
        mode,
        title:
          body.title?.trim() ||
          (mode === "review"
            ? "确认 Agent 提议的任务"
            : mode === "pick"
              ? "选择任务发给 Agent"
              : "四象限 · Agent 迷你窗"),
        message: body.message ?? "",
        quadrant: [1, 2, 3, 4].includes(Number(body.quadrant)) ? Number(body.quadrant) : null,
        task_notes: notes,
        task_ids: Array.isArray(body.task_ids) ? body.task_ids.map(Number).filter(Number.isFinite) : [],
        include_done: Boolean(body.include_done),
        proposals,
        always_on_top: body.always_on_top ?? true,
        waiting: Boolean(body.wait),
        created_at: Date.now(),
      };

      // The launch URL contains a credential. Keep it out of
      // ordinary responses, which may be copied into chat or terminal logs.
      const launch = body.no_browser
        ? { launched: false, launcher: null }
        : launchBrowserPopup(this.popupUrl(), { width: body.width, height: body.height });

      if (!body.wait) {
        return {
          session_id: sessionId,
          status: "opened",
          window_launched: launch.launched,
          launcher: launch.launcher,
          payload: this.currentPopup,
        };
      }

      const timeoutMs = Math.max(
        1_000,
        Math.min(MAX_WAIT_MS, Number(body.timeout_ms) || DEFAULT_WAIT_MS),
      );
      const submission = await this.waitForSession(sessionId, timeoutMs);
      if (submission) {
        return sessionReply(sessionId);
      }
      return {
        session_id: sessionId,
        status: "timeout",
        message: "等待用户交互超时，小窗口仍保持打开；可稍后查询会话结果",
      };
    }

    if (method === "POST" && pathname === "/v1/popup/submit") {
      const body = input;
      const decision = commitReview(this,body,Boolean(browser));
      const submission = access.restricted
        ? readSnapshot(() => restrictReply(this.db, access, { result: decision.submission }).result)
        : decision.submission;
      if (decision.replay) return submission;
      const action=submission.action;
      this.recordSubmission(submission);

      const eventKind =
        action === "cancelled"
          ? "popup_cancelled"
          : action === "message"
            ? "user_message"
            : "popup_submitted";
      this.pushEvent(eventKind, submission);
      return submission;
    }

    if (method === "POST" && pathname === "/v1/popup/close") {
      const {session_id, waiting, proposals} = this.currentPopup;
      if (session_id && (waiting || proposals.length) && sessionReply(session_id).status === "pending") {
        const {submission:sub}=commitReview(this,{session_id,action:"cancelled"});
        this.recordSubmission(sub);
        this.pushEvent("popup_cancelled", sub);
      }
      return { ok: true };
    }

    if (method === "GET" && pathname === "/v1/events") {
      const since = Number(query.since_seq) || 0;
      const events = this.events.filter((ev) => ev.seq > since);
      const latestSeq = events.length ? events[events.length - 1].seq : since;
      return { latest_seq: latestSeq, events };
    }

    if (method === "GET" && pathname.startsWith("/v1/popup/session/")) {
      const sessionId = pathname.slice("/v1/popup/session/".length);
      const wait = ["1", "true", "yes"].includes(String(query.wait || "").toLowerCase());
      const result=sessionReply(sessionId);
      if (result.status!=="pending" || !wait) return result;
      const timeoutMs = Math.max(1_000, Math.min(MAX_WAIT_MS, Number(query.timeout_ms) || 30_000));
      await this.waitForSession(sessionId,timeoutMs);
      return sessionReply(sessionId);
    }

    if (pathname.startsWith("/v1/tasks/")) {
      const rest = pathname.slice("/v1/tasks/".length);
      if (method === "GET" && rest.endsWith("/events")) {
        const id = Number(rest.slice(0, -"/events".length));
        if (!Number.isInteger(id)) throw new Error("无效的任务 id");
        const limit = query.limit ? Number(query.limit) : 50;
        const events = readSnapshot(() => this.db.getTaskEvents(id, limit));
        return { task_id: id, count: events.length, events };
      }
      if (method === "POST" && rest.endsWith("/toggle")) {
        const id = Number(rest.slice(0, -"/toggle".length));
        const { task, next_task } = writeDirect(() => this.db.toggleDoneWithNext(id, true));
        return { ok: true, task, next_task };
      }
      const id = Number(rest);
      if (Number.isInteger(id)) {
        if (method === "GET") {
          const task = readSnapshot(() => this.db.getTask(id));
          if (!task) {
            const err = new Error("任务不存在");
            err.statusCode = 404;
            throw err;
          }
          return { task };
        }
        if (method === "PATCH" || method === "PUT") {
          const patch = input;
          const { task, next_task } = writeDirect(() => this.db.patchTaskWithNext(id, patch, true));
          return { task, next_task };
        }
        if (method === "DELETE") {
          writeDirect(() => this.db.deleteTask(id));
          return { ok: true, deleted_id: id };
        }
      }
    }

    const err = new Error(`未知接口: ${method} ${pathname}`);
    err.statusCode = 404;
    throw err;
  }
}
