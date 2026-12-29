import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { build, createServer } from "vite";
import { inspect } from "./check-secrets.mjs";

const script = fileURLToPath(new URL("./check-secrets.mjs", import.meta.url));
const value = () => randomBytes(18).toString("hex");
const privateNames = [
  ".env", ".env.production.local", ".npmrc", ".netrc", ".claude.json", "agent-bridge.json",
  "keystore.properties", "upload.keystore", "release.jks", "sign.p12", "sign.pfx", "private.pem",
  "sign.key", "sign.key.pub", "cert.crt", "profile.mobileprovision", "id_rsa", "id_ecdsa",
  "id_ed25519", "id_dsa", "tasks.db", "tasks.db-wal", "tasks.sqlite-shm", "tasks.sqlite3-journal", "app.log",
];

test("sensitive paths are rejected before reading file contents", () => {
  for (const file of privateNames) {
    assert.deepEqual(inspect("nested/" + file, () => assert.fail("unexpected read")), [{ reason: "敏感文件" }], file);
  }
  assert.deepEqual(inspect("local\\TASKS.DB-WAL", Buffer.alloc(0)), [{ reason: "敏感文件" }]);
});

test("reports line numbers and categories without returning matched values", () => {
  const data = value();
  const lines = [
    ["私钥", ["-----BEGIN", "OPENSSH", "PRIVATE KEY-----"].join(" ")],
    ["服务凭据", "sk-" + data],
    ["服务凭据", "github_pat_" + data],
    ["服务凭据", "ghp_" + data],
    ["服务凭据", "AKIA" + data.slice(0, 16).toUpperCase()],
    ["服务凭据", "AIza" + data],
    ["服务凭据", "xoxb-" + data],
    ["凭据常量", JSON.stringify({ OPENAI_API_KEY: data })],
    ["凭据常量", JSON.stringify({ syncSecret: data })],
    ["凭据常量", JSON.stringify({ webdav_password: data + " with spaces" })],
    ["凭据常量", "export EISENHOWER_AGENT_TOKEN=" + data],
    ["凭据常量", "ANDROID_KEY_BASE64: " + data + "=="],
    ["认证头", "Authorization: Bearer " + data],
    ["认证头", "Authorization: Basic " + data],
    ["带凭据的地址", "https://user:" + data + "@example.invalid/"],
    ["带凭据的地址", "http://localhost/?mode=agent-popup&token=" + data],
  ];
  const source = "\r\n" + lines.map(([, text]) => text).join("\r\n");
  const expected = lines.map(([reason], i) => ({ reason, line: i + 2 }));
  for (const bytes of [
    Buffer.from(source),
    Buffer.from("\ufeff" + source, "utf16le"),
    Buffer.from("\ufeff" + source, "utf16le").swap16(),
  ]) {
    assert.deepEqual(inspect("settings.txt", bytes), expected);
  }
});

test("allows dynamic references, documentation placeholders and normal binary assets", () => {
  const lines = [
    "GITHUB_TOKEN: $" + "{{ secrets.GITHUB_TOKEN }}",
    "Authorization: Bearer <token>",
    "api_key: process.env.OPENAI_API_KEY",
    "const password = getPassword();",
    "https://example.invalid/?token=$" + "{token}",
    JSON.stringify({ webdav_password: "", api_key: "<your-key>" }),
  ];
  assert.deepEqual(inspect("docs/example.md", Buffer.from(lines.join("\n"))), []);
  assert.deepEqual(inspect("icon.png", Buffer.from([137, 80, 78, 71, 0, 1])), []);
});

// Use a disposable index even when the tests run inside a Git hook.
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "matrix-check-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, "repo");
  mkdirSync(cwd);
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith("GIT_")) delete env[key];
  Object.assign(env, { GIT_CONFIG_GLOBAL: join(root, "gitconfig"), GIT_CONFIG_NOSYSTEM: "1", GIT_CEILING_DIRECTORIES: root });
  const git = (...args) => execFileSync("git", args, { cwd, env, encoding: "utf8" });
  git("init", "-q", "--template=");
  copyFileSync(new URL("../.gitignore", import.meta.url), join(cwd, ".gitignore"));
  const write = (file, text) => writeFileSync(join(cwd, file), text);
  function run(args = [], dir = cwd) {
    const result = spawnSync(process.execPath, [script, ...args], { cwd: dir, env, encoding: "utf8" });
    assert.ifError(result.error);
    return { status: result.status, output: result.stdout + result.stderr };
  }
  return { root, cwd, git, write, run };
}

