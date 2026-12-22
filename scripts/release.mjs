#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_REPO_ROOT = path.resolve(__dirname, "..");

const SEMVER_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;

const TARGET_CRATE_NAME = "eisenhower-matrix";

/**
 * 校验并规范化版本号（支持 3.5.4 或 v3.5.4，合法 semver：X.Y.Z 或 X.Y.Z-pre）。
 */
export function normalizeVersion(raw) {
  const cleaned = String(raw ?? "").trim().replace(/^v/i, "");
  if (!SEMVER_RE.test(cleaned)) {
    throw new Error(
      `版本号格式不合法："${raw}"。请提供合法 semver（如 3.5.4、v3.5.4 或 3.5.4-rc.1）`,
    );
  }
  return cleaned;
}

function updateJsonVersion(content, newVersion, relPath) {
  let parsed;
  try {
    parsed = JSON.parse(content);
  } catch (err) {
    throw new Error(`解析 ${relPath} 失败：${err.message}`);
  }
  if (typeof parsed?.version !== "string") {
    throw new Error(`${relPath} 中未找到字符串类型的顶层 "version" 字段`);
  }
  const oldVersion = parsed.version;

  let nextContent = null;
  const indentedRe = /^([ \t]{1,4}"version"\s*:\s*")([^"]*)(")/m;
  const indentedMatch = indentedRe.exec(content);
  if (indentedMatch && indentedMatch[2] === oldVersion) {
    nextContent = content.replace(indentedRe, `$1${newVersion}$3`);
  } else {
    const inlineRe = /("version"\s*:\s*")([^"]*)(")/;
    const inlineMatch = inlineRe.exec(content);
    if (inlineMatch && inlineMatch[2] === oldVersion) {
      nextContent = content.replace(inlineRe, `$1${newVersion}$3`);
    } else {
      parsed.version = newVersion;
      nextContent = `${JSON.stringify(parsed, null, 2)}\n`;
    }
  }

  let verify;
  try {
    verify = JSON.parse(nextContent);
  } catch (err) {
    throw new Error(`更新 ${relPath} 后 JSON 校验失败：${err.message}`);
  }
  if (verify.version !== newVersion) {
    throw new Error(`更新 ${relPath} 后 version 校验不一致（期望 ${newVersion}，实际 ${verify.version}）`);
  }

  return { oldVersion, nextContent };
}

function updateCargoTomlVersion(content, newVersion, relPath) {
  const parts = content.split(/(\r?\n)/);
  let section = "";
  let oldVersion = null;

  for (let i = 0; i < parts.length; i += 2) {
    const line = parts[i];
    const sectionMatch = /^\s*\[([^\]]+)\]\s*$/.exec(line);
    if (sectionMatch) {
      section = sectionMatch[1].trim();
      continue;
    }
    if (section === "package") {
      const verMatch = /^(\s*version\s*=\s*")([^"]*)(".*)$/.exec(line);
      if (verMatch) {
        oldVersion = verMatch[2];
        parts[i] = `${verMatch[1]}${newVersion}${verMatch[3]}`;
        break;
      }
    }
  }

  if (oldVersion === null) {
    throw new Error(`${relPath} 的 [package] 段中未找到 version 字段`);
  }

  return { oldVersion, nextContent: parts.join("") };
}

function updateCargoLockVersion(content, newVersion, relPath) {
  const parts = content.split(/(\r?\n)/);
  let inPackageBlock = false;
  let isTargetPackage = false;
  let oldVersion = null;

  for (let i = 0; i < parts.length; i += 2) {
    const line = parts[i];
    if (/^\s*\[\[package\]\]\s*$/.test(line)) {
      inPackageBlock = true;
      isTargetPackage = false;
      continue;
    }
    if (/^\s*\[/.test(line)) {
      inPackageBlock = false;
      isTargetPackage = false;
      continue;
    }
    if (!inPackageBlock) continue;

    const nameMatch = /^\s*name\s*=\s*"([^"]+)"\s*$/.exec(line);
    if (nameMatch) {
      isTargetPackage = nameMatch[1] === TARGET_CRATE_NAME;
      continue;
    }

    if (isTargetPackage) {
      const verMatch = /^(\s*version\s*=\s*")([^"]*)(".*)$/.exec(line);
      if (verMatch) {
        oldVersion = verMatch[2];
        parts[i] = `${verMatch[1]}${newVersion}${verMatch[3]}`;
        break;
      }
    }
  }

  if (oldVersion === null) {
    throw new Error(`${relPath} 中未找到 name = "${TARGET_CRATE_NAME}" 对应的 version 字段`);
  }

  return { oldVersion, nextContent: parts.join("") };
}

const VERSION_TARGETS = [
  { file: "package.json", update: updateJsonVersion },
  { file: "src-tauri/Cargo.toml", update: updateCargoTomlVersion },
  { file: "src-tauri/Cargo.lock", update: updateCargoLockVersion },
  { file: "src-tauri/tauri.conf.json", update: updateJsonVersion },
];

/**
 * 同步更新仓库内 4 处版本号文件。
 * 先在内存中完成全部校验与替换，全部通过后再落盘，避免中途失败导致半更新状态。
 */
