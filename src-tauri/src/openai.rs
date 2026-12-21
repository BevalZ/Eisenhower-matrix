//! Dynamic decision model clients:
//! - OpenAI-compatible chat completions (OpenAI, DeepSeek, Qwen, Moonshot, OpenRouter, Gemini compatible, vLLM, LM Studio, local Ollama, any custom port)
//! - Anthropic Messages API (Claude official or Anthropic-compatible proxies/ports)

use serde_json::{json, Value};

use crate::jevai::classification;
use crate::models::*;

const TIMEOUT: std::time::Duration = std::time::Duration::from_secs(60);

const BASE_PROMPT: &str = "You rate tasks for an Eisenhower matrix. Reply with JSON only: \
{\"importance\": <0-4>, \"urgency\": <0-4>}. \
importance: 0 trivial, 1 minor, 2 moderate, 3 significant for key goals, 4 critical. \
urgency: 0 no deadline, 1 can wait weeks, 2 due in a few days, 3 due within 24-48 hours, \
4 must be done now or overdue. The task may be written in Chinese.";

fn build_system_prompt(capabilities: Option<&str>) -> String {
    let cap = capabilities.map(str::trim).unwrap_or("");
    if cap.is_empty() {
        BASE_PROMPT.to_string()
    } else {
        format!(
            "{BASE_PROMPT}\n\nUser-defined model role / decision preferences:\n{cap}"
        )
    }
}

pub fn normalize_openai_endpoint(base_url: &str) -> String {
    let trimmed = base_url.trim().trim_end_matches('/');
    if trimmed.ends_with("/chat/completions") || trimmed.ends_with("/responses") {
        return trimmed.to_string();
    }
    if let Ok(parsed) = reqwest::Url::parse(trimmed) {
        if parsed.path().is_empty() || parsed.path() == "/" {
            return format!("{trimmed}/v1/chat/completions");
        }
    }
    format!("{trimmed}/chat/completions")
}

pub fn normalize_anthropic_endpoint(base_url: &str) -> String {
    let trimmed = base_url.trim().trim_end_matches('/');
    if trimmed.ends_with("/messages") {
        return trimmed.to_string();
    }
    if trimmed.ends_with("/v1") {
        return format!("{trimmed}/messages");
    }
    format!("{trimmed}/v1/messages")
}

pub async fn classify(
    base_url: &str,
    api_key: Option<&str>,
    model: &str,
    capabilities: Option<&str>,
    description: &str,
    imp_bias: f64,
    urg_bias: f64,
) -> Result<ClassificationResult, String> {
    let url = normalize_openai_endpoint(base_url);
    let today = chrono::Local::now().format("%Y-%m-%d (%A)");
    let system_prompt = build_system_prompt(capabilities);
    let body = json!({
        "model": model,
        "temperature": 0,
        "messages": [
            { "role": "system", "content": system_prompt },
            { "role": "user", "content": format!("Today is {today}.\n\n{description}") }
        ]
    });
    let mut req = crate::http::client()?.post(&url).timeout(TIMEOUT).json(&body);
    if let Some(key) = api_key.map(str::trim).filter(|k| !k.is_empty()) {
        req = req.bearer_auth(key);
    }
    let resp = req.send().await.map_err(|e| {
        if e.is_timeout() {
            "AI 服务响应超时，请稍后重试".to_string()
        } else {
            format!("请求失败: {e}")
        }
    })?;
    if !resp.status().is_success() {
        let status = resp.status();
        let text = resp.text().await.unwrap_or_default();
        return Err(format!(
            "API 返回错误 {status}: {}",
            text.chars().take(300).collect::<String>()
        ));
    }
    let v: Value = resp.json().await.map_err(|e| e.to_string())?;
    let content = extract_openai_text(&v).ok_or("AI 返回内容为空")?;
    let (importance, urgency) = parse_reply(&content)?;
    Ok(classification(importance, urgency, imp_bias, urg_bias))
}

pub async fn classify_anthropic(
    base_url: &str,
    api_key: Option<&str>,
    model: &str,
    capabilities: Option<&str>,
    description: &str,
    imp_bias: f64,
    urg_bias: f64,
) -> Result<ClassificationResult, String> {
    let endpoint_base = if base_url.trim().is_empty() {
        "https://api.anthropic.com"
    } else {
        base_url
    };
    let url = normalize_anthropic_endpoint(endpoint_base);
    let today = chrono::Local::now().format("%Y-%m-%d (%A)");
    let system_prompt = build_system_prompt(capabilities);
    let body = json!({
        "model": model,
        "max_tokens": 256,
        "temperature": 0,
        "system": system_prompt,
        "messages": [
            { "role": "user", "content": format!("Today is {today}.\n\n{description}") }
        ]
    });

    let mut req = crate::http::client()?
        .post(&url)
        .timeout(TIMEOUT)
        .header("anthropic-version", "2023-06-01")
        .json(&body);
    if let Some(key) = api_key.map(str::trim).filter(|k| !k.is_empty()) {
        req = req.header("x-api-key", key);
    }
    let resp = req.send().await.map_err(|e| {
        if e.is_timeout() {
            "AI 服务响应超时，请稍后重试".to_string()
        } else {
            format!("请求失败: {e}")
        }
    })?;
    if !resp.status().is_success() {
        let status = resp.status();
        let text = resp.text().await.unwrap_or_default();
        return Err(format!(
            "Anthropic API 返回错误 {status}: {}",
            text.chars().take(300).collect::<String>()
        ));
    }
    let v: Value = resp.json().await.map_err(|e| e.to_string())?;
    let content = extract_anthropic_text(&v).ok_or("AI 返回内容为空")?;
    let (importance, urgency) = parse_reply(&content)?;
    Ok(classification(importance, urgency, imp_bias, urg_bias))
}

