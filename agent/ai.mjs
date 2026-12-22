import { spawnSync } from "node:child_process";
import { computePriority, scoresToQuadrant } from "./db.mjs";

const IMPORTANCE_LABELS = ["极低", "较低", "中等", "较高", "极高"];
const URGENCY_LABELS = ["不紧急", "较缓", "一般", "较紧急", "非常紧急"];

const KEYRING_SERVICE = "com.eisenhower.app";
const KEYRING_TIMEOUT_MS = 3000;
const KEYRING_CACHE_HIT_TTL_MS = 60_000;
const KEYRING_CACHE_MISS_TTL_MS = 15_000;
const SUPPORTED_PROVIDERS = ["openai", "anthropic", "jevai"];

const keyringCache = new Map();

export function clearKeyringCache(slot) {
  if (!slot) {
    keyringCache.clear();
    return;
  }
  const target = String(slot).trim();
  for (const [key, entry] of keyringCache.entries()) {
    if (entry.account === target) {
      keyringCache.delete(key);
    }
  }
}

const DEFAULT_JEVAI_URL = "https://api.typesafe.ai/v1/systemone";
const DEFAULT_JEVAI_MODEL = "jev-latest";
const DEFAULT_ANTHROPIC_URL = "https://api.anthropic.com";

const BASE_PROMPT =
  'You rate tasks for an Eisenhower matrix. Reply with JSON only: {"importance": <0-4>, "urgency": <0-4>}. ' +
  "importance: 0 trivial, 1 minor, 2 moderate, 3 significant for key goals, 4 critical. " +
  "urgency: 0 no deadline, 1 can wait weeks, 2 due in a few days, 3 due within 24-48 hours, " +
  "4 must be done now or overdue. The task may be written in Chinese.";

function labelFor(score, labels) {
  const idx = Math.max(0, Math.min(labels.length - 1, Math.round(score)));
  return labels[idx];
}

function prepareStmt(db, sql) {
  return typeof db?.stmt === "function" ? db.stmt(sql) : db.conn.prepare(sql);
}

function getSetting(db, key) {
  const row = prepareStmt(db, "SELECT value FROM settings WHERE key = ?").get(key);
  return row ? String(row.value) : null;
}

function readSettingsSnapshot(db) {
  if (typeof db?.getAllSettings === "function") {
    return db.getAllSettings();
  }
  const rows = prepareStmt(db, "SELECT key, value FROM settings").all();
  const out = {};
  for (const row of rows) {
    out[String(row.key)] = String(row.value);
  }
  return out;
}

function snapGet(settings, key) {
  return Object.prototype.hasOwnProperty.call(settings, key) ? settings[key] : null;
}

function isSecretSetInSnapshot(settings, name) {
  if (snapGet(settings, `${name}_set`) === "1") return true;
  const val = snapGet(settings, name);
  return Boolean(val && val.trim());
}

function writeSettingsBatch(db, entries) {
  if (typeof db?.setSettingsBatch === "function") {
    db.setSettingsBatch(entries);
    return;
  }
  const upsert = prepareStmt(db, "INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)");
  const del = prepareStmt(db, "DELETE FROM settings WHERE key = ?");
  db.conn.exec("BEGIN");
  try {
    for (const [key, value] of entries) {
      if (value === null || value === undefined) {
        del.run(String(key));
      } else {
        upsert.run(String(key), String(value));
      }
    }
    db.conn.exec("COMMIT");
  } catch (err) {
    db.conn.exec("ROLLBACK");
    throw err;
  }
}

export function normalizeProviderName(raw) {
  const v = String(raw || "").trim().toLowerCase();
  if (["openai", "openai-compatible", "openai_compatible", "ollama", "deepseek", "vllm", "local", "custom"].includes(v)) {
    return "openai";
  }
  if (["anthropic", "claude"].includes(v)) return "anthropic";
  if (["jevai", "typesafe", "systemone"].includes(v)) return "jevai";
  return null;
}

function inferProvider(baseUrl, model) {
  const u = String(baseUrl || "").toLowerCase();
  const m = String(model || "").toLowerCase();
  if (u.includes("anthropic.com") || m.startsWith("claude-")) return "anthropic";
  if (u.includes("typesafe.ai") || u.includes("/systemone") || m.startsWith("jev-")) return "jevai";
  if (u.trim()) return "openai";
  return null;
}

