// Offline repository check. Never print matching content or Git's raw error output.
import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const privateFile = /^(?:\.env(?:\..*)?|\.npmrc|\.netrc|\.claude\.json|agent-bridge\.json|keystore\.properties|id_(?:rsa|ecdsa|ed25519|dsa)|.*\.(?:jks|keystore|key(?:\.pub)?|pem|crt|p12|pfx|mobileprovision|log|(?:db|sqlite3?)(?:-.*)?))$/i;
const patterns = [
  ["私钥", /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/],
  ["服务凭据", /\b(?:sk-(?:[\w-]{12,})|gh[pousr]_[a-zA-Z0-9]{20,}|github_pat_[\w]{20,}|(?:AKIA|ASIA)[A-Z0-9]{16}|AIza[\w-]{30,}|xox[baprs]-[\w-]{12,})/],
  ["凭据常量", /(?<![\w-])(?:[\w-]*(?:api[_-]?key|access[_-]?token|auth[_-]?token|agent[_-]?token|password|client[_-]?secret|sync[_-]?secret)|[\w-]+_(?:token|secret|private_key)|android_key_base64|token|secret)["']?\s*[:=]\s*["'`][^"'\x60$<>\s][^"'\x60<>]{3,}["'`]/i],
  ["凭据常量", /^\s*(?:export\s+)?(?:[\w-]+_)?(?:api[_-]?key|token|password|secret|private_key|android_key_base64)\s*[:=]\s*(?!(?:process|import\.meta)\.env\.)[a-zA-Z0-9+/_.~-]{8,}={0,2}\s*(?:#.*)?$/i],
  ["认证头", /\b(?:Bearer|Basic)\s+[a-zA-Z0-9+/_=.~-]{12,}/i],
  ["带凭据的地址", /(?:https?:\/\/[^/\s:@]+:[^/\s@]+@|[?&](?:api[_-]?key|token|access_token)=[a-zA-Z0-9+/_=.~-]{8,})/i],
];

function git(...args) {
  return execFileSync("git", args, { stdio: ["ignore", "pipe", "pipe"], maxBuffer: 32 * 1024 * 1024 });
}

export function inspect(file, input) {
  // A credential in a path is exposed even when the file itself is empty.
  if (patterns.some(([, re]) => re.test(file))) return [{ reason: "敏感文件名", hidePath: true }];
  if (privateFile.test(file.split(/[\\/]/).pop())) return [{ reason: "敏感文件" }];
  // Never load keys or large database blobs when the filename already suffices.
  const bytes = typeof input === "function" ? input() : input;
  let content;
  if (bytes[0] === 0xff && bytes[1] === 0xfe) content = new TextDecoder("utf-16le").decode(bytes);
  else if (bytes[0] === 0xfe && bytes[1] === 0xff) content = new TextDecoder("utf-16be").decode(bytes);
  else if (bytes.includes(0)) return [];
  else content = bytes.toString("utf8");
  const hits = [];
  let line = 0;
  for (const text of content.split("\n")) {
    line++;
    const match = patterns.find(([, re]) => re.test(text));
    if (match) hits.push({ line, reason: match[0] });
  }
  return hits;
}

function check(stagedOnly) {
  process.chdir(git("rev-parse", "--show-toplevel").toString().trimEnd());
  let failures = 0;
  function scan(file, read, source) {
    for (const { line, reason, hidePath } of inspect(file, read)) {
      const name = hidePath ? "[已隐藏]" : JSON.stringify(file);
      console.error(`${source} ${name}${line ? ":" + line : ""} — ${reason}`);
      failures++;
    }
  }
  // A staged value can differ from the file on disk. Inspect both, without
  // following symlinks into a developer's home directory.
  const staged = git("diff", "--cached", "--name-only", "--diff-filter=ACMRT", "-z").toString();
  for (const file of staged.split("\0").filter(Boolean)) {
    scan(file, () => git("cat-file", "blob", ":" + file), "暂存区");
  }
  if (!stagedOnly) {
    const paths = git("ls-files", "-co", "--exclude-standard", "-z").toString();
    for (const file of new Set(paths.split("\0").filter(Boolean))) {
      // A tracked directory can also have been replaced by a symlink.
      if (lstatSync(file, { throwIfNoEntry: false })?.isFile() && realpathSync(file) === resolve(file)) {
        scan(file, () => readFileSync(file), "工作区");
      }
    }
  }
  if (failures) {
    console.error(`发现 ${failures} 处疑似凭据，请移除后再提交。检查未输出匹配内容。`);
    process.exitCode = 1;
  } else {
    console.log("凭据检查通过");
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    check(process.argv.includes("--staged"));
  } catch {
    console.error("未能完成凭据检查，请确认 Git 仓库和文件可读。");
    process.exitCode = 1;
  }
}