fn extract_openai_text(v: &Value) -> Option<String> {
    if let Some(s) = v["choices"][0]["message"]["content"].as_str() {
        if !s.trim().is_empty() {
            return Some(s.to_string());
        }
    }
    if let Some(arr) = v["choices"][0]["message"]["content"].as_array() {
        let joined = arr
            .iter()
            .filter_map(|p| p["text"].as_str())
            .collect::<Vec<_>>()
            .join("\n");
        if !joined.trim().is_empty() {
            return Some(joined);
        }
    }
    // Compatible with Responses-style payloads if user points directly to /responses
    if let Some(s) = v["output_text"].as_str() {
        if !s.trim().is_empty() {
            return Some(s.to_string());
        }
    }
    None
}

fn extract_anthropic_text(v: &Value) -> Option<String> {
    if let Some(arr) = v["content"].as_array() {
        let joined = arr
            .iter()
            .filter(|b| b["type"].as_str() == Some("text") || b["text"].is_string())
            .filter_map(|b| b["text"].as_str())
            .collect::<Vec<_>>()
            .join("\n");
        if !joined.trim().is_empty() {
            return Some(joined);
        }
    }
    None
}

/// Remove `<think>...</think>` blocks produced by reasoning models (DeepSeek-R1, Qwen3, QwQ)
/// so braces inside chain-of-thought do not corrupt JSON extraction.
fn strip_think_blocks(raw: &str) -> String {
    let mut out = raw.to_string();
    while let Some(start) = out.find("<think>") {
        if let Some(end_rel) = out[start..].find("</think>") {
            let end = start + end_rel + "</think>".len();
            out.replace_range(start..end, "");
        } else {
            out.truncate(start);
            break;
        }
    }
    out
}

/// Pull the scores out of the model reply; tolerates code fences, reasoning tags, and extra text.
fn parse_reply(content: &str) -> Result<(f64, f64), String> {
    let cleaned = strip_think_blocks(content);
    let start = cleaned.find('{');
    let end = cleaned.rfind('}');
    let json = match (start, end) {
        (Some(s), Some(e)) if s < e => &cleaned[s..=e],
        _ => return Err("AI 没有返回评分，请换一个模型或手动选择象限".into()),
    };
    let v: Value = serde_json::from_str(json).map_err(|_| "AI 返回的评分格式无法解析".to_string())?;
    let score = |key: &str, label: &str| {
        v[key]
            .as_f64()
            .filter(|s| s.is_finite())
            .map(|s| s.clamp(0.0, 4.0))
            .ok_or_else(|| format!("AI 返回结果缺少{label}评分"))
    };
    Ok((score("importance", "重要性")?, score("urgency", "紧急性")?))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_openai_and_anthropic_endpoints() {
        assert_eq!(
            normalize_openai_endpoint("http://127.0.0.1:11434"),
            "http://127.0.0.1:11434/v1/chat/completions"
        );
        assert_eq!(
            normalize_openai_endpoint("http://127.0.0.1:11434/v1/"),
            "http://127.0.0.1:11434/v1/chat/completions"
        );
        assert_eq!(
            normalize_openai_endpoint("http://127.0.0.1:8000/v1/chat/completions"),
            "http://127.0.0.1:8000/v1/chat/completions"
        );
        assert_eq!(
            normalize_anthropic_endpoint("https://api.anthropic.com"),
            "https://api.anthropic.com/v1/messages"
        );
        assert_eq!(
            normalize_anthropic_endpoint("http://127.0.0.1:8080/v1"),
            "http://127.0.0.1:8080/v1/messages"
        );
    }

    #[test]
    fn parses_plain_fenced_and_reasoning_replies() {
        assert_eq!(
            parse_reply(r#"{"importance": 3, "urgency": 1}"#).unwrap(),
            (3.0, 1.0)
        );
        let fenced = "```json\n{\"importance\": 2.5, \"urgency\": 9}\n```";
        assert_eq!(parse_reply(fenced).unwrap(), (2.5, 4.0));
        let reasoning = "<think>considering {draft: 1} before final answer</think>\n{\"importance\": 3.5, \"urgency\": 2.0}";
        assert_eq!(parse_reply(reasoning).unwrap(), (3.5, 2.0));
    }

    #[test]
    fn rejects_replies_without_scores() {
        assert!(parse_reply("I think it is important").is_err());
        assert!(parse_reply(r#"{"importance": 3}"#).is_err());
    }

    #[test]
    fn extracts_anthropic_text_blocks() {
        let v = json!({
            "content": [
                { "type": "thinking", "thinking": "internal" },
                { "type": "text", "text": "{\"importance\": 4, \"urgency\": 3}" }
            ]
        });
        assert_eq!(
            extract_anthropic_text(&v).as_deref(),
            Some("{\"importance\": 4, \"urgency\": 3}")
        );
    }
}