function providerKeySlot(provider) {
  if (provider === "openai") return "openai_api_key";
  if (provider === "anthropic") return "anthropic_api_key";
  return "api_key";
}

function profileBaseUrlKey(provider) {
  return `ai_profile_${provider}_base_url`;
}

function profileModelKey(provider) {
  return `ai_profile_${provider}_model`;
}

function providerEnvNames(provider) {
  if (provider === "openai") return ["OPENAI_API_KEY"];
  if (provider === "anthropic") return ["ANTHROPIC_API_KEY"];
  return ["JEVAI_API_KEY", "EISENHOWER_API_KEY"];
}

function readEnvApiKey(provider, env = process.env) {
  if (!env || typeof env !== "object") return null;
  for (const name of providerEnvNames(provider)) {
    const val = env[name];
    if (typeof val === "string" && val.trim()) {
      return val.trim();
    }
  }
  return null;
}

const WIN32_CRED_READ_PS = `
$code = @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class EisenhowerCredHelper {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  private struct CREDENTIAL {
    public uint Flags;
    public uint Type;
    public string TargetName;
    public string Comment;
    public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
    public uint CredentialBlobSize;
    public IntPtr CredentialBlob;
    public uint Persist;
    public uint AttributeCount;
    public IntPtr Attributes;
    public string TargetAlias;
    public string UserName;
  }
  [DllImport("advapi32.dll", EntryPoint = "CredReadW", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern bool CredRead(string target, uint type, uint reservedFlag, out IntPtr credentialPtr);
  [DllImport("advapi32.dll", SetLastError = true)]
  private static extern void CredFree(IntPtr cred);
  public static string Read(string target) {
    IntPtr ptr;
    if (!CredRead(target, 1, 0, out ptr) || ptr == IntPtr.Zero) return null;
    try {
      var cred = (CREDENTIAL)Marshal.PtrToStructure(ptr, typeof(CREDENTIAL));
      if (cred.CredentialBlob == IntPtr.Zero || cred.CredentialBlobSize == 0) return null;
      byte[] bytes = new byte[cred.CredentialBlobSize];
      Marshal.Copy(cred.CredentialBlob, bytes, 0, (int)cred.CredentialBlobSize);
      return Encoding.Unicode.GetString(bytes).TrimEnd('\\0');
    } finally {
      CredFree(ptr);
    }
  }
}
'@
Add-Type -TypeDefinition $code -ErrorAction Stop
foreach ($t in @($env:EISENHOWER_CRED_TARGET_1, $env:EISENHOWER_CRED_TARGET_2)) {
  if ([string]::IsNullOrEmpty($t)) { continue }
  $val = [EisenhowerCredHelper]::Read($t)
  if (-not [string]::IsNullOrEmpty($val)) {
    [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
    [Console]::Write($val)
    exit 0
  }
}
exit 1
`.trim();

