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

export function pickPlatformAsset(
  assets,
  platform = process.platform,
  arch = process.arch,
  { prefer = "" } = {},
) {
  if (!Array.isArray(assets) || assets.length === 0) return null;
  const list = assets
    .filter((a) => typeof a?.name === "string" && typeof a?.browser_download_url === "string")
    .map((a) => ({
      name: a.name,
      lower: a.name.toLowerCase(),
      url: a.browser_download_url,
    }));

  const find = (pred) => list.find(pred) ?? null;
  const pref = String(prefer || "").toLowerCase();

  if (platform === "win32") {
    if (pref === "portable") {
      return (
        find((a) => a.lower.includes("portable") && a.lower.endsWith(".exe")) ||
        find((a) => a.lower.endsWith("-setup.exe")) ||
        find((a) => a.lower.endsWith(".exe"))
      );
    }
    return (
      find((a) => a.lower.endsWith("-setup.exe")) ||
      find((a) => a.lower.includes("portable") && a.lower.endsWith(".exe")) ||
      find((a) => a.lower.endsWith(".exe"))
    );
  }
  if (platform === "darwin") {
    const isArm = arch === "arm64" || arch === "aarch64";
    return (
      find(
        (a) =>
          a.lower.endsWith(".dmg") &&
          (isArm
            ? a.lower.includes("aarch64") || a.lower.includes("arm64")
            : a.lower.includes("x64") || a.lower.includes("x86_64")),
      ) || find((a) => a.lower.endsWith(".dmg"))
    );
  }
  if (platform === "android") {
    return (
      find((a) => a.lower.endsWith("-release.apk")) ||
      find((a) => a.lower.endsWith(".apk"))
    );
  }
  if (pref === "deb") {
    return (
      find((a) => a.lower.endsWith(".deb")) ||
      find((a) => a.lower.endsWith(".appimage"))
    );
  }
  return (
    find((a) => a.lower.endsWith(".appimage")) ||
    find((a) => a.lower.endsWith(".deb"))
  );
}

export function detectTerminalTarget(
  platform = process.platform,
  arch = process.arch,
  env = process.env,
) {
  const normalizedPlatform =
    platform === "darwin" ? "macos" : platform === "win32" ? "windows" : platform;
  const normalizedArch = arch === "aarch64" ? "arm64" : arch;
  const isWsl = platform === "linux" && Boolean(env.WSL_DISTRO_NAME || env.WSL_INTEROP);
  const shell = env.SHELL || (env.PSModulePath ? "powershell" : env.ComSpec || "unknown");

  let recommendedFormat = "AppImage";
  let installHint = "chmod +x <file>.AppImage 并直接运行，或使用 sudo dpkg -i 安装 .deb";
  if (platform === "win32") {
    recommendedFormat = "setup.exe / portable.exe";
    installHint = "运行 -setup.exe 安装，或使用 --prefer portable 拉取免安装便携版 .exe";
  } else if (platform === "darwin") {
    recommendedFormat = `dmg (${normalizedArch === "arm64" ? "Apple Silicon / aarch64" : "Intel / x86_64"})`;
    installHint = "hdiutil attach <file>.dmg 后将 Eisenhower Matrix.app 拖入 /Applications";
  } else if (isWsl) {
    recommendedFormat = "Windows setup.exe/portable.exe（WSL 环境）";
    installHint = "当前处于 WSL，可加 --platform windows 拉取 Windows 客户端，或直接运行 Linux AppImage";
  }

  return {
    platform,
    os: normalizedPlatform,
    arch: normalizedArch,
    is_wsl: isWsl,
    shell,
    recommended_format: recommendedFormat,
    install_hint: installHint,
  };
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
  platform = process.platform,
  arch = process.arch,
  prefer = "",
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
            assets: [],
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
    const asset = pickPlatformAsset(data.assets, platform, arch, { prefer });
    const releaseUrl = String(data.html_url || pageUrl);
    const notes = String(data.body || "").trim().slice(0, 4000);
    return {
      current_version: currentVersion,
      latest_version: latestVersion,
      has_update: isNewerVersion(latestVersion, currentVersion),
      release_url: releaseUrl,
      download_url: asset?.url || releaseUrl,
      asset_name: asset?.name || "",
      assets: Array.isArray(data.assets)
        ? data.assets
            .filter((a) => typeof a?.name === "string" && typeof a?.browser_download_url === "string")
            .map((a) => ({ name: a.name, url: a.browser_download_url, size: a.size ?? 0 }))
        : [],
      notes,
      published_at: String(data.published_at || ""),
      checked_at: Date.now(),
      source_url: apiUrl,
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function downloadPlatformPackage({
  destDir,
  platform = process.platform,
  arch = process.arch,
  prefer = "",
  apiUrl = RELEASE_API_URL,
  pageUrl = RELEASE_PAGE_URL,
  fetchImpl = globalThis.fetch,
} = {}) {
  const target = detectTerminalTarget(platform, arch);
  const release = await fetchLatestRelease({
    apiUrl,
    pageUrl,
    platform,
    arch,
    prefer,
    fetchImpl,
  });

  if (!release.asset_name || !release.download_url || release.download_url === release.release_url) {
    throw new Error(
      `最新 Release (v${release.latest_version}) 中未找到匹配 ${target.os}/${target.arch} 的安装包，请前往发布页手动下载：${release.release_url}`,
    );
  }

  const outDir = path.resolve(destDir || path.join(process.cwd(), "downloads"));
  fs.mkdirSync(outDir, { recursive: true });
  const safeName = path.basename(release.asset_name);
  const outPath = path.join(outDir, safeName);

  const res = await fetchImpl(release.download_url, {
    headers: { "User-Agent": `Eisenhower-Matrix/${release.current_version}` },
    redirect: "follow",
  });
  if (!res.ok) {
    throw new Error(`下载安装包失败（HTTP ${res.status}）：${release.download_url}`);
  }
  const buf = Buffer.from(await res.arrayBuffer());
  fs.writeFileSync(outPath, buf);
  if (platform === "linux" && safeName.toLowerCase().endsWith(".appimage")) {
    fs.chmodSync(outPath, 0o755);
  }

  return {
    ok: true,
    target,
    version: release.latest_version,
    asset_name: safeName,
    download_url: release.download_url,
    saved_path: outPath,
    bytes: buf.length,
    install_hint: target.install_hint,
  };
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
