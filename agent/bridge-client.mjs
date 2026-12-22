import { spawn } from "node:child_process";
import fs from "node:fs";
import { getDbPath, getDiscoveryPath } from "./paths.mjs";
import { StandaloneAgentServer } from "./standalone-server.mjs";

const ENDPOINT_VERIFY_TTL_MS = 30_000;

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
    const data = text ? JSON.parse(text) : {};
    if (!res.ok) {
      const err = new Error(typeof data.error === "string" ? data.error : `HTTP ${res.status}`);
      err.isHttpError = true;
      err.status = res.status;
      throw err;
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
      if (ok) return { url: disc.url, token: disc.token, mode: ok.mode || "tauri" };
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
          this.endpoint = { url: envUrl.replace(/\/+$/, ""), token: envToken, mode: ok.mode || "remote" };
          this.endpointVerifiedAt = Date.now();
          return this.endpoint;
        }
      }

      // 3. Running Tauri app via discovery file.
      const disc = readDiscovery();
      if (disc) {
        const ok = await probeBridge(disc.url, disc.token);
        if (ok) {
          this.endpoint = { url: disc.url.replace(/\/+$/, ""), token: disc.token, mode: ok.mode || "tauri" };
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
    };
    this.endpointVerifiedAt = Date.now();
    return this.endpoint;
  }

  async call(path, { method = "GET", body, timeoutMs = 20_000, launchDesktop = false } = {}) {
    const prevEndpoint = this.endpoint;
    const prevVerifiedAt = this.endpointVerifiedAt;
    const ep = await this.ensureConnected({ launchDesktopIfConfigured: launchDesktop });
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
