import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { bindAgentTargets, getBindingStatus } from "./bind.mjs";
import { getDataDir } from "./paths.mjs";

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
    /* A packaged Agent is installed without the source checkout. */
  }
  try {
    // Desktop bundles use a SHA-256 digest, older bundles a numeric revision.
    const marker = fs.readFileSync(path.join(__dirname, ".bundle-version"), "utf8").trim();
    const version = marker.replace(/-agent-(?:\d+|[0-9a-f]{64})$/, "");
    if (/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(version)) return version;
  } catch {
    /* Older standalone copies may have no version marker. */
  }
  return "3.5.3";
}

export function computeSha256(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex").toLowerCase();
}

export function parseSha256Sums(text) {
  const map = new Map();
  for (const rawLine of String(text || "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const match = /^([0-9a-fA-F]{64})\s+\*?(.+)$/.exec(line);
    if (!match) continue;
    const hash = match[1].toLowerCase();
    const rawFile = match[2].trim().replace(/\\/g, "/");
    const name = path.posix.basename(rawFile);
    if (name) {
      map.set(name, hash);
    }
  }
  return map;
}

function lookupSha256(sums, fileName) {
  if (!sums || sums.size === 0 || !fileName) return "";
  const candidates = new Set([fileName]);
  let decoded = fileName;
  try {
    decoded = decodeURIComponent(fileName);
    candidates.add(decoded);
  } catch {
    /* keep raw */
  }
  candidates.add(fileName.replace(/\s+/g, "."));
  candidates.add(decoded.replace(/\s+/g, "."));

  for (const cand of candidates) {
    if (sums.has(cand)) return sums.get(cand);
  }
  // GitHub Release uploads replace spaces with dots, while local SHA256SUMS.txt
  // may record the original spaced filename (or vice versa).
  const dotted = decoded.replace(/\s+/g, ".");
  for (const [key, hash] of sums.entries()) {
    if (key.replace(/\s+/g, ".") === dotted) {
      return hash;
    }
  }
  return "";
}

function makeTempSiblingPath(targetPath) {
  const dir = path.dirname(targetPath);
  const base = path.basename(targetPath);
  return path.join(dir, `.${base}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`);
}

function atomicWriteBuffer(targetPath, buf, mode) {
  const tmpPath = makeTempSiblingPath(targetPath);
  try {
    fs.writeFileSync(tmpPath, buf);
    if (typeof mode === "number") {
      fs.chmodSync(tmpPath, mode);
    }
    fs.renameSync(tmpPath, targetPath);
  } catch (err) {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      /* ignore cleanup error */
    }
    throw err;
  }
}

function atomicCopyFile(srcPath, targetPath, mode) {
  const tmpPath = makeTempSiblingPath(targetPath);
  try {
    fs.copyFileSync(srcPath, tmpPath);
    if (typeof mode === "number") {
      fs.chmodSync(tmpPath, mode);
    }
    fs.renameSync(tmpPath, targetPath);
  } catch (err) {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      /* ignore cleanup error */
    }
    throw err;
  }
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