function defaultKeyringLookup(service, account, platform = process.platform) {
  try {
    let res;
    if (platform === "darwin") {
      res = spawnSync("security", ["find-generic-password", "-s", service, "-a", account, "-w"], {
        encoding: "utf8",
        timeout: KEYRING_TIMEOUT_MS,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } else if (platform === "linux") {
      res = spawnSync("secret-tool", ["lookup", "service", service, "username", account], {
        encoding: "utf8",
        timeout: KEYRING_TIMEOUT_MS,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } else if (platform === "win32") {
      res = spawnSync(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-Command", WIN32_CRED_READ_PS],
        {
          encoding: "utf8",
          timeout: KEYRING_TIMEOUT_MS,
          windowsHide: true,
          stdio: ["ignore", "pipe", "pipe"],
          env: {
            ...process.env,
            EISENHOWER_CRED_TARGET_1: `${account}.${service}`,
            EISENHOWER_CRED_TARGET_2: `${service}:${account}`,
          },
        },
      );
    } else {
      return null;
    }
    if (!res || res.error || res.status !== 0) return null;
    const out = String(res.stdout || "").trim();
    return out || null;
  } catch {
    return null;
  }
}

function lookupKeyringWithCache(
  service,
  account,
  platform = process.platform,
  loader = defaultKeyringLookup,
) {
  const cacheKey = `${platform}:${service}:${account}`;
  const now = Date.now();
  const cached = keyringCache.get(cacheKey);
  if (cached && cached.expiresAt > now) {
    return cached.value;
  }
  let secret = null;
  try {
    const raw = loader(service, account, platform);
    secret = typeof raw === "string" && raw.trim() ? raw.trim() : null;
  } catch {
    secret = null;
  }
  const ttl = secret ? KEYRING_CACHE_HIT_TTL_MS : KEYRING_CACHE_MISS_TTL_MS;
  keyringCache.set(cacheKey, { value: secret, expiresAt: now + ttl, account });
  return secret;
}

export function resolveApiKey(db, provider, options = {}) {
  const normalized = normalizeProviderName(provider) || "jevai";
  const slot = providerKeySlot(normalized);

  // 1. SQLite settings[slot]
  const dbVal = getSetting(db, slot);
  if (dbVal && dbVal.trim()) {
    return dbVal.trim();
  }

  // 2. Environment variables
  const env = options.env ?? process.env;
  const envVal = readEnvApiKey(normalized, env);
  if (envVal) {
    return envVal;
  }

  // 3. OS Keyring fallback when <slot>_set === "1"
  if (getSetting(db, `${slot}_set`) === "1") {
    const hasCustomLookup = typeof options.keyringLookup === "function";
    const platform = options.platform ?? process.platform;
    if ((hasCustomLookup && !options.useKeyringCache) || options.bypassKeyringCache === true) {
      const lookup = hasCustomLookup
        ? options.keyringLookup
        : (service, account) => defaultKeyringLookup(service, account, platform);
      try {
        const secret = lookup(KEYRING_SERVICE, slot);
        if (typeof secret === "string" && secret.trim()) {
          return secret.trim();
        }
      } catch {
        return null;
      }
      return null;
    }

    const loader = hasCustomLookup ? options.keyringLookup : defaultKeyringLookup;
    return lookupKeyringWithCache(KEYRING_SERVICE, slot, platform, loader);
  }

  return null;
}

function envHintForProvider(provider) {
  if (provider === "openai") return "OPENAI_API_KEY";
  if (provider === "anthropic") return "ANTHROPIC_API_KEY";
  return "JEVAI_API_KEY（或 EISENHOWER_API_KEY）";
}

function keyringUnavailableMessage(provider, status) {
  const envHint = envHintForProvider(provider);
  const statusPart = status ? `（接口返回 ${status}）` : "";
  return (
    `API Key 保存在系统凭据库中，当前独立模式未能读取${statusPart}，` +
    `请启动桌面端或设置环境变量 ${envHint}`
  );
}

function validateHttpUrl(raw) {
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error("接口地址无效");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("接口地址需要以 http:// 或 https:// 开头");
  }
}

export function buildUrlFromPort(provider, host, port, customPath) {
  const portNum = Number(port);
  if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
    throw new Error(`无效端口号: ${port}`);
  }
  const h = String(host || "").trim() || "127.0.0.1";
  let schemeHost;
  if (h.startsWith("http://") || h.startsWith("https://")) {
    const parsed = new URL(h);
    if (!parsed.port) parsed.port = String(portNum);
    schemeHost = parsed.toString().replace(/\/+$/, "");
  } else {
    schemeHost = `http://${h}:${portNum}`;
  }
  let p = String(customPath || "").trim();
  if (p) {
    if (!p.startsWith("/")) p = `/${p}`;
  } else if (provider === "anthropic") {
    p = "";
  } else if (provider === "jevai") {
    p = "/v1/systemone";
  } else {
    p = "/v1";
  }
  return `${schemeHost}${p}`;
}

export function normalizeOpenAiEndpoint(baseUrl) {
  const trimmed = String(baseUrl || "").trim().replace(/\/+$/, "");
  if (trimmed.endsWith("/chat/completions") || trimmed.endsWith("/responses")) {
    return trimmed;
  }
  try {
    const u = new URL(trimmed);
    if (!u.pathname || u.pathname === "/") {
      return `${trimmed}/v1/chat/completions`;
    }
  } catch {
    /* ignore */
  }
  return `${trimmed}/chat/completions`;
}

export function normalizeAnthropicEndpoint(baseUrl) {
  const trimmed = String(baseUrl || "").trim().replace(/\/+$/, "");
  if (trimmed.endsWith("/messages")) return trimmed;
  if (trimmed.endsWith("/v1")) return `${trimmed}/messages`;
  return `${trimmed}/v1/messages`;
}

function resolveActiveProviderFromSnapshot(settings, env, keyFlags = null) {
  const rawProvider = snapGet(settings, "ai_provider");
  const base_url = snapGet(settings, "ai_base_url") || "";
  const model = snapGet(settings, "ai_model") || "";
  const openai_key_configured =
    keyFlags?.openai ??
    (isSecretSetInSnapshot(settings, "openai_api_key") || Boolean(readEnvApiKey("openai", env)));
  const anthropic_key_configured =
    keyFlags?.anthropic ??
    (isSecretSetInSnapshot(settings, "anthropic_api_key") || Boolean(readEnvApiKey("anthropic", env)));
  const jevai_key_configured =
    keyFlags?.jevai ??
    (isSecretSetInSnapshot(settings, "api_key") || Boolean(readEnvApiKey("jevai", env)));
  return (
    normalizeProviderName(rawProvider) ||
    inferProvider(base_url, model) ||
    (jevai_key_configured && !openai_key_configured && !anthropic_key_configured
      ? "jevai"
      : anthropic_key_configured && !openai_key_configured
        ? "anthropic"
        : "openai")
  );
}

function buildProfilesFromSnapshot(settings, activeProvider) {
  const legacyBaseUrl = snapGet(settings, "ai_base_url") || "";
  const legacyModel = snapGet(settings, "ai_model") || "";
  const profiles = {};
  for (const provider of SUPPORTED_PROVIDERS) {
    const rawBaseUrl = snapGet(settings, profileBaseUrlKey(provider));
    const rawModel = snapGet(settings, profileModelKey(provider));
    profiles[provider] = {
      base_url: rawBaseUrl !== null ? rawBaseUrl : provider === activeProvider ? legacyBaseUrl : "",
      model: rawModel !== null ? rawModel : provider === activeProvider ? legacyModel : "",
    };
  }
  return profiles;
}

function buildAiConfigFromSnapshot(settings, options = {}) {
  const base_url = snapGet(settings, "ai_base_url") || "";
  const model = snapGet(settings, "ai_model") || "";
  const capabilities = snapGet(settings, "ai_capabilities") || "";
  const saved_at = Number(snapGet(settings, "ai_saved_at") || 0) || 0;

  const env = options.env ?? process.env;
  const openai_key_configured =
    isSecretSetInSnapshot(settings, "openai_api_key") || Boolean(readEnvApiKey("openai", env));
  const anthropic_key_configured =
    isSecretSetInSnapshot(settings, "anthropic_api_key") || Boolean(readEnvApiKey("anthropic", env));
  const jevai_key_configured =
    isSecretSetInSnapshot(settings, "api_key") || Boolean(readEnvApiKey("jevai", env));
  const provider = resolveActiveProviderFromSnapshot(settings, env, {
    openai: openai_key_configured,
    anthropic: anthropic_key_configured,
    jevai: jevai_key_configured,
  });
  const api_key_configured =
    provider === "openai"
      ? openai_key_configured
      : provider === "anthropic"
        ? anthropic_key_configured
        : jevai_key_configured;

  const configured =
    provider === "openai"
      ? Boolean(base_url.trim() && model.trim())
      : provider === "anthropic"
        ? Boolean(model.trim() && (anthropic_key_configured || base_url.trim()))
        : Boolean(jevai_key_configured || base_url.trim());

  const profiles = buildProfilesFromSnapshot(settings, provider);

  return {
    provider,
    base_url,
    model,
    capabilities,
    configured,
    api_key_configured,
    openai_key_configured,
    anthropic_key_configured,
    jevai_key_configured,
    saved_at,
    supported_providers: [...SUPPORTED_PROVIDERS],
    profiles,
  };
}

export function readAiProfiles(db, options = {}) {
  const settings = readSettingsSnapshot(db);
  const env = options.env ?? process.env;
  const activeProvider = resolveActiveProviderFromSnapshot(settings, env);
  return buildProfilesFromSnapshot(settings, activeProvider);
}

export function readAiConfig(db, options = {}) {
  const settings = readSettingsSnapshot(db);
  return buildAiConfigFromSnapshot(settings, options);
}

export function applyAiConfigPatch(db, patch = {}) {
  const settings = readSettingsSnapshot(db);
  const cur = buildAiConfigFromSnapshot(settings);
  const hasPort =
    patch.port !== undefined && patch.port !== null && String(patch.port).trim() !== "";
  let provider;
  if (patch.provider !== undefined && patch.provider !== null && String(patch.provider).trim() !== "") {
    provider = normalizeProviderName(patch.provider);
    if (!provider) {
      throw new Error(`未知的 AI 协议: ${patch.provider}（支持 openai / anthropic / jevai）`);
    }
  } else {
    provider = inferProvider(patch.base_url, patch.model) || (hasPort ? "openai" : cur.provider);
  }

  const switchedProvider = provider !== cur.provider;
  const targetProfile = cur.profiles[provider] || { base_url: "", model: "" };

  let baseUrl;
  if (patch.base_url !== undefined && patch.base_url !== null) {
    baseUrl = String(patch.base_url).trim();
    if (baseUrl) validateHttpUrl(baseUrl);
  } else if (hasPort) {
    baseUrl = buildUrlFromPort(provider, patch.host, patch.port, patch.path);
    validateHttpUrl(baseUrl);
  } else if (switchedProvider) {
    baseUrl = targetProfile.base_url || "";
  } else {
    baseUrl = cur.base_url;
  }

  let model;
  if (patch.model !== undefined && patch.model !== null) {
    model = String(patch.model).trim();
  } else if (switchedProvider) {
    model = targetProfile.model || "";
  } else {
    model = cur.model;
  }

  const capabilities =
    patch.capabilities !== undefined && patch.capabilities !== null
      ? String(patch.capabilities).trim().slice(0, 4000)
      : cur.capabilities;

  if (provider === "openai") {
    if (!baseUrl) {
      throw new Error("OpenAI 兼容协议需要提供接口地址（base_url）或本地端口（port）");
    }
    if (!model) {
      throw new Error("请填写模型名称（model）");
    }
  } else if (provider === "anthropic") {
    if (!model) {
      throw new Error("Anthropic 协议需要填写模型名称（model）");
    }
  }

  const updates = [];
  if (switchedProvider) {
    const prevBaseKey = profileBaseUrlKey(cur.provider);
    const prevModelKey = profileModelKey(cur.provider);
    if (snapGet(settings, prevBaseKey) === null && cur.base_url) {
      updates.push([prevBaseKey, cur.base_url]);
    }
    if (snapGet(settings, prevModelKey) === null && cur.model) {
      updates.push([prevModelKey, cur.model]);
    }
  }

  updates.push(
    ["ai_provider", provider],
    ["ai_base_url", baseUrl],
    ["ai_model", model],
    [profileBaseUrlKey(provider), baseUrl],
    [profileModelKey(provider), model],
    ["ai_capabilities", capabilities],
  );

  const slot = providerKeySlot(provider);
  let keyModified = false;
  if (patch.clear_api_key) {
    updates.push([slot, null], [`${slot}_set`, null]);
    keyModified = true;
  } else if (typeof patch.api_key === "string" && patch.api_key.trim()) {
    // Standalone Node process stores the key in SQLite; desktop startup migrates it into OS keyring.
    updates.push([slot, patch.api_key.trim()], [`${slot}_set`, "1"], ["secrets_plaintext", "1"]);
    keyModified = true;
  }

  updates.push(["ai_saved_at", String(Date.now())]);
  writeSettingsBatch(db, updates);
  if (keyModified) {
    clearKeyringCache(slot);
  }
  return readAiConfig(db);
}

export function stripThinkBlocks(raw) {
  let out = String(raw || "");
  while (true) {
    const start = out.indexOf("<think>");
    if (start < 0) break;
    const end = out.indexOf("</think>", start);
    if (end < 0) {
      out = out.slice(0, start);
      break;
    }
    out = out.slice(0, start) + out.slice(end + "</think>".length);
  }
  return out;
}

export function parseScoreReply(content) {
  const cleaned = stripThinkBlocks(content);
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start < 0 || end <= start) {
    throw new Error("AI 没有返回评分，请换一个模型或手动选择象限");
  }
  let v;
  try {
    v = JSON.parse(cleaned.slice(start, end + 1));
  } catch {
    throw new Error("AI 返回的评分格式无法解析");
  }
  const imp = Number(v.importance);
  const urg = Number(v.urgency);
  if (!Number.isFinite(imp)) throw new Error("AI 返回结果缺少重要性评分");
  if (!Number.isFinite(urg)) throw new Error("AI 返回结果缺少紧急性评分");
  return {
    importance: Math.max(0, Math.min(4, imp)),
    urgency: Math.max(0, Math.min(4, urg)),
  };
}

function buildSystemPrompt(capabilities) {
  const cap = String(capabilities || "").trim();
  return cap
    ? `${BASE_PROMPT}\n\nUser-defined model role / decision preferences:\n${cap}`
    : BASE_PROMPT;
}

function buildClassification(importance, urgency, impBias = 0, urgBias = 0) {
  const importance_score = Math.max(0, Math.min(4, importance + impBias));
  const urgency_score = Math.max(0, Math.min(4, urgency + urgBias));
  return {
    quadrant: scoresToQuadrant(importance_score, urgency_score),
    priority: computePriority(importance_score, urgency_score),
    importance_score,
    urgency_score,
    importance_label: labelFor(importance_score, IMPORTANCE_LABELS),
    urgency_label: labelFor(urgency_score, URGENCY_LABELS),
  };
}

function getCalibrationBias(db) {
  try {
    const rows = prepareStmt(
      db,
      "SELECT ai_importance, ai_urgency, user_importance, user_urgency FROM feedback ORDER BY id DESC LIMIT 20",
    ).all();
    if (!rows.length) return { impBias: 0, urgBias: 0 };
    const imp = rows.reduce((s, r) => s + (r.user_importance - r.ai_importance), 0) / rows.length;
    const urg = rows.reduce((s, r) => s + (r.user_urgency - r.ai_urgency), 0) / rows.length;
    return {
      impBias: Math.max(-1, Math.min(1, imp * 0.5)),
      urgBias: Math.max(-1, Math.min(1, urg * 0.5)),
    };
  } catch {
    return { impBias: 0, urgBias: 0 };
  }
}

export async function classifyWithDb(db, description, options = {}) {
  const { fetchImpl = globalThis.fetch } = options;
  const cfg = readAiConfig(db, options);
  const { impBias, urgBias } = getCalibrationBias(db);
  const today = new Date().toISOString().slice(0, 10);
  const systemPrompt = buildSystemPrompt(cfg.capabilities);

  if (cfg.provider === "openai") {
    if (!cfg.base_url || !cfg.model) {
      throw new Error("请先配置决策模型的接口地址（含端口）和模型名称");
    }
    const url = normalizeOpenAiEndpoint(cfg.base_url);
    const slot = providerKeySlot("openai");
    const key = resolveApiKey(db, "openai", options);
    const keyInKeyringOnly = !key && getSetting(db, `${slot}_set`) === "1";
    const headers = { "Content-Type": "application/json" };
    if (key) headers.Authorization = `Bearer ${key}`;
    const res = await fetchImpl(url, {
      method: "POST",
      headers,
      body: JSON.stringify({
        model: cfg.model,
        temperature: 0,
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: `Today is ${today}.\n\n${description}` },
        ],
      }),
    });
    if (!res.ok) {
      if ((res.status === 401 || res.status === 403) && keyInKeyringOnly) {
        throw new Error(keyringUnavailableMessage("openai", res.status));
      }
      const txt = (await res.text().catch(() => "")).slice(0, 300);
      throw new Error(`API 返回错误 ${res.status}: ${txt}`);
    }
    const v = await res.json();
    const rawContent = v?.choices?.[0]?.message?.content;
    const content =
      typeof rawContent === "string"
        ? rawContent
        : Array.isArray(rawContent)
          ? rawContent.map((p) => p?.text || "").join("\n")
          : typeof v?.output_text === "string"
            ? v.output_text
            : "";
    if (!content.trim()) throw new Error("AI 返回内容为空");
    const { importance, urgency } = parseScoreReply(content);
    return buildClassification(importance, urgency, impBias, urgBias);
  }

  if (cfg.provider === "anthropic") {
    if (!cfg.model) throw new Error("请先填写 Anthropic 模型名称");
    const url = normalizeAnthropicEndpoint(cfg.base_url || DEFAULT_ANTHROPIC_URL);
    const slot = providerKeySlot("anthropic");
    const key = resolveApiKey(db, "anthropic", options);
    const keyInKeyringOnly = !key && getSetting(db, `${slot}_set`) === "1";
    if (!key && !cfg.base_url && keyInKeyringOnly) {
      throw new Error(keyringUnavailableMessage("anthropic"));
    }
    const headers = {
      "Content-Type": "application/json",
      "anthropic-version": "2023-06-01",
    };
    if (key) headers["x-api-key"] = key;
    const res = await fetchImpl(url, {
      method: "POST",
      headers,
      body: JSON.stringify({
        model: cfg.model,
        max_tokens: 256,
        temperature: 0,
        system: systemPrompt,
        messages: [{ role: "user", content: `Today is ${today}.\n\n${description}` }],
      }),
    });
    if (!res.ok) {
      if ((res.status === 401 || res.status === 403) && keyInKeyringOnly) {
        throw new Error(keyringUnavailableMessage("anthropic", res.status));
      }
      const txt = (await res.text().catch(() => "")).slice(0, 300);
      throw new Error(`Anthropic API 返回错误 ${res.status}: ${txt}`);
    }
    const v = await res.json();
    const content = Array.isArray(v?.content)
      ? v.content.filter((b) => typeof b?.text === "string").map((b) => b.text).join("\n")
      : "";
    if (!content.trim()) throw new Error("AI 返回内容为空");
    const { importance, urgency } = parseScoreReply(content);
    return buildClassification(importance, urgency, impBias, urgBias);
  }

  const endpoint = cfg.base_url || DEFAULT_JEVAI_URL;
  const model = cfg.model || DEFAULT_JEVAI_MODEL;
  const slot = providerKeySlot("jevai");
  const key = resolveApiKey(db, "jevai", options);
  const keyInKeyringOnly = !key && getSetting(db, `${slot}_set`) === "1";
  if (!key && !cfg.base_url) {
    if (keyInKeyringOnly) {
      throw new Error(keyringUnavailableMessage("jevai"));
    }
    throw new Error("尚未配置决策模型 API Key 或自定义接口地址");
  }
  const capBlock = cfg.capabilities
    ? `\n\nDecision preferences / model profile:\n${cfg.capabilities}`
    : "";
  const headers = { "Content-Type": "application/json" };
  if (key) headers.Authorization = `Bearer ${key}`;
  const res = await fetchImpl(endpoint, {
    method: "POST",
    headers,
    body: JSON.stringify({
      state: `Today is ${today}. Judge any dates or deadlines relative to today.${capBlock}\n\n${description}`,
      model,
      questions: {
        importance: { type: "score", instructions: "How important is this task to key goals?" },
        urgency: { type: "score", instructions: "How urgent is this task?" },
      },
    }),
  });
  if (!res.ok) {
    if ((res.status === 401 || res.status === 403) && keyInKeyringOnly) {
      throw new Error(keyringUnavailableMessage("jevai", res.status));
    }
    const txt = (await res.text().catch(() => "")).slice(0, 300);
    throw new Error(`API 返回错误 ${res.status}: ${txt}`);
  }
  const v = await res.json();
  const imp = Number(v?.answers?.importance?.score);
  const urg = Number(v?.answers?.urgency?.score);
  if (!Number.isFinite(imp) || !Number.isFinite(urg)) {
    throw new Error("AI 返回结果缺少评分");
  }
  return buildClassification(imp, urg, impBias, urgBias);
}