export function syncVersionFiles(version, options = {}) {
  const normalized = normalizeVersion(version);
  const repoRoot = path.resolve(options.repoRoot || DEFAULT_REPO_ROOT);
  const dryRun = Boolean(options.dryRun);

  const planned = VERSION_TARGETS.map(({ file, update }) => {
    const fullPath = path.join(repoRoot, file);
    if (!fs.existsSync(fullPath)) {
      throw new Error(`未找到待同步的版本文件：${fullPath}`);
    }
    const original = fs.readFileSync(fullPath, "utf8");
    const { oldVersion, nextContent } = update(original, normalized, file);
    const changed = oldVersion !== normalized || nextContent !== original;
    return {
      file,
      path: fullPath,
      old_version: oldVersion,
      new_version: normalized,
      changed,
      nextContent,
    };
  });

  if (!dryRun) {
    for (const item of planned) {
      if (item.changed) {
        fs.writeFileSync(item.path, item.nextContent, "utf8");
      }
    }
  }

  return {
    ok: true,
    version: normalized,
    tag: `v${normalized}`,
    dry_run: dryRun,
    repo_root: repoRoot,
    files: planned.map(({ nextContent: _ignored, ...rest }) => rest),
  };
}

function runGit(args, cwd) {
  const res = spawnSync("git", args, {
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

/**
 * 在工作区干净时创建本地 annotated tag（默认不自动 push，避免误推）。
 */
export function createReleaseTag(version, options = {}) {
  const normalized = normalizeVersion(version);
  const tag = `v${normalized}`;
  const repoRoot = path.resolve(options.repoRoot || DEFAULT_REPO_ROOT);
  const dryRun = Boolean(options.dryRun);

  if (dryRun) {
    return {
      status: "dry_run",
      tag,
      pushed: false,
      message: `dry-run 模式：未创建本地 tag ${tag}`,
    };
  }

  if (!fs.existsSync(path.join(repoRoot, ".git"))) {
    return {
      status: "skipped_not_git",
      tag,
      pushed: false,
      message: `${repoRoot} 不是 Git 仓库，已跳过创建 tag`,
    };
  }

  const statusRes = runGit(["status", "--porcelain"], repoRoot);
  if (!statusRes.ok) {
    throw new Error(`检查 Git 工作区状态失败：${statusRes.stderr || statusRes.error}`);
  }
  if (statusRes.stdout) {
    return {
      status: "skipped_dirty",
      tag,
      pushed: false,
      message: `工作区存在未提交改动，已跳过创建 ${tag}。请先提交版本变更后再创建 tag（不会自动 push）`,
      suggested_commands: [
        "git add package.json src-tauri/Cargo.toml src-tauri/Cargo.lock src-tauri/tauri.conf.json",
        `git commit -m "chore: release ${tag}"`,
        `git tag -a ${tag} -m "Release ${tag}"`,
        `git push origin main && git push origin ${tag}`,
      ],
    };
  }

  const existsRes = runGit(["rev-parse", "-q", "--verify", `refs/tags/${tag}`], repoRoot);
  if (existsRes.ok && existsRes.stdout) {
    return {
      status: "exists",
      tag,
      pushed: false,
      message: `本地 tag ${tag} 已存在（未自动 push）`,
      push_hint: `git push origin ${tag}`,
    };
  }

  const tagRes = runGit(["tag", "-a", tag, "-m", `Release ${tag}`], repoRoot);
  if (!tagRes.ok) {
    throw new Error(`创建 tag ${tag} 失败：${tagRes.stderr || tagRes.error}`);
  }

  return {
    status: "created",
    tag,
    pushed: false,
    message: `已创建本地 annotated tag ${tag}（默认不自动 push）`,
    push_hint: `git push origin ${tag}`,
  };
}

function parseCliArgs(argv) {
  let version = "";
  let dryRun = false;
  let tag = false;
  let help = false;

  for (const arg of argv) {
    if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--tag") {
      tag = true;
    } else if (arg === "-h" || arg === "--help") {
      help = true;
    } else if (arg.startsWith("-")) {
      throw new Error(`未知参数：${arg}`);
    } else if (!version) {
      version = arg;
    } else {
      throw new Error(`多余的位置参数：${arg}`);
    }
  }

  return { version, dryRun, tag, help };
}

function printHelp() {
  console.log(
    [
      "用法: node scripts/release.mjs <version> [--dry-run] [--tag]",
      "",
      "说明:",
      "  统一同步 package.json、src-tauri/Cargo.toml、src-tauri/Cargo.lock、src-tauri/tauri.conf.json 中的版本号。",
      "",
      "参数:",
      "  <version>   目标语义化版本号（如 3.5.4、v3.5.4 或 3.5.4-rc.1）",
      "  --dry-run   仅输出将修改的文件与旧/新版本号 JSON，不写盘",
      "  --tag       在确认工作区干净后创建本地 v<version> tag（默认不自动 push）",
    ].join("\n"),
  );
}

function main() {
  const { version, dryRun, tag, help } = parseCliArgs(process.argv.slice(2));
  if (help) {
    printHelp();
    return;
  }
  if (!version) {
    throw new Error("缺少版本号参数。用法：node scripts/release.mjs <version> [--dry-run] [--tag]");
  }

  const syncResult = syncVersionFiles(version, { dryRun });
  const output = {
    ...syncResult,
    tag_action: tag
      ? createReleaseTag(syncResult.version, { repoRoot: syncResult.repo_root, dryRun })
      : {
          status: "skipped",
          tag: syncResult.tag,
          pushed: false,
          message: "未指定 --tag，未创建 git tag",
        },
  };

  console.log(JSON.stringify(output, null, 2));
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  try {
    main();
  } catch (err) {
    console.error(
      JSON.stringify(
        {
          ok: false,
          error: err?.message || String(err),
        },
        null,
        2,
      ),
    );
    process.exit(1);
  }
}
