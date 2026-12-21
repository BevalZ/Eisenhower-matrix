import { spawn } from "node:child_process";
import fs from "node:fs";
import { getDbPath, getDiscoveryPath } from "./paths.mjs";
import { StandaloneAgentServer } from "./standalone-server.mjs";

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
      throw new Error(typeof data.error === "string" ? data.error : `HTTP ${res.status}`);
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
  constructor({ dbPath = getDbPath(), preferStandalone = false } = {}) {
    this.dbPath = dbPath;
    this.preferStandalone = preferStandalone || Boolean(process.env.EISENHOWER_DB_PATH?.trim());
    this.endpoint = null;
    this.standalone = null;
  }

  async ensureConnected({ launchDesktopIfConfigured = false } = {}) {
    // 1. Reuse live endpoint if still healthy.
    if (this.endpoint) {
      const ok = await probeBridge(this.endpoint.url, this.endpoint.token);
      if (ok) return this.endpoint;
      this.endpoint = null;
    }

    if (!this.preferStandalone) {
      // 2. Explicit env override.
      const envUrl = process.env.EISENHOWER_BRIDGE_URL?.trim();
      const envToken = process.env.EISENHOWER_AGENT_TOKEN?.trim() || "";
      if (envUrl) {
        const ok = await probeBridge(envUrl, envToken);
        if (ok) {
          this.endpoint = { url: envUrl.replace(/\/+$/, ""), token: envToken, mode: ok.mode || "remote" };
          return this.endpoint;
        }
      }

      // 3. Running Tauri app via discovery file.
      const disc = readDiscovery();
      if (disc) {
        const ok = await probeBridge(disc.url, disc.token);
        if (ok) {
          this.endpoint = { url: disc.url.replace(/\/+$/, ""), token: disc.token, mode: ok.mode || "tauri" };
          return this.endpoint;
        }
      }

      // 4. Optional desktop auto-launch when configured.
      if (launchDesktopIfConfigured) {
        const launched = await tryLaunchDesktopApp();
        if (launched) {
          this.endpoint = launched;
          return this.endpoint;
        }
      }
    }

    // 5. Built-in standalone Bridge + SQLite (shares the exact same tasks.db).
    if (!this.standalone) {
      this.standalone = new StandaloneAgentServer({ dbPath: this.dbPath, port: 0 });
      await this.standalone.start();
    }
    this.endpoint = {
      url: this.standalone.url,
      token: this.standalone.token,
      mode: "standalone",
    };
    return this.endpoint;
  }

  async call(path, { method = "GET", body, timeoutMs = 20_000, launchDesktop = false } = {}) {
    const ep = await this.ensureConnected({ launchDesktopIfConfigured: launchDesktop });
    return await fetchJson(`${ep.url}${path}`, ep.token, { method, body, timeoutMs });
  }

  async close() {
    if (this.standalone) {
      await this.standalone.stop();
      this.standalone = null;
    }
    this.endpoint = null;
  }
}
