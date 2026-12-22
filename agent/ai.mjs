import { computePriority, scoresToQuadrant } from "./db.mjs";

const IMPORTANCE_LABELS = ["极低", "较低", "中等", "较高", "极高"];
const URGENCY_LABELS = ["不紧急", "较缓", "一般", "较紧急", "非常紧急"];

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

function getSetting(db, key) {
  const row = db.conn.prepare("SELECT value FROM settings WHERE key = ?").get(key);
  return row ? String(row.value) : null;
}

function setSetting(db, key, value) {
  db.conn.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)").run(key, String(value));
}

function deleteSetting(db, key) {
  db.conn.prepare("DELETE FROM settings WHERE key = ?").run(key);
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

function isSecretSet(db, name) {
  const flag = getSetting(db, `${name}_set`);
  if (flag === "1") return true;
  const val = getSetting(db, name);
  return Boolean(val && val.trim());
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

export function readAiConfig(db) {
  const rawProvider = getSetting(db, "ai_provider");
  const base_url = getSetting(db, "ai_base_url") || "";
  const model = getSetting(db, "ai_model") || "";
  const capabilities = getSetting(db, "ai_capabilities") || "";
  const saved_at = Number(getSetting(db, "ai_saved_at") || 0) || 0;

  const openai_key_configured = isSecretSet(db, "openai_api_key");
  const anthropic_key_configured = isSecretSet(db, "anthropic_api_key");
  const jevai_key_configured = isSecretSet(db, "api_key");
  const provider =
    normalizeProviderName(rawProvider) ||
    inferProvider(base_url, model) ||
    (jevai_key_configured && !openai_key_configured && !anthropic_key_configured
      ? "jevai"
      : anthropic_key_configured && !openai_key_configured
        ? "anthropic"
        : "openai");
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
    supported_providers: ["openai", "anthropic", "jevai"],
  };
}

export function applyAiConfigPatch(db, patch = {}) {
  const cur = readAiConfig(db);
  let provider;
  if (patch.provider !== undefined && patch.provider !== null && String(patch.provider).trim() !== "") {
    provider = normalizeProviderName(patch.provider);
    if (!provider) {
      throw new Error(`未知的 AI 协议: ${patch.provider}（支持 openai / anthropic / jevai）`);
    }
  } else {
    provider =
      inferProvider(patch.base_url, patch.model) ||
      (patch.port !== undefined && patch.port !== null ? "openai" : cur.provider);
  }

  let baseUrl;
  if (patch.base_url !== undefined && patch.base_url !== null) {
    baseUrl = String(patch.base_url).trim();
    if (baseUrl) validateHttpUrl(baseUrl);
  } else if (patch.port !== undefined && patch.port !== null && String(patch.port).trim() !== "") {
    baseUrl = buildUrlFromPort(provider, patch.host, patch.port, patch.path);
    validateHttpUrl(baseUrl);
  } else {
    baseUrl = cur.base_url;
  }

  const model =
    patch.model !== undefined && patch.model !== null ? String(patch.model).trim() : cur.model;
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

  setSetting(db, "ai_provider", provider);
  setSetting(db, "ai_base_url", baseUrl);
  setSetting(db, "ai_model", model);
  setSetting(db, "ai_capabilities", capabilities);

  const slot = providerKeySlot(provider);
  if (patch.clear_api_key) {
    deleteSetting(db, slot);
    deleteSetting(db, `${slot}_set`);
  } else if (typeof patch.api_key === "string" && patch.api_key.trim()) {
    // Standalone Node process stores the key in SQLite; desktop startup migrates it into OS keyring.
    setSetting(db, slot, patch.api_key.trim());
    setSetting(db, `${slot}_set`, "1");
    setSetting(db, "secrets_plaintext", "1");
  }

  setSetting(db, "ai_saved_at", String(Date.now()));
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
    const rows = db.conn
      .prepare(
        "SELECT ai_importance, ai_urgency, user_importance, user_urgency FROM feedback ORDER BY id DESC LIMIT 20",
      )
      .all();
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

export async function classifyWithDb(db, description, { fetchImpl = globalThis.fetch } = {}) {
  const cfg = readAiConfig(db);
  const { impBias, urgBias } = getCalibrationBias(db);
  const today = new Date().toISOString().slice(0, 10);
  const systemPrompt = buildSystemPrompt(cfg.capabilities);

  if (cfg.provider === "openai") {
    if (!cfg.base_url || !cfg.model) {
      throw new Error("请先配置决策模型的接口地址（含端口）和模型名称");
    }
    const url = normalizeOpenAiEndpoint(cfg.base_url);
    const key = getSetting(db, "openai_api_key");
    const headers = { "Content-Type": "application/json" };
    if (key && key.trim()) headers.Authorization = `Bearer ${key.trim()}`;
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
    const key = getSetting(db, "anthropic_api_key");
    const headers = {
      "Content-Type": "application/json",
      "anthropic-version": "2023-06-01",
    };
    if (key && key.trim()) headers["x-api-key"] = key.trim();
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
  const key = getSetting(db, "api_key");
  if (!key && !cfg.base_url) {
    throw new Error("尚未配置决策模型 API Key 或自定义接口地址");
  }
  const capBlock = cfg.capabilities
    ? `\n\nDecision preferences / model profile:\n${cfg.capabilities}`
    : "";
  const headers = { "Content-Type": "application/json" };
  if (key && key.trim()) headers.Authorization = `Bearer ${key.trim()}`;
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