test("scans staged blobs even when the working file is clean or deleted", (t) => {
  const { cwd, git, write, run } = fixture(t);
  const data = value();
  const file = "待提交 文件.json";
  write(file, "\n" + JSON.stringify({ api_key: data }));
  git("add", "--", file);
  write(file, "{}");
  for (const args of [[], ["--staged"]]) {
    const { status, output } = run(args);
    assert.equal(status, 1);
    assert.ok(!output.includes(data));
    assert.match(output, /暂存区 "待提交 文件.json":2 — 凭据常量/);
    assert.doesNotMatch(output, /工作区/);
    rmSync(join(cwd, file), { force: true });
  }
});

test("full scan checks unstaged and untracked files from the repository root", (t) => {
  const { cwd, git, write, run } = fixture(t);
  mkdirSync(join(cwd, "sub"));
  write("tracked.json", "{}");
  git("add", "tracked.json");
  const data = value();
  write("tracked.json", JSON.stringify({ password: data }));
  write("untracked.txt", "Bearer " + data);
  assert.equal(run(["--staged"]).status, 0);
  const { status, output } = run([], join(cwd, "sub"));
  assert.equal(status, 1);
  assert.ok(!output.includes(data));
  assert.match(output, /工作区 "tracked.json":1/);
  assert.match(output, /工作区 "untracked.txt":1/);
});

test("respects Git ignores but catches force-added sensitive files", (t) => {
  const { cwd, git, write, run } = fixture(t);
  mkdirSync(join(cwd, "local"));
  const files = privateNames.map(name => "local/" + name);
  for (const file of files) write(file, value());
  assert.deepEqual(git("check-ignore", "--", ...files).trim().split("\n"), files);
  assert.equal(run().status, 0);
  git("add", "-f", "local/tasks.db-wal");
  const { status, output } = run(["--staged"]);
  assert.equal(status, 1);
  assert.match(output, /暂存区 "local\/tasks.db-wal" — 敏感文件/);
});

test("hides credentials in filenames and suppresses raw Git errors", (t) => {
  const { cwd, write, run } = fixture(t);
  const data = value();
  write("sk-" + data + ".txt", "");
  const { status, output } = run();
  assert.equal(status, 1);
  assert.ok(!output.includes(data));
  assert.match(output, /已隐藏/);
  rmSync(join(cwd, ".git"), { recursive: true });
  const failed = run();
  assert.equal(failed.status, 1);
  assert.match(failed.output, /未能完成凭据检查/);
  assert.doesNotMatch(failed.output, /fatal:|Error:|\.mjs:/);
});

test("never follows file or parent directory symlinks", { skip: process.platform === "win32" }, (t) => {
  const { root, cwd, git, write, run } = fixture(t);
  mkdirSync(join(cwd, "sub"));
  write("sub/linked", "");
  git("add", "sub/linked");
  rmSync(join(cwd, "sub"), { recursive: true });
  writeFileSync(join(root, "linked"), "Bearer " + value());
  symlinkSync(join(root, "linked"), join(cwd, "file"));
  symlinkSync(root, join(cwd, "sub"));
  assert.equal(run().status, 0);
});

test("Vite denies local data and keeps environment and public files out of the WebView", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "matrix-vite-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const config = {
    root, configFile: fileURLToPath(new URL("../vite.config.ts", import.meta.url)), logLevel: "silent",
  };
  const marker = value();
  for (const dir of ["local", "public", ".git"]) mkdirSync(join(root, dir));
  const paths = [".git/config", ".env", ...privateNames.map(name => "local/" + name)];
  for (const path of paths) writeFileSync(join(root, path), marker);
  writeFileSync(join(root, ".env"), "VITE_TEST_VALUE=" + marker);
  writeFileSync(join(root, "public", "extra.txt"), marker);
  writeFileSync(join(root, "index.html"), '<script type="module" src="/app.js"></script>');
  writeFileSync(join(root, "app.js"), "console.log(import.meta.env, import.meta.env.VITE_TEST_VALUE)");

  const server = await createServer({
    ...config, server: { host: "127.0.0.1", port: 0, watch: null }, optimizeDeps: { noDiscovery: true },
  });
  try {
    await server.listen();
    const base = "http://127.0.0.1:" + server.httpServer.address().port;
    for (const path of paths) {
      const response = await fetch(base + "/" + path);
      assert.equal(response.status, 403, path);
      assert.ok(!(await response.text()).includes(marker), path);
    }
    const app = await fetch(base + "/app.js");
    assert.equal(app.status, 200);
    assert.ok(!(await app.text()).includes(marker));
  } finally {
    await server.close();
  }

  await build(config);
  const files = readdirSync(join(root, "dist"), { recursive: true, withFileTypes: true });
  assert.ok(files.some(file => file.name.endsWith(".js")));
  for (const file of files.filter(file => file.isFile())) {
    assert.ok(!readFileSync(join(file.parentPath, file.name)).includes(marker), file.name);
  }
});