export function parseExpandedAssetsHtml(html, repo = RELEASE_REPO) {
  const text = String(html || "");
  const escapedRepo = repo.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`href="(/${escapedRepo}/releases/download/[^"<>\\s]+)"`, "g");
  const seen = new Set();
  const assets = [];
  let match;
  while ((match = re.exec(text)) !== null) {
    const rel = match[1];
    if (seen.has(rel)) continue;
    seen.add(rel);
    const rawName = rel.split("/").pop() || "";
    let name = rawName;
    try {
      name = decodeURIComponent(rawName);
    } catch {
      /* keep raw */
    }
    if (!name) continue;
    assets.push({
      name,
      browser_download_url: `https://github.com${rel}`,
      size: 0,
    });
  }
  return assets;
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
          let fallbackAssets = [];
          try {
            const expandedUrl = `https://github.com/${RELEASE_REPO}/releases/expanded_assets/${encodeURIComponent(tag)}`;
            const expRes = await fetchImpl(expandedUrl, {
              headers: { "User-Agent": `Eisenhower-Matrix/${currentVersion}` },
              signal: controller.signal,
            });
            if (expRes.ok) {
              fallbackAssets = parseExpandedAssetsHtml(await expRes.text());
            }
          } catch {
            /* ignore fallback asset scrape errors */
          }
          const asset = pickPlatformAsset(fallbackAssets, platform, arch, { prefer });
          return {
            current_version: currentVersion,
            latest_version: latestVersion,
            has_update: isNewerVersion(latestVersion, currentVersion),
            release_url: loc,
            download_url: asset?.url || loc,
            asset_name: asset?.name || "",
            assets: fallbackAssets.map((a) => ({
              name: a.name,
              url: a.browser_download_url,
              size: a.size ?? 0,
            })),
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
  requireChecksum = false,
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
  const actualSha256 = computeSha256(buf);

  let verified = false;
  let expectedSha256 = "";

  const checksumAsset = Array.isArray(release.assets)
    ? release.assets.find(
        (a) =>
          typeof a?.name === "string" &&
          path.basename(a.name).toLowerCase() === "sha256sums.txt" &&
          typeof (a.url || a.browser_download_url) === "string",
      )
    : null;

  if (checksumAsset) {
    const checksumUrl = checksumAsset.url || checksumAsset.browser_download_url;
    let sumText = "";
    let fetchError = "";
    try {
      const sumRes = await fetchImpl(checksumUrl, {
        headers: { "User-Agent": `Eisenhower-Matrix/${release.current_version}` },
        redirect: "follow",
      });
      if (!sumRes.ok) {
        fetchError = `HTTP ${sumRes.status}`;
      } else {
        sumText = await sumRes.text();
      }
    } catch (err) {
      fetchError = err?.message || String(err);
    }

    if (fetchError) {
      if (requireChecksum) {
        throw new Error(
          `拉取 SHA256 校验清单（${checksumAsset.name}）失败（${fetchError}），已中止写入 ${safeName}`,
        );
      }
      verified = false;
    } else {
      const sums = parseSha256Sums(sumText);
      const expected = lookupSha256(sums, safeName);
      if (expected) {
        if (expected === actualSha256) {
          verified = true;
          expectedSha256 = expected;
        } else {
          throw new Error(
            `安装包 SHA256 校验失败（${safeName}）：预期 ${expected.slice(0, 12)}...，实际 ${actualSha256.slice(0, 12)}...，已中止写入`,
          );
        }
      } else if (requireChecksum) {
        throw new Error(
          `校验清单 ${checksumAsset.name} 中未包含 ${safeName} 的 SHA256 摘要，已中止写入`,
        );
      } else {
        verified = false;
      }
    }
  } else if (requireChecksum) {
    throw new Error(
      `最新 Release (v${release.latest_version}) 未提供 SHA256SUMS.txt 校验清单，已中止写入 ${safeName}`,
    );
  }

  const mode = platform === "linux" && safeName.toLowerCase().endsWith(".appimage") ? 0o755 : undefined;
  atomicWriteBuffer(outPath, buf, mode);

  return {
    ok: true,
    target,
    version: release.latest_version,
    asset_name: safeName,
    download_url: release.download_url,
    saved_path: outPath,
    bytes: buf.length,
    sha256: actualSha256,
    verified,
    ...(expectedSha256 ? { expected_sha256: expectedSha256 } : {}),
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

function runCmd(cmd, args, cwd) {
  const res = spawnSync(cmd, args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  return {
    ok: res.status === 0,
    status: res.status,
    stdout: (res.stdout || "").trim(),
    stderr: (res.stderr || "").trim(),
    error: res.error ? res.error.message : "",
  };
}

function defaultInstallDir(platform = process.platform, homeDir = os.homedir(), env = process.env) {
  if (platform === "win32") {
    const base = env.LOCALAPPDATA || path.join(homeDir, "AppData", "Local");
    return path.join(base, "EisenhowerMatrix");
  }
  return path.join(homeDir, ".local", "bin");
}

/**
 * 终端一键原地升级：
 * 1. 若在 Git 仓库中，拉取最新 main 代码并在需要时重新构建前端；
 * 2. 依据当前终端 OS/架构从官方 GitHub Releases 拉取最新桌面端安装包；
 *    - Linux AppImage 自动安装到 ~/.local/bin/eisenhower-matrix（可执行）
 *    - Windows portable.exe 自动放到 %LOCALAPPDATA%\EisenhowerMatrix\eisenhower-matrix.exe
 * 3. 自动重新同步已绑定的 MCP 与 Skill（写入最新的可执行路径 EISENHOWER_APP_BIN）。
 */
export async function upgradeInstallation({
  repoRoot = path.resolve(__dirname, ".."),
  destDir,
  installDir,
  platform = process.platform,
  arch = process.arch,
  prefer = "",
  requireChecksum = false,
  skipGit = false,
  skipBuild = false,
  skipApp = false,
  skipBind = false,
  bindAll = false,
  homeDir = os.homedir(),
  env = process.env,
  fetchImpl = globalThis.fetch,
} = {}) {
  const fromVersion = getCurrentVersion();
  const target = detectTerminalTarget(platform, arch, env);
  const report = {
    ok: true,
    from_version: fromVersion,
    to_version: fromVersion,
    target,
    git: { status: "skipped" },
    build: { status: "skipped" },
    app: { status: "skipped" },
    bindings: { status: "skipped" },
    installed_bin: "",
    next_steps: [],
  };

  // 1. Pull latest repo code if inside a git checkout.
  const isGitRepo = fs.existsSync(path.join(repoRoot, ".git"));
  if (!skipGit && isGitRepo) {
    const dirty = runCmd("git", ["status", "--porcelain"], repoRoot);
    if (dirty.ok && dirty.stdout) {
      report.git = {
        status: "skipped_dirty",
        message: "工作区有未提交改动，已跳过 git pull（可提交或暂存后重试）",
      };
    } else {
      const fetchRes = runCmd("git", ["fetch", "origin", "main", "--tags"], repoRoot);
      const branchRes = runCmd("git", ["rev-parse", "--abbrev-ref", "HEAD"], repoRoot);
      const branch = branchRes.ok && branchRes.stdout ? branchRes.stdout : "main";
      const pullRes =
        branch === "main"
          ? runCmd("git", ["pull", "--ff-only", "origin", "main"], repoRoot)
          : runCmd("git", ["pull", "--ff-only"], repoRoot);
      if (fetchRes.ok && pullRes.ok) {
        report.git = {
          status: "updated",
          branch,
          output: pullRes.stdout,
        };
      } else {
        report.git = {
          status: "warning",
          branch,
          message: pullRes.stderr || fetchRes.stderr || pullRes.error || "git pull 未能完成",
        };
      }
    }
  }

  // 2. Build frontend bundle if in source checkout with package.json.
  const hasPkg = fs.existsSync(path.join(repoRoot, "package.json"));
  if (!skipBuild && hasPkg) {
    const npmCmd = platform === "win32" ? "npm.cmd" : "npm";
    const needInstall = !fs.existsSync(path.join(repoRoot, "node_modules"));
    if (needInstall) {
      const inst = runCmd(npmCmd, ["install"], repoRoot);
      if (!inst.ok) {
        report.build = { status: "failed", step: "npm install", message: inst.stderr || inst.error };
      }
    }
    if (report.build.status !== "failed") {
      const buildRes = runCmd(npmCmd, ["run", "build"], repoRoot);
      if (buildRes.ok) {
        report.build = { status: "built" };
      } else {
        report.build = { status: "failed", step: "npm run build", message: buildRes.stderr || buildRes.error };
      }
    }
  }

  report.to_version = getCurrentVersion();

  // 3. Download latest platform desktop package from GitHub Releases.
  if (!skipApp) {
    const downloadDir = path.resolve(
      destDir || path.join(getDataDir(), "downloads"),
    );
    try {
      const dl = await downloadPlatformPackage({
        destDir: downloadDir,
        platform,
        arch,
        prefer,
        requireChecksum,
        fetchImpl,
      });
      report.to_version = dl.version || report.to_version;
      report.app = {
        status: "downloaded",
        version: dl.version,
        asset_name: dl.asset_name,
        saved_path: dl.saved_path,
        bytes: dl.bytes,
        sha256: dl.sha256,
        verified: dl.verified,
        download_url: dl.download_url,
      };

      const binDir = path.resolve(installDir || defaultInstallDir(platform, homeDir, env));
      const lower = dl.asset_name.toLowerCase();
      if (platform === "linux" && lower.endsWith(".appimage")) {
        fs.mkdirSync(binDir, { recursive: true });
        const installedPath = path.join(binDir, "eisenhower-matrix");
        atomicCopyFile(dl.saved_path, installedPath, 0o755);
        report.installed_bin = installedPath;
        report.app.status = "installed";
        report.app.installed_path = installedPath;
        report.next_steps.push(`Linux 客户端已就绪：直接运行 ${installedPath}`);
      } else if (platform === "linux" && lower.endsWith(".deb")) {
        report.next_steps.push(`安装 .deb：sudo dpkg -i "${dl.saved_path}"`);
      } else if (platform === "win32" && lower.includes("portable") && lower.endsWith(".exe")) {
        fs.mkdirSync(binDir, { recursive: true });
        const installedPath = path.join(binDir, "eisenhower-matrix.exe");
        atomicCopyFile(dl.saved_path, installedPath);
        report.installed_bin = installedPath;
        report.app.status = "installed";
        report.app.installed_path = installedPath;
        report.next_steps.push(`Windows 便携版已就绪：${installedPath}`);
      } else if (platform === "win32") {
        report.next_steps.push(`运行安装程序完成桌面端升级：${dl.saved_path}`);
      } else if (platform === "darwin" && lower.endsWith(".dmg")) {
        report.next_steps.push(
          `挂载镜像并替换应用：hdiutil attach "${dl.saved_path}" 后将 Eisenhower Matrix.app 拖入 /Applications`,
        );
      }
    } catch (err) {
      report.app = {
        status: "warning",
        message: err.message || String(err),
      };
    }
  }

  // 4. Refresh MCP & Skill bindings so updated tools and SKILL.md take effect.
  if (!skipBind) {
    try {
      const currentStatus = getBindingStatus({ homeDir, platform, env });
      const existingBound = currentStatus.targets.filter((t) => t.bound).map((t) => t.id);
      const targetsToRefresh = bindAll || existingBound.length === 0 ? ["all"] : existingBound;
      const refreshed = [];
      for (const t of targetsToRefresh) {
        const res = bindAgentTargets(t, {
          homeDir,
          platform,
          env,
          appBin: report.installed_bin || env.EISENHOWER_APP_BIN || undefined,
        });
        refreshed.push(...res.results);
      }
      report.bindings = {
        status: "synced",
        count: refreshed.length,
        targets: refreshed.map((r) => r.id),
      };
      report.next_steps.push("重启一次正在使用的 Agent 客户端（Claude Code / Cursor / Claude Desktop）即可加载新版本 MCP 工具与 Skill");
    } catch (err) {
      report.bindings = {
        status: "warning",
        message: err.message || String(err),
      };
    }
  }

  return report;
}
