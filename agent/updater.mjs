import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const RELEASE_REPO = "BevalZ/Eisenhower-matrix";
export const RELEASE_API_URL = `https://api.github.com/repos/${RELEASE_REPO}/releases/latest`;
export const RELEASE_PAGE_URL = `https://github.com/${RELEASE_REPO}/releases/latest`;

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PKG_PATH = path.resolve(__dirname, "..", "package.json");

export function getCurrentVersion() {
  if (process.env.EISENHOWER_VERSION?.trim()) {
    return process.env.EISENHOWER_VERSION.trim();
  }
  try {
    const pkg = JSON.parse(fs.readFileSync(PKG_PATH, "utf8"));
    if (typeof pkg.version === "string" && pkg.version.trim()) {
      return pkg.version.trim();
    }
  } catch {
    /* fallback */
  }
  return "3.4.4";
}

export function parseSemver(raw) {
  const cleaned = String(raw || "").trim().replace(/^v/i, "");
  const [core, pre = ""] = cleaned.split("-", 2);
  const parts = core.split(".").map((n) => Number.parseInt(n, 10));
  if (parts.length === 0 || parts.some((n) => !Number.isFinite(n) || n < 0)) {
    return null;
  }
  return {
    major: parts[0] ?? 0,
    minor: parts[1] ?? 0,
    patch: parts[2] ?? 0,
    pre,
  };
}

export function isNewerVersion(latest, current) {
  const a = parseSemver(latest);
  const b = parseSemver(current);
  if (!a || !b) return false;
  if (a.major !== b.major) return a.major > b.major;
  if (a.minor !== b.minor) return a.minor > b.minor;
  if (a.patch !== b.patch) return a.patch > b.patch;
  // A stable release (no prerelease tag) is newer than a prerelease of the same tuple.
  if (!a.pre && b.pre) return true;
  if (a.pre && !b.pre) return false;
  return a.pre > b.pre;
}

export function pickPlatformAsset(assets, platform = process.platform, arch = process.arch) {
  if (!Array.isArray(assets) || assets.length === 0) return null;
  const list = assets
    .filter((a) => typeof a?.name === "string" && typeof a?.browser_download_url === "string")
    .map((a) => ({
      name: a.name,
      lower: a.name.toLowerCase(),
      url: a.browser_download_url,
    }));

  const find = (pred) => list.find(pred) ?? null;

  if (platform === "win32") {
    return (
      find((a) => a.lower.endsWith("-setup.exe")) ||
      find((a) => a.lower.includes("portable") && a.lower.endsWith(".exe")) ||
      find((a) => a.lower.endsWith(".exe"))
    );
  }
  if (platform === "darwin") {
    const isArm = arch === "arm64";
    return (
      find((a) => a.lower.endsWith(".dmg") && (isArm ? a.lower.includes("aarch64") || a.lower.includes("arm64") : a.lower.includes("x64") || a.lower.includes("x86_64"))) ||
      find((a) => a.lower.endsWith(".dmg"))
    );
  }
  if (platform === "android") {
    return (
      find((a) => a.lower.endsWith("-release.apk")) ||
      find((a) => a.lower.endsWith(".apk"))
    );
  }
  return (
    find((a) => a.lower.endsWith(".appimage")) ||
    find((a) => a.lower.endsWith(".deb"))
  );
}

export function extractTagFromReleaseUrl(url) {
  const marker = "/releases/tag/";
  const idx = String(url || "").indexOf(marker);
  if (idx < 0) return "";
  const rest = String(url).slice(idx + marker.length);
  return rest.split(/[?#]/, 1)[0].trim();
}

export async function fetchLatestRelease({
  apiUrl = RELEASE_API_URL,
  pageUrl = RELEASE_PAGE_URL,
  currentVersion = getCurrentVersion(),
  timeoutMs = 10_000,
  fetchImpl = globalThis.fetch,
} = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(apiUrl, {
      headers: {
        Accept: "application/vnd.github+json",
        "User-Agent": `Eisenhower-Matrix/${currentVersion}`,
      },
      signal: controller.signal,
    });
    if (!res.ok) {
      if (res.status === 403 || res.status === 429) {
        const fallback = await fetchImpl(pageUrl, {
          redirect: "manual",
          headers: { "User-Agent": `Eisenhower-Matrix/${currentVersion}` },
          signal: controller.signal,
        });
        const loc = fallback.headers?.get?.("location") || "";
        const tag = extractTagFromReleaseUrl(loc);
        if (tag) {
          const latestVersion = tag.replace(/^v/i, "");
          return {
            current_version: currentVersion,
            latest_version: latestVersion,
            has_update: isNewerVersion(latestVersion, currentVersion),
            release_url: loc,
            download_url: loc,
            asset_name: "",
            notes: "",
            published_at: "",
            checked_at: Date.now(),
            source_url: pageUrl,
          };
        }
      }
      throw new Error(`检查更新失败：发布服务器返回 HTTP ${res.status}`);
    }
    const data = await res.json();
    const tag = String(data.tag_name || "").trim();
    const latestVersion = tag.replace(/^v/i, "");
    if (!latestVersion) {
      throw new Error("发布响应缺少版本号");
    }
    const asset = pickPlatformAsset(data.assets);
    const releaseUrl = String(data.html_url || pageUrl);
    const notes = String(data.body || "").trim().slice(0, 4000);
    return {
      current_version: currentVersion,
      latest_version: latestVersion,
      has_update: isNewerVersion(latestVersion, currentVersion),
      release_url: releaseUrl,
      download_url: asset?.url || releaseUrl,
      asset_name: asset?.name || "",
      notes,
      published_at: String(data.published_at || ""),
      checked_at: Date.now(),
      source_url: apiUrl,
    };
  } finally {
    clearTimeout(timer);
  }
}

export function savePendingUpdateToDb(db, info) {
  if (!db?.conn) return;
  if (info.has_update) {
    db.conn
      .prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('update_pending_json', ?)")
      .run(JSON.stringify(info));
  } else {
    db.conn.prepare("DELETE FROM settings WHERE key = 'update_pending_json'").run();
  }
}
