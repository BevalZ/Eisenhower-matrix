mod batch_guard;
mod models;
mod workspace;
mod planning;
mod db;
mod http;
mod jevai;
mod openai;
mod secrets;

mod webdav;
mod sync;
mod agent;
mod updater;
mod binding;

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;

use agent::AgentControl;
use models::*;
use db::Db;
use sync::SyncControl;
use tauri::Manager;

struct AppState {
    db: Arc<Db>,
    sync: Arc<SyncControl>,
    agent: Arc<AgentControl>,
    data_dir: PathBuf,
}

// SQLite and its mutex may wait for disk/sync. Keep that work off the window thread.
async fn run_db<T: Send + 'static>(
    state: tauri::State<'_, AppState>,
    operation: impl FnOnce(&Db) -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    let db = Arc::clone(&state.db);
    tauri::async_runtime::spawn_blocking(move || operation(&db))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn get_tasks(state: tauri::State<'_, AppState>, ids: Option<Vec<i64>>) -> Result<Vec<Task>, String> {
    run_db(state, move |db| match ids {
        Some(ids) => db.get_tasks_by_ids(&ids),
        None => db.get_tasks(),
    }).await
}

/// Incremental read for the board: the frontend passes the cursor it got last time and only
/// receives rows written since (or a full snapshot when the cursor no longer applies).
#[tauri::command]
async fn get_tasks_delta(
    generation: Option<u64>,
    watermark: Option<i64>,
    state: tauri::State<'_, AppState>,
) -> Result<TaskDelta, String> {
    run_db(state, move |db| db.get_tasks_delta(generation, watermark)).await
}

#[tauri::command]
async fn task_workspace(id: Option<i64>, references: Option<bool>, state: tauri::State<'_, AppState>) -> Result<serde_json::Value, String> {
    run_db(state, move |db| {
        let groups = db.groups()?;
        let (notes,events) = if let Some(id) = id {
            (db.notes(id,false,-1,0)?,db.get_task_events(id,200)?)
        } else { (Vec::new(),Vec::new()) };
        let references = if references.unwrap_or(false) { db.reference_notes(-1,0)? } else { Vec::new() };
        Ok(serde_json::json!({ "groups":groups, "notes":notes, "events":events, "references":references }))
    }).await
}

#[tauri::command]
async fn save_task_note(id:i64,edit:Option<(String,i64,String)>,note:Option<NoteInput>,state:tauri::State<'_,AppState>) -> Result<(),String> {
    run_db(state, move |db|db.save_note(id,edit,note)).await
}

#[tauri::command]
async fn workspace_batch(ops: Vec<AgentBatchOp>, preview: bool, preconditions: Option<batch_guard::Preconditions>,
    idempotency_key: Option<String>, state:tauri::State<'_,AppState>) -> Result<serde_json::Value,String> {
    run_db(state, move |db| {
        if preview { serde_json::to_value(db.preview_batch_ops(&ops)?) }
        else { serde_json::to_value(db.commit_batch(&ops, preconditions.as_ref(), idempotency_key.as_deref())?) }.map_err(|e|e.to_string())
    }).await
}

#[tauri::command]
async fn create_task(input: TaskInput, state: tauri::State<'_, AppState>) -> Result<Task, String> {
    run_db(state, move |db| db.create_task(&input)).await
}

#[tauri::command]
async fn toggle_task_done(id: i64, state: tauri::State<'_, AppState>) -> Result<Option<Task>, String> {
    run_db(state, move |db| db.toggle_done(id)).await
}

#[tauri::command]
async fn delete_task(id: i64, state: tauri::State<'_, AppState>) -> Result<(), String> {
    run_db(state, move |db| db.delete_task(id)).await
}

#[tauri::command]
async fn delete_tasks_batch(
    ids: Vec<i64>,
    state: tauri::State<'_, AppState>,
) -> Result<Vec<i64>, String> {
    run_db(state, move |db| db.delete_tasks_batch(&ids)).await
}

#[tauri::command]
async fn update_task(input: TaskUpdate, state: tauri::State<'_, AppState>) -> Result<(), String> {
    run_db(state, move |db| db.update_task(&input)).await
}

#[tauri::command]
async fn reorder_tasks(moves: Vec<TaskMove>, state: tauri::State<'_, AppState>) -> Result<(), String> {
    run_db(state, move |db| db.reorder_tasks(&moves)).await
}

#[tauri::command]
async fn clear_done_tasks(state: tauri::State<'_, AppState>) -> Result<Vec<i64>, String> {
    run_db(state, Db::clear_done).await
}

#[tauri::command]
async fn restore_tasks(ids: Vec<i64>, state: tauri::State<'_, AppState>) -> Result<usize, String> {
    run_db(state, move |db| db.restore_tasks(&ids)).await
}

#[tauri::command]
async fn get_stats(state: tauri::State<'_, AppState>) -> Result<StatsSummary, String> {
    run_db(state, Db::get_stats).await
}

// ---- Settings ----

#[tauri::command]
async fn get_settings(state: tauri::State<'_, AppState>) -> Result<Settings, String> {
    run_db(state, read_settings).await
}

fn read_settings(db: &Db) -> Result<Settings, String> {
    let map = db.get_all_settings()?;
    let theme = map.get("theme").cloned().unwrap_or_else(|| "light".into());
    let webdav_configured = map.contains_key("webdav_url");
    let view = read_ai_config_view_from_map(&map);
    Ok(Settings {
        api_key_configured: view.configured,
        theme,
        webdav_configured,
        ai_provider: view.provider,
        ai_base_url: view.base_url,
        ai_model: view.model,
        ai_capabilities: view.capabilities,
        ai_profiles: view.profiles,
        jevai_key_configured: view.jevai_key_configured,
        openai_key_configured: view.openai_key_configured,
        anthropic_key_configured: view.anthropic_key_configured,
        secrets_stored_in_plaintext: secrets::stored_in_plaintext_from_map(&map),
        sync_ai_key: map.get("sync_ai_key").map(String::as_str) != Some("0"),
        daily_triage_prompt: map.get("daily_triage_prompt").map(String::as_str) != Some("0"),
        desktop_notifications: map.get("desktop_notifications").map(String::as_str) != Some("0"),
    })
}

/// 是否在每日首次打开应用时轻提示「今日聚焦（Daily Triage）」。
#[tauri::command]
async fn set_daily_triage_prompt(
    enabled: bool,
    state: tauri::State<'_, AppState>,
) -> Result<(), String> {
    run_db(state, move |db| {
        db.set_setting("daily_triage_prompt", if enabled { "1" } else { "0" })
    })
    .await
}

/// 是否在应用后台时对 1 小时内截止或已逾期任务发送系统桌面通知。
#[tauri::command]
async fn set_desktop_notifications(
    enabled: bool,
    state: tauri::State<'_, AppState>,
) -> Result<(), String> {
    run_db(state, move |db| {
        db.set_setting("desktop_notifications", if enabled { "1" } else { "0" })
    })
    .await
}

/// 是否把 AI 配置（含 API Key）一起同步到 WebDAV / 对端。
#[tauri::command]
async fn set_sync_ai_key(
    enabled: bool,
    state: tauri::State<'_, AppState>,
) -> Result<(), String> {
    run_db(state, move |db| db.set_sync_ai_key(enabled)).await
}

/// (provider, base_url, model, capabilities)
fn ai_settings_from_map(map: &HashMap<String, String>) -> (String, String, String, String) {
    let raw_provider = map.get("ai_provider").map(String::as_str);
    let base_url = map.get("ai_base_url").cloned().unwrap_or_default();
    let model = map.get("ai_model").cloned().unwrap_or_default();
    let capabilities = map.get("ai_capabilities").cloned().unwrap_or_default();
    let provider = match raw_provider.map(str::trim).filter(|s| !s.is_empty()) {
        Some(p) => normalize_provider_name(p).unwrap_or_else(|| "openai".into()),
        None => {
            if let Some(inferred) = infer_provider(&base_url, &model) {
                inferred
            } else if secrets::is_set_from_map(map, secrets::API_KEY)
                && !secrets::is_set_from_map(map, secrets::OPENAI_API_KEY)
                && !secrets::is_set_from_map(map, secrets::ANTHROPIC_API_KEY)
            {
                "jevai".into()
            } else if secrets::is_set_from_map(map, secrets::ANTHROPIC_API_KEY)
                && !secrets::is_set_from_map(map, secrets::OPENAI_API_KEY)
            {
                "anthropic".into()
            } else {
                "openai".into()
            }
        }
    };
    (provider, base_url, model, capabilities)
}

/// (provider, base_url, model, capabilities)
fn ai_settings(db: &Db) -> Result<(String, String, String, String), String> {
    let map = db.get_all_settings()?;
    Ok(ai_settings_from_map(&map))
}

fn normalize_provider_name(raw: &str) -> Option<String> {
    match raw.trim().to_lowercase().as_str() {
        "openai" | "openai-compatible" | "openai_compatible" | "ollama" | "deepseek" | "vllm" | "local" | "custom" => {
            Some("openai".into())
        }
        "anthropic" | "claude" => Some("anthropic".into()),
        "jevai" | "typesafe" | "systemone" => Some("jevai".into()),
        _ => None,
    }
}

fn infer_provider(base_url: &str, model: &str) -> Option<String> {
    let url_l = base_url.to_lowercase();
    let model_l = model.to_lowercase();
    if url_l.contains("anthropic.com") || model_l.starts_with("claude-") {
        return Some("anthropic".into());
    }
    if url_l.contains("typesafe.ai") || url_l.contains("/systemone") || model_l.starts_with("jev-") {
        return Some("jevai".into());
    }
    if !base_url.trim().is_empty() {
        return Some("openai".into());
    }
    None
}

fn build_url_from_port(provider: &str, host: Option<&str>, port: u16, path: Option<&str>) -> String {
    let h = host
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("127.0.0.1");
    let scheme_host = if h.starts_with("http://") || h.starts_with("https://") {
        if let Ok(mut parsed) = reqwest::Url::parse(h) {
            if parsed.port().is_none() {
                let _ = parsed.set_port(Some(port));
            }
            parsed.as_str().trim_end_matches('/').to_string()
        } else {
            h.trim_end_matches('/').to_string()
        }
    } else {
        format!("http://{h}:{port}")
    };
    let clean_path = path
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|p| {
            if p.starts_with('/') {
                p.to_string()
            } else {
                format!("/{p}")
            }
        })
        .unwrap_or_else(|| match provider {
            "anthropic" => String::new(),
            "jevai" => "/v1/systemone".into(),
            _ => "/v1".into(),
        });
    format!("{scheme_host}{clean_path}")
}

fn validate_http_url(url: &str) -> Result<(), String> {
    let parsed = reqwest::Url::parse(url).map_err(|_| "接口地址无效".to_string())?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err("接口地址需要以 http:// 或 https:// 开头".into());
    }
    Ok(())
}

const AI_PROVIDERS: [&str; 3] = ["openai", "anthropic", "jevai"];

fn ai_profile_base_url_key(provider: &str) -> String {
    format!("ai_profile_{provider}_base_url")
}

fn ai_profile_model_key(provider: &str) -> String {
    format!("ai_profile_{provider}_model")
}

fn read_ai_profiles_from_map(
    map: &HashMap<String, String>,
    active_provider: &str,
    active_base_url: &str,
    active_model: &str,
) -> HashMap<String, AiProviderProfile> {
    let mut profiles = HashMap::new();
    for provider in AI_PROVIDERS {
        let base_url = match map.get(&ai_profile_base_url_key(provider)) {
            Some(v) => v.clone(),
            None if provider == active_provider => active_base_url.to_string(),
            None => String::new(),
        };
        let model = match map.get(&ai_profile_model_key(provider)) {
            Some(v) => v.clone(),
            None if provider == active_provider => active_model.to_string(),
            None => String::new(),
        };
        profiles.insert(provider.to_string(), AiProviderProfile { base_url, model });
    }
    profiles
}

fn read_ai_config_view_from_map(map: &HashMap<String, String>) -> AgentAiConfigView {
    let (provider, base_url, model, capabilities) = ai_settings_from_map(map);
    let profiles = read_ai_profiles_from_map(map, &provider, &base_url, &model);
    let saved_at = map
        .get("ai_saved_at")
        .and_then(|v| v.parse::<i64>().ok())
        .unwrap_or(0);
    let jevai_key = secrets::is_set_from_map(map, secrets::API_KEY);
    let openai_key = secrets::is_set_from_map(map, secrets::OPENAI_API_KEY);
    let anthropic_key = secrets::is_set_from_map(map, secrets::ANTHROPIC_API_KEY);
    let active_key = match provider.as_str() {
        "openai" => openai_key,
        "anthropic" => anthropic_key,
        _ => jevai_key,
    };
    let configured = match provider.as_str() {
        "openai" => !base_url.trim().is_empty() && !model.trim().is_empty(),
        "anthropic" => !model.trim().is_empty() && (anthropic_key || !base_url.trim().is_empty()),
        _ => jevai_key || !base_url.trim().is_empty(),
    };
    AgentAiConfigView {
        provider,
        base_url,
        model,
        capabilities,
        profiles,
        configured,
        api_key_configured: active_key,
        openai_key_configured: openai_key,
        anthropic_key_configured: anthropic_key,
        jevai_key_configured: jevai_key,
        saved_at,
        supported_providers: vec!["openai".into(), "anthropic".into(), "jevai".into()],
    }
}

pub(crate) fn read_ai_config_view(db: &Db) -> Result<AgentAiConfigView, String> {
    let map = db.get_all_settings()?;
    Ok(read_ai_config_view_from_map(&map))
}

pub(crate) fn apply_ai_config_patch(
    db: &Db,
    patch: AgentAiConfigPatch,
) -> Result<AgentAiConfigView, String> {
    let map = db.get_all_settings()?;
    let (cur_provider, cur_base_url, cur_model, cur_capabilities) = ai_settings_from_map(&map);

    let raw_base_url_hint = patch.base_url.as_deref().unwrap_or("");
    let raw_model_hint = patch.model.as_deref().unwrap_or("");
    let provider = if let Some(ref p) = patch.provider {
        normalize_provider_name(p).ok_or_else(|| {
            format!("未知的 AI 协议: {p}（支持 openai / anthropic / jevai）")
        })?
    } else if let Some(inferred) = infer_provider(raw_base_url_hint, raw_model_hint) {
        inferred
    } else if patch.port.is_some() {
        "openai".into()
    } else {
        cur_provider.clone()
    };

    let switched = provider != cur_provider;
    let (fallback_base_url, fallback_model) = if switched {
        let saved_base = map
            .get(&ai_profile_base_url_key(&provider))
            .cloned()
            .unwrap_or_default();
        let saved_model = map
            .get(&ai_profile_model_key(&provider))
            .cloned()
            .unwrap_or_default();
        (saved_base, saved_model)
    } else {
        (cur_base_url.clone(), cur_model.clone())
    };

    let base_url = if let Some(ref u) = patch.base_url {
        let trimmed = u.trim().to_string();
        if !trimmed.is_empty() {
            validate_http_url(&trimmed)?;
        }
        trimmed
    } else if let Some(port) = patch.port {
        let built = build_url_from_port(&provider, patch.host.as_deref(), port, patch.path.as_deref());
        validate_http_url(&built)?;
        built
    } else {
        fallback_base_url
    };

    let model = match patch.model {
        Some(m) => m.trim().to_string(),
        None => fallback_model,
    };

    let capabilities = match patch.capabilities {
        Some(c) => c.trim().chars().take(4000).collect(),
        None => cur_capabilities,
    };

    match provider.as_str() {
        "openai" => {
            if base_url.is_empty() {
                return Err("OpenAI 兼容协议需要提供接口地址（base_url）或本地端口（port）".into());
            }
            if model.is_empty() {
                return Err("请填写模型名称（model）".into());
            }
        }
        "anthropic" => {
            if model.is_empty() {
                return Err("Anthropic 协议需要填写模型名称（model）".into());
            }
        }
        "jevai" => {}
        _ => return Err("未知的 AI 服务".into()),
    }

    let mut updates: Vec<(String, String)> = Vec::with_capacity(9);
    if switched && (!cur_base_url.trim().is_empty() || !cur_model.trim().is_empty()) {
        let old_base_key = ai_profile_base_url_key(&cur_provider);
        let old_model_key = ai_profile_model_key(&cur_provider);
        let old_has_profile = map.contains_key(&old_base_key) || map.contains_key(&old_model_key);
        if !old_has_profile {
            updates.push((old_base_key, cur_base_url.trim().to_string()));
            updates.push((old_model_key, cur_model.trim().to_string()));
        }
    }

    let saved_at = chrono::Utc::now().timestamp_millis().to_string();
    updates.push(("ai_provider".into(), provider.clone()));
    updates.push(("ai_base_url".into(), base_url.clone()));
    updates.push(("ai_model".into(), model.clone()));
    updates.push(("ai_capabilities".into(), capabilities));
    updates.push((ai_profile_base_url_key(&provider), base_url));
    updates.push((ai_profile_model_key(&provider), model));
    updates.push(("ai_saved_at".into(), saved_at));

    let pairs: Vec<(&str, &str)> = updates
        .iter()
        .map(|(k, v)| (k.as_str(), v.as_str()))
        .collect();
    db.set_settings_batch(&pairs)?;

    let key_slot = secrets::provider_key(&provider);
    if patch.clear_api_key {
        secrets::clear(db, key_slot)?;
    } else if let Some(key) = patch.api_key.as_deref().map(str::trim).filter(|k| !k.is_empty()) {
        secrets::set(db, key_slot, key)?;
    }

    read_ai_config_view(db)
}

#[tauri::command]
async fn save_ai_config(
    config: AiConfig,
    state: tauri::State<'_, AppState>,
) -> Result<(), String> {
    let patch = AgentAiConfigPatch {
        provider: Some(config.provider),
        base_url: Some(config.base_url),
        model: Some(config.model),
        capabilities: Some(config.capabilities),
        api_key: if config.api_key.trim().is_empty() {
            None
        } else {
            Some(config.api_key)
        },
        clear_api_key: config.clear_api_key,
        ..Default::default()
    };
    run_db(state, move |db| apply_ai_config_patch(db, patch).map(|_| ())).await
}


#[tauri::command]
async fn set_api_key(key: String, state: tauri::State<'_, AppState>) -> Result<(), String> {
    let trimmed = key.trim().to_string();
    if trimmed.is_empty() {
        return Err("API Key 不能为空".into());
    }
    run_db(state, move |db| {
        secrets::set(db, secrets::API_KEY, &trimmed)?;
        // 记下保存时间，同步时用它判断谁的 AI 配置更新
        db.mark_ai_saved()
    })
    .await
}

#[tauri::command]
async fn set_theme(theme: String, state: tauri::State<'_, AppState>) -> Result<(), String> {
    if theme != "light" && theme != "dark" {
        return Err("主题只能是 light 或 dark".into());
    }
    run_db(state, move |db| db.set_setting("theme", &theme)).await
}

#[tauri::command]
async fn save_webdav(
    config: WebdavConfig,
    state: tauri::State<'_, AppState>,
) -> Result<(), String> {
    let url = config.url.trim().to_string();
    webdav::validate_url(&url)?;
    let username = config.username.trim().to_string();
    let password = config.password;
    run_db(state, move |db| {
        db.set_settings_batch(&[("webdav_url", &url), ("webdav_username", &username)])?;
        // An empty password field means "keep the saved one", so re-saving the URL does not wipe it.
        if password.is_empty() {
            return Ok(());
        }
        secrets::set(db, secrets::WEBDAV_PASSWORD, &password)
    })
    .await
}

#[tauri::command]
async fn get_webdav_config(state: tauri::State<'_, AppState>) -> Result<WebdavInfo, String> {
    run_db(state, |db| {
        let map = db.get_all_settings()?;
        Ok(WebdavInfo {
            url: map.get("webdav_url").cloned().unwrap_or_default(),
            username: map.get("webdav_username").cloned().unwrap_or_default(),
            has_password: secrets::is_set_from_map(&map, secrets::WEBDAV_PASSWORD),
        })
    })
    .await
}

// ---- AI ----

pub(crate) async fn classify_with_db(
    db: &Db,
    description: &str,
) -> Result<ClassificationResult, String> {
    let (imp_bias, urg_bias) = db.get_calibration_bias()?;
    let (provider, base_url, model, capabilities) = ai_settings(db)?;
    let cap_opt = (!capabilities.trim().is_empty()).then_some(capabilities.as_str());
    match provider.as_str() {
        "openai" => {
            if base_url.trim().is_empty() || model.trim().is_empty() {
                return Err("请先在设置中或通过 Agent 配置决策模型的接口地址（含端口）和模型名称".into());
            }
            let key = secrets::get(db, secrets::OPENAI_API_KEY)?;
            openai::classify(
                &base_url,
                key.as_deref(),
                &model,
                cap_opt,
                description,
                imp_bias,
                urg_bias,
            )
            .await
        }
        "anthropic" => {
            if model.trim().is_empty() {
                return Err("请先填写 Anthropic 模型名称".into());
            }
            let key = secrets::get(db, secrets::ANTHROPIC_API_KEY)?;
            if key.is_none() && base_url.trim().is_empty() {
                return Err("请先填写 Anthropic API Key 或自定义代理地址".into());
            }
            openai::classify_anthropic(
                &base_url,
                key.as_deref(),
                &model,
                cap_opt,
                description,
                imp_bias,
                urg_bias,
            )
            .await
        }
        _ => {
            let api_key = secrets::get(db, secrets::API_KEY)?;
            if api_key.is_none() && base_url.trim().is_empty() {
                return Err("尚未配置决策模型 API Key 或自定义接口地址".into());
            }
            jevai::classify(
                api_key.as_deref(),
                (!base_url.trim().is_empty()).then_some(base_url.as_str()),
                (!model.trim().is_empty()).then_some(model.as_str()),
                cap_opt,
                description,
                imp_bias,
                urg_bias,
            )
            .await
        }
    }
}

#[tauri::command]
async fn classify_task(
    description: String,
    state: tauri::State<'_, AppState>,
) -> Result<ClassificationResult, String> {
    classify_with_db(&state.db, &description).await
}

#[tauri::command]
fn record_feedback(
    task_title: String,
    ai_importance: f64,
    ai_urgency: f64,
    ai_quadrant: i64,
    user_importance: f64,
    user_urgency: f64,
    user_quadrant: i64,
    state: tauri::State<AppState>,
) -> Result<(), String> {
    state.db.record_feedback(
        &task_title,
        ai_importance,
        ai_urgency,
        ai_quadrant,
        user_importance,
        user_urgency,
        user_quadrant,
    )
}

#[tauri::command]
fn get_learning_stats(state: tauri::State<AppState>) -> Result<LearningStats, String> {
    state.db.get_learning_stats()
}

#[tauri::command]
async fn clear_feedback(state: tauri::State<'_, AppState>) -> Result<usize, String> {
    run_db(state, Db::clear_feedback).await
}

#[tauri::command]
async fn get_ball_summary(state: tauri::State<'_, AppState>) -> Result<BallSummary, String> {
    run_db(state, Db::get_ball_summary).await
}

/// Which platform the UI is running on; the board hides desktop-only affordances (the
/// floating ball, Tailscale peer sync) when this says "android" or "ios".
#[tauri::command]
fn platform() -> String {
    if cfg!(target_os = "android") {
        "android".into()
    } else if cfg!(target_os = "ios") {
        "ios".into()
    } else if cfg!(target_os = "windows") {
        "windows".into()
    } else if cfg!(target_os = "macos") {
        "macos".into()
    } else {
        "linux".into()
    }
}

// ---- Window / Floating Ball ----

#[tauri::command]
fn minimize_to_ball(app: tauri::AppHandle) -> Result<(), String> {
    if cfg!(any(target_os = "android", target_os = "ios")) {
        return Err("手机端没有悬浮球".into());
    }
    if let Some(main) = app.get_webview_window("main") {
        main.hide().map_err(|e| e.to_string())?;
    }
    let ball = app.get_webview_window("floating-ball").ok_or("no ball")?;
    ball.show().map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
fn restore_from_ball(app: tauri::AppHandle) -> Result<(), String> {
    if let Some(ball) = app.get_webview_window("floating-ball") {
        ball.hide().map_err(|e| e.to_string())?;
    }
    let main = app.get_webview_window("main").ok_or("no main")?;
    main.show().map_err(|e| e.to_string())?;
    main.set_focus().map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
fn open_quick_capture_from_ball(app: tauri::AppHandle) -> Result<(), String> {
    use tauri::Emitter;
    if let Some(ball) = app.get_webview_window("floating-ball") {
        let _ = ball.hide();
    }
    let main = app.get_webview_window("main").ok_or("no main")?;
    main.show().map_err(|e| e.to_string())?;
    main.set_focus().map_err(|e| e.to_string())?;
    let _ = main.emit("open-quick-capture", ());
    Ok(())
}

// ---- Agent Bridge & Mini Popup ----

#[tauri::command]
fn get_agent_bridge_status(state: tauri::State<AppState>) -> Result<AgentBridgeStatus, String> {
    let enabled = state.db.get_setting("agent_bridge_enabled")?.as_deref() != Some("0");
    Ok(state.agent.status(enabled))
}

#[tauri::command]
async fn set_agent_bridge_enabled(
    enabled: bool,
    state: tauri::State<'_, AppState>,
) -> Result<AgentBridgeStatus, String> {
    state
        .db
        .set_setting("agent_bridge_enabled", if enabled { "1" } else { "0" })?;
    if enabled {
        state.agent.start(Arc::clone(&state.db), None).await
    } else {
        state.agent.stop().await;
        Ok(state.agent.status(false))
    }
}

#[tauri::command]
fn open_agent_popup(
    payload: Option<AgentPopupPayload>,
    state: tauri::State<AppState>,
) -> Result<AgentPopupPayload, String> {
    let next = payload.unwrap_or_default();
    let stored = state.agent.set_popup_payload(next);
    agent::show_popup_window(stored.always_on_top, None, None)?;
    Ok(stored)
}

#[tauri::command]
fn close_agent_popup(state: tauri::State<AppState>) -> Result<(), String> {
    state.agent.cancel_active_if_waiting();
    agent::hide_popup_window();
    Ok(())
}

#[tauri::command]
fn expand_from_agent_popup(app: tauri::AppHandle) -> Result<(), String> {
    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        let _ = app;
        Err("移动端没有独立的 Agent 迷你窗口".into())
    }
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        if let Some(popup) = app.get_webview_window("agent-popup") {
            let _ = popup.hide();
        }
        let main = app.get_webview_window("main").ok_or("no main")?;
        let _ = main.unminimize();
        main.show().map_err(|e| e.to_string())?;
        main.set_focus().map_err(|e| e.to_string())?;
        Ok(())
    }
}

#[tauri::command]
fn get_agent_popup_state(state: tauri::State<AppState>) -> AgentPopupPayload {
    state.agent.current_popup()
}

#[tauri::command]
async fn preview_agent_popup_result(
    proposals: Vec<AgentProposal>,
    state: tauri::State<'_, AppState>,
) -> Result<planning::Preview, String> {
    run_db(state, move |db| agent::preview_proposals(db, &proposals)).await
}

#[tauri::command]
async fn submit_agent_popup_result(
    input: AgentPopupSubmitInput,
    state: tauri::State<'_, AppState>,
) -> Result<AgentPopupSubmission, String> {
    let db = Arc::clone(&state.db);
    let agent = Arc::clone(&state.agent);
    tauri::async_runtime::spawn_blocking(move || agent.submit_popup(&db, input))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
fn set_agent_popup_always_on_top(enabled: bool, app: tauri::AppHandle) -> Result<(), String> {
    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        let _ = (enabled, app);
        Err("移动端不支持窗口置顶".into())
    }
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        let win = app
            .get_webview_window("agent-popup")
            .ok_or("未找到 agent-popup 窗口")?;
        win.set_always_on_top(enabled).map_err(|e| e.to_string())
    }
}

// ---- Auto-update ----

#[tauri::command]
async fn get_pending_update(state: tauri::State<'_, AppState>) -> Result<Option<UpdateInfo>, String> {
    run_db(state, updater::get_pending_update).await
}

#[tauri::command]
async fn get_update_status(state: tauri::State<'_, AppState>) -> Result<UpdateStatus, String> {
    run_db(state, updater::get_status).await
}

#[tauri::command]
async fn check_update_now(state: tauri::State<'_, AppState>) -> Result<UpdateInfo, String> {
    updater::check_latest_and_cache(&state.db).await
}

#[tauri::command]
fn set_auto_check_update(enabled: bool, state: tauri::State<AppState>) -> Result<(), String> {
    updater::set_auto_check_enabled(&state.db, enabled)
}

#[tauri::command]
fn dismiss_update(version: String, state: tauri::State<AppState>) -> Result<(), String> {
    updater::dismiss_version(&state.db, &version)
}

#[tauri::command]
fn open_release_url(url: String, app: tauri::AppHandle) -> Result<(), String> {
    use tauri_plugin_opener::OpenerExt;
    let trimmed = url.trim();
    let parsed = reqwest::Url::parse(trimmed).map_err(|_| "无效的发布链接".to_string())?;
    let host = parsed.host_str().unwrap_or("");
    let allowed = parsed.scheme() == "https"
        && (host == "github.com" || host.ends_with(".githubusercontent.com"));
    if !allowed {
        return Err("仅允许打开官方 GitHub 发布链接".into());
    }
    app.opener()
        .open_url(trimmed, None::<&str>)
        .map_err(|e| format!("无法打开浏览器：{e}"))
}

// ---- MCP & Skill Binding ----

#[tauri::command]
async fn get_agent_bindings(
    state: tauri::State<'_, AppState>,
) -> Result<AgentBindingsOverview, String> {
    let dir = state.data_dir.clone();
    tauri::async_runtime::spawn_blocking(move || binding::get_overview(&dir))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn bind_agent_target(
    target: String,
    state: tauri::State<'_, AppState>,
) -> Result<AgentBindingsOverview, String> {
    let dir = state.data_dir.clone();
    tauri::async_runtime::spawn_blocking(move || binding::bind(&dir, &target))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn unbind_agent_target(
    target: String,
    state: tauri::State<'_, AppState>,
) -> Result<AgentBindingsOverview, String> {
    let dir = state.data_dir.clone();
    tauri::async_runtime::spawn_blocking(move || binding::unbind(&dir, &target))
        .await
        .map_err(|e| e.to_string())?
}

// ---- Import / Export & Daily Auto-Backups ----

const AUTO_BACKUP_KEEP: usize = 7;

fn backups_dir(data_dir: &std::path::Path) -> PathBuf {
    data_dir.join("backups")
}

fn list_auto_backups(dir: &std::path::Path) -> Vec<String> {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut names: Vec<String> = entries
        .filter_map(|e| e.ok())
        .filter_map(|e| e.file_name().into_string().ok())
        .filter(|name| name.starts_with("auto-") && name.ends_with(".json"))
        .collect();
    names.sort_by(|a, b| b.cmp(a));
    names
}

fn write_daily_auto_backup(data_dir: &std::path::Path, db: &Db) -> Result<(), String> {
    let dir = backups_dir(data_dir);
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let today = chrono::Local::now().format("%Y-%m-%d");
    let target = dir.join(format!("auto-{today}.json"));
    if !target.exists() {
        let tasks = db.get_tasks()?;
        if !tasks.is_empty() {
            let json = db.export_all()?;
            let tmp = dir.join(format!(".auto-{today}.json.tmp"));
            std::fs::write(&tmp, json).map_err(|e| e.to_string())?;
            if let Err(err) = std::fs::rename(&tmp, &target) {
                let _ = std::fs::remove_file(&tmp);
                return Err(err.to_string());
            }
        }
    }
    let names = list_auto_backups(&dir);
    for stale in names.into_iter().skip(AUTO_BACKUP_KEEP) {
        let _ = std::fs::remove_file(dir.join(stale));
    }
    Ok(())
}

fn read_auto_backup_info(data_dir: &std::path::Path) -> AutoBackupInfo {
    let dir = backups_dir(data_dir);
    let names = list_auto_backups(&dir);
    AutoBackupInfo {
        dir: dir.display().to_string(),
        count: names.len(),
        latest: names.into_iter().next(),
    }
}

#[tauri::command]
async fn get_auto_backup_info(
    state: tauri::State<'_, AppState>,
) -> Result<AutoBackupInfo, String> {
    let dir = state.data_dir.clone();
    tauri::async_runtime::spawn_blocking(move || read_auto_backup_info(&dir))
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn open_backup_dir(
    app: tauri::AppHandle,
    state: tauri::State<'_, AppState>,
) -> Result<(), String> {
    use tauri_plugin_opener::OpenerExt;
    let dir = backups_dir(&state.data_dir);
    std::fs::create_dir_all(&dir).map_err(|e| format!("无法创建备份目录：{e}"))?;
    app.opener()
        .open_path(dir.to_string_lossy().into_owned(), None::<&str>)
        .map_err(|e| format!("无法打开备份目录：{e}"))
}

#[tauri::command]
async fn export_data(state: tauri::State<'_, AppState>) -> Result<String, String> {
    run_db(state, Db::export_all).await
}

/// Save a JSON backup through the native save dialog. Blob downloads are not reliable in
/// every platform WebView. Returns the chosen path, or None if the user cancelled.
#[tauri::command]
async fn export_to_file(
    app: tauri::AppHandle,
    state: tauri::State<'_, AppState>,
) -> Result<Option<String>, String> {
    let json = state.db.export_all()?;
    let name = format!("eisenhower-backup-{}.json", chrono::Local::now().format("%Y-%m-%d"));
    // The dialog blocks until the user answers and the write is plain disk I/O; both belong
    // on a blocking thread, not on a runtime worker shared with the rest of the commands.
    tauri::async_runtime::spawn_blocking(move || save_backup(app, name, json))
        .await
        .map_err(|e| format!("导出失败: {e}"))?
}

fn save_backup(app: tauri::AppHandle, name: String, json: String) -> Result<Option<String>, String> {
    use tauri_plugin_dialog::DialogExt;
    let Some(picked) = app
        .dialog()
        .file()
        .add_filter("JSON", &["json"])
        .set_file_name(name)
        .blocking_save_file()
    else {
        return Ok(None);
    };
    let path = picked.into_path().map_err(|e| e.to_string())?;
    std::fs::write(&path, json).map_err(|e| format!("写入文件失败: {e}"))?;
    Ok(Some(path.display().to_string()))
}

#[tauri::command]
async fn import_data(json: String, state: tauri::State<'_, AppState>) -> Result<usize, String> {
    run_db(state, move |db| db.import_all(&json)).await
}

// ---- WebDAV Sync ----

/// Saved WebDAV connection details: (url, username, password).
fn webdav_credentials(state: &AppState) -> Result<(String, String, String), String> {
    let url = state.db.get_setting("webdav_url")?.ok_or("未配置 WebDAV")?;
    let username = state.db.get_setting("webdav_username")?.unwrap_or_default();
    let password = secrets::get(&state.db, secrets::WEBDAV_PASSWORD)?.unwrap_or_default();
    Ok((url, username, password))
}

#[tauri::command]
async fn sync_to_webdav(state: tauri::State<'_, AppState>) -> Result<SyncResult, String> {
    let (url, username, password) = webdav_credentials(&state)?;
    let last_etag = state.db.get_setting("webdav_last_etag")?;
    let last_wm = state
        .db
        .get_setting("webdav_last_watermark")?
        .and_then(|v| v.parse::<i64>().ok())
        .unwrap_or(0);
    let last_ai_at = state
        .db
        .get_setting("webdav_last_ai_saved_at")?
        .and_then(|v| v.parse::<i64>().ok())
        .unwrap_or(0);

    let local_wm_before = state.db.sync_watermark()?;
    let local_ai_before = secrets::ai_sync_snapshot(&state.db)?;
    let has_local_changes =
        last_wm == 0 || local_wm_before > last_wm || local_ai_before.saved_at > last_ai_at;

    // If nothing changed locally and we have a cached ETag, probe with If-None-Match first.
    let mut attempt = 0u8;
    loop {
        let probe_etag = if attempt == 0 && !has_local_changes {
            last_etag.as_deref()
        } else {
            None
        };
        let download = webdav::download_with_etag(&url, &username, &password, probe_etag).await?;
        let (remote_body, remote_etag) = match download {
            webdav::WebdavDownload::NotModified => {
                return Ok(SyncResult {
                    success: true,
                    message: "WebDAV 已是最新，无需传输".into(),
                    task_count: 0,
                });
            }
            webdav::WebdavDownload::NotFound => (None, None),
            webdav::WebdavDownload::Found { body, etag } => (Some(body), etag),
        };

        let (incoming, schema, remote_ai,workspace) = db::parse_webdav_payload(remote_body.as_deref())?;
        let applied = state.db.merge_workspace(&incoming, schema,&workspace)?;
        // AI 配置（含可选密钥）也一起合并：对端更晚保存的配置会覆盖本机。
        let ai_changed = match remote_ai.as_ref() {
            Some(ai) => secrets::apply_remote_ai(&state.db, ai)?,
            None => false,
        };

        let after_wm = state.db.sync_watermark()?;
        let after_ai = secrets::ai_sync_snapshot(&state.db)?;
        let remote_ai_at = remote_ai.as_ref().map(|a| a.saved_at).unwrap_or(0);
        let remote_missing = remote_body.is_none();
        let needs_upload = remote_missing
            || has_local_changes
            || schema < SYNC_SCHEMA
            || after_ai.saved_at > remote_ai_at;

        if !needs_upload {
            let mut pairs: Vec<(&str, String)> = vec![
                ("webdav_last_watermark", after_wm.to_string()),
                ("webdav_last_ai_saved_at", after_ai.saved_at.to_string()),
            ];
            if let Some(tag) = remote_etag {
                pairs.push(("webdav_last_etag", tag));
            }
            let refs: Vec<(&str, &str)> = pairs.iter().map(|(k, v)| (*k, v.as_str())).collect();
            let _ = state.db.set_settings_batch(&refs);
            let ai_note = if ai_changed { "，并更新了 AI 配置" } else { "" };
            return Ok(SyncResult {
                success: true,
                message: if applied == 0 && !ai_changed {
                    "WebDAV 已是最新，无需上传".into()
                } else {
                    format!("同步完成：本机更新了 {applied} 条{ai_note}（远端无需重写）")
                },
                task_count: applied,
            });
        }

        let tasks = state.db.sync_snapshot()?;
        let uploaded = tasks.iter().filter(|t| t.deleted_at.is_none()).count();
        let envelope = SyncEnvelope {
            workspace: state.db.sync_workspace(0)?,
            device_id: state.db.device_id()?,
            tasks,
            schema: SYNC_SCHEMA,
            ai: Some(after_ai.clone()),
            watermark: after_wm,
            since: None,
            full: true,
            delta_supported: true,
        };
        let body = serde_json::to_string(&envelope).map_err(|e| e.to_string())?;
        // Conditional PUT when the server returned an ETag; retry once on 412 conflict.
        let if_match = if attempt == 0 {
            remote_etag.as_deref()
        } else {
            None
        };
        match webdav::upload_with_etag(&url, &username, &password, body, if_match).await? {
            webdav::WebdavUpload::PreconditionFailed if attempt == 0 => {
                attempt += 1;
                continue;
            }
            webdav::WebdavUpload::PreconditionFailed => {
                return Err("WebDAV 文件在同步期间被其他设备修改，请重试".into());
            }
            webdav::WebdavUpload::Uploaded { etag: new_etag } => {
                let mut pairs: Vec<(&str, String)> = vec![
                    ("webdav_last_watermark", after_wm.to_string()),
                    ("webdav_last_ai_saved_at", after_ai.saved_at.to_string()),
                ];
                if let Some(tag) = new_etag {
                    pairs.push(("webdav_last_etag", tag));
                } else {
                    let _ = state.db.delete_setting("webdav_last_etag");
                }
                let refs: Vec<(&str, &str)> = pairs.iter().map(|(k, v)| (*k, v.as_str())).collect();
                let _ = state.db.set_settings_batch(&refs);
                let ai_note = if ai_changed { "，并更新了 AI 配置" } else { "" };
                return Ok(SyncResult {
                    success: true,
                    message: if remote_missing {
                        format!("WebDAV 上还没有数据，已上传 {uploaded} 个任务")
                    } else {
                        format!("同步完成：本机更新了 {applied} 条{ai_note}，上传了 {uploaded} 个任务")
                    },
                    task_count: applied,
                });
            }
        }
    }
}

#[tauri::command]
async fn restore_from_webdav(state: tauri::State<'_, AppState>) -> Result<SyncResult, String> {
    let (url, username, password) = webdav_credentials(&state)?;
    let json = webdav::download(&url, &username, &password)
        .await?
        .ok_or("WebDAV 上还没有备份文件")?;
    // 单次 JSON 解析同时提取任务备份与 AI 配置，避免大文件二次反序列化。
    let (backup, remote_ai) = db::parse_webdav_backup(&json)?;
    // 覆盖本机任务的同时也把 AI 配置带过来（「用 WebDAV 覆盖本机」的语义）
    let ai_changed = match remote_ai.as_ref() {
        Some(ai) => secrets::apply_remote_ai(&state.db, ai)?,
        None => false,
    };
    let count = state.db.restore_webdav_parsed(&backup)?;
    Ok(SyncResult {
        success: true,
        message: if ai_changed {
            format!("已从 WebDAV 恢复 {count} 个任务，并更新了 AI 配置")
        } else {
            format!("已从 WebDAV 恢复 {count} 个任务")
        },
        task_count: count,
    })
}


#[tauri::command]
async fn tailscale_status() -> TailscaleStatus {
    sync::tailscale_status().await
}

#[tauri::command]
fn peer_sync_status(state: tauri::State<AppState>) -> Result<PeerSyncStatus, String> {
    let (listening, address, last_error) = state.sync.status();
    Ok(PeerSyncStatus {
        listening,
        address,
        port: state.db.sync_port()?,
        secret_set: state.db.sync_secret_configured()?,
        device_id: state.db.device_id()?,
        last_error,
    })
}

/// Reads the shared sync secret back for the settings page. Kept separate from
/// `peer_sync_status` so the secret is only handed over when the user asks to see it.
#[tauri::command]
fn reveal_sync_secret(state: tauri::State<AppState>) -> Result<String, String> {
    state.db.require_sync_secret()
}

#[tauri::command]
async fn save_peer_sync(
    config: PeerSyncConfig,
    state: tauri::State<'_, AppState>,
) -> Result<(), String> {
    state.db.save_sync_config(&config.secret, config.port)?;
    if state.sync.status().0 {
        state.sync.start(Arc::clone(&state.db)).await?;
    }
    Ok(())
}

#[tauri::command]
async fn set_peer_sync_listening(
    enabled: bool,
    state: tauri::State<'_, AppState>,
) -> Result<String, String> {
    if enabled {
        let addr = state.sync.start(Arc::clone(&state.db)).await?;
        state.db.set_setting("sync_listen", "1")?;
        Ok(addr)
    } else {
        state.sync.stop().await;
        state.db.set_setting("sync_listen", "0")?;
        Ok(String::new())
    }
}

#[tauri::command]
async fn sync_with_peer(
    ip: String,
    state: tauri::State<'_, AppState>,
) -> Result<SyncResult, String> {
    // One status read serves the whole round: spawning `tailscale status` per peer is slow.
    let status = sync::tailscale_status().await;
    let applied = sync_one(&state, &ip, &status).await?;
    Ok(sync_message(applied))
}

#[tauri::command]
async fn sync_all_peers(state: tauri::State<'_, AppState>) -> Result<SyncResult, String> {
    let status = sync::tailscale_status().await;
    if !status.running {
        return Err(if status.message.is_empty() { "Tailscale 未连接".into() } else { status.message.clone() });
    }
    let peers: Vec<_> = status.peers.iter().filter(|peer| peer.online).cloned().collect();
    if peers.is_empty() {
        return Err("没有其他在线的 Tailscale 设备".into());
    }
    let port = state.db.sync_port()?;
    let results = sync::sync_peers_parallel(Arc::clone(&state.db), peers, port).await?;
    let mut lines = Vec::new();
    let mut total = 0usize;
    let mut failures = 0usize;
    for (peer, outcome) in results {
        match outcome {
            Ok(count) => {
                total += count;
                lines.push(format!("{}：本机更新 {} 条", peer.hostname, count));
            }
            Err(err) => {
                failures += 1;
                lines.push(format!("{}：失败（{err}）", peer.hostname));
            }
        }
    }
    Ok(SyncResult {
        success: failures == 0,
        message: lines.join("\n"),
        task_count: total,
    })
}

async fn sync_one(
    state: &AppState,
    ip: &str,
    status: &TailscaleStatus,
) -> Result<usize, String> {
    if !status.running {
        return Err(if status.message.is_empty() {
            "Tailscale 未连接".into()
        } else {
            status.message.clone()
        });
    }
    if status.ip == ip {
        return Err("不能和本机同步".into());
    }
    // 手机端列不出其他设备（peers 为空），这时不校验成员关系，只要求是 Tailscale 地址（exchange 里再查一次）。
    if !status.peers.is_empty() && !status.peers.iter().any(|peer| peer.ip == ip && peer.online) {
        return Err("这台设备不在当前 Tailscale 网络，或当前不在线".into());
    }
    sync::exchange(&state.db, ip, state.db.sync_port()?).await
}

fn sync_message(applied: usize) -> SyncResult {
    SyncResult {
        success: true,
        message: if applied == 0 {
            "同步完成，两边已经一致".into()
        } else {
            format!("同步完成，本机更新了 {applied} 条任务")
        },
        task_count: applied,
    }
}

/// Directory that holds `tasks.db`.
///
/// Desktop keeps `dirs`' historical location so an existing install still finds its tasks
/// after this version; mobile has no `dirs` support, so it uses the app's private data
/// directory that Tauri derives from the Android package identifier.
fn data_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    if let Some(base) = dirs::data_dir() {
        return Ok(base.join("eisenhower-matrix"));
    }
    app.path()
        .app_data_dir()
        .map_err(|e| format!("无法确定应用数据目录: {e}"))
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
struct LaunchOptions {
    popup_only: bool,
    agent_port: Option<u16>,
    popup_payload: Option<AgentPopupPayload>,
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn parse_launch_options() -> LaunchOptions {
    let mut opts = LaunchOptions {
        popup_only: false,
        agent_port: None,
        popup_payload: None,
    };
    let mut args = std::env::args().skip(1);
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--popup" | "--mini" | "--agent-popup" => opts.popup_only = true,
            "--agent-port" => {
                if let Some(val) = args.next() {
                    opts.agent_port = val.parse::<u16>().ok();
                }
            }
            "--agent-payload" => {
                if let Some(val) = args.next() {
                    let raw = if val.trim_start().starts_with('{') {
                        Some(val)
                    } else {
                        std::fs::read_to_string(&val).ok()
                    };
                    if let Some(text) = raw {
                        opts.popup_payload = serde_json::from_str::<AgentPopupPayload>(&text).ok();
                    }
                }
            }
            _ => {}
        }
    }
    opts
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let mut builder = tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init());

    // 桌面端必须在创建任何 WebView 窗口之前注册 AppState。
    // Tauri 2 会先创建 tauri.conf.json 中配置的窗口再执行 .setup()，若把 app.manage()
    // 放在 .setup() 里，主窗口 WebView 往往在 .setup() 完成前就调用 get_tasks_delta，
    // 触发 "state not managed for field `state` on command `get_tasks_delta`"。
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    if let Some(base) = dirs::data_dir() {
        let dir = base.join("eisenhower-matrix");
        match Db::open(dir.join("tasks.db")) {
            Ok(db) => {
                let db = Arc::new(db);
                let sync = Arc::new(SyncControl::new());
                let agent_ctrl = Arc::new(AgentControl::new(dir.clone()));
                builder = builder.manage(AppState {
                    db,
                    sync,
                    agent: agent_ctrl,
                    data_dir: dir,
                });
            }
            Err(err) => {
                eprintln!("[eisenhower] 预初始化数据库失败，将在 setup 中重试: {err}");
            }
        }
    }

    builder
        .invoke_handler(tauri::generate_handler![
            get_tasks,
            get_tasks_delta,
            create_task,
            toggle_task_done,
            task_workspace,
            save_task_note,
            workspace_batch,
            delete_task,
            delete_tasks_batch,
            update_task,
            reorder_tasks,
            clear_done_tasks,
            restore_tasks,
            get_stats,
            get_settings,
            set_api_key,
            save_ai_config,
            set_sync_ai_key,
            set_daily_triage_prompt,
            set_desktop_notifications,
            set_theme,
            save_webdav,
            get_webdav_config,
            classify_task,
            record_feedback,
            get_learning_stats,
            clear_feedback,
            export_data,
            export_to_file,
            import_data,
            get_auto_backup_info,
            open_backup_dir,
            sync_to_webdav,
            restore_from_webdav,
            minimize_to_ball,
            restore_from_ball,
            get_ball_summary,
            open_quick_capture_from_ball,
            get_agent_bridge_status,
            set_agent_bridge_enabled,
            open_agent_popup,
            close_agent_popup,
            expand_from_agent_popup,
            get_agent_popup_state,
            submit_agent_popup_result,
            preview_agent_popup_result,
            set_agent_popup_always_on_top,
            get_pending_update,
            get_update_status,
            check_update_now,
            set_auto_check_update,
            dismiss_update,
            open_release_url,
            get_agent_bindings,
            bind_agent_target,
            unbind_agent_target,
            tailscale_status,
            peer_sync_status,
            reveal_sync_secret,
            save_peer_sync,
            set_peer_sync_listening,
            sync_with_peer,
            sync_all_peers,
            platform,
        ])
        .setup(|app| {
            sync::set_app(app.handle().clone());
            agent::set_app(app.handle().clone());

            // 桌面端已在 Builder 阶段预注册 AppState；移动端（依赖 app_data_dir）或预初始化回退在此注册。
            let (dir, db, sync, agent_ctrl) = if let Some(existing) = app.try_state::<AppState>() {
                (
                    existing.data_dir.clone(),
                    Arc::clone(&existing.db),
                    Arc::clone(&existing.sync),
                    Arc::clone(&existing.agent),
                )
            } else {
                let dir = data_dir(app.handle())?;
                let db = Arc::new(Db::open(dir.join("tasks.db"))?);
                let sync = Arc::new(SyncControl::new());
                let agent_ctrl = Arc::new(AgentControl::new(dir.clone()));
                app.manage(AppState {
                    db: Arc::clone(&db),
                    sync: Arc::clone(&sync),
                    agent: Arc::clone(&agent_ctrl),
                    data_dir: dir.clone(),
                });
                (dir, db, sync, agent_ctrl)
            };

            // 所有窗口在 tauri.conf.json / tauri.android.conf.json 中均设为 "create": false，
            // 统一在 AppState 确定注册完成后再按配置创建，彻底杜绝前端先于 app.manage() 调用命令的竞态。
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            let launch = parse_launch_options();
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            if let Some(payload) = launch.popup_payload {
                agent_ctrl.set_popup_payload(payload);
            }

            let window_configs = app.config().app.windows.clone();
            for window_config in window_configs {
                #[cfg(any(target_os = "android", target_os = "ios"))]
                if matches!(window_config.label.as_str(), "floating-ball" | "agent-popup") {
                    continue;
                }
                #[allow(unused_mut)]
                let mut window_config = window_config;
                #[cfg(not(any(target_os = "android", target_os = "ios")))]
                if launch.popup_only && window_config.label == "main" {
                    window_config.visible = false;
                }
                if app.get_webview_window(&window_config.label).is_none() {
                    tauri::WebviewWindowBuilder::from_config(app.handle(), &window_config)?
                        .build()?;
                }
            }

            // 后台同步内置 MCP Server 与 Skill 文件，方便独立安装包一键绑定复用。
            let bundle_dir = dir.clone();
            std::thread::spawn(move || binding::sync_bundled_agent_files(&bundle_dir));
            // 启动时后台生成每日滚动本地 JSON 快照（保留最近 7 份），不阻塞启动。
            let backup_dir = dir;
            let backup_db = Arc::clone(&db);
            std::thread::spawn(move || {
                let _ = write_daily_auto_backup(&backup_dir, &backup_db);
            });
            // 自动检查官方发布地址并写入本地缓存，发现新版本后在下一次启动时提示，不打断当前使用。
            let update_db = Arc::clone(&db);
            tauri::async_runtime::spawn(async move {
                tokio::time::sleep(std::time::Duration::from_secs(3)).await;
                if updater::auto_check_enabled(&update_db).unwrap_or(true) {
                    let _ = updater::check_latest_and_cache(&update_db).await;
                }
            });
            // Moving old plaintext secrets may wait on the OS keyring; keep it off the UI thread.
            let migrate_db = Arc::clone(&db);
            std::thread::spawn(move || secrets::migrate(&migrate_db));
            let enabled = db.get_setting("sync_listen").unwrap_or(None);
            if enabled.as_deref() == Some("1") {
                let listen_db = Arc::clone(&db);
                tauri::async_runtime::spawn(async move {
                    let _ = sync.start(listen_db).await;
                });
            }

            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            {
                if launch.popup_only {
                    let _ = agent::show_popup_window(Some(true), None, None);
                }
                let bridge_enabled = db.get_setting("agent_bridge_enabled").unwrap_or(None);
                if bridge_enabled.as_deref() != Some("0") {
                    let bridge_db = Arc::clone(&db);
                    let bridge_agent = Arc::clone(&agent_ctrl);
                    let port = launch.agent_port;
                    tauri::async_runtime::spawn(async move {
                        let _ = bridge_agent.start(bridge_db, port).await;
                    });
                }
            }

            Ok(())
        })
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                let app = window.app_handle();
                if window.label() == "agent-popup" {
                    #[cfg(not(any(target_os = "android", target_os = "ios")))]
                    {
                        // Keep the mini popup WebView alive for instant re-opening by Agents;
                        // cancel any pending blocking session so the Agent never hangs.
                        api.prevent_close();
                        if let Some(state) = app.try_state::<AppState>() {
                            state.agent.cancel_active_if_waiting();
                        }
                        let _ = window.hide();
                    }
                    #[cfg(any(target_os = "android", target_os = "ios"))]
                    let _ = api;
                } else if window.label() == "main" {
                    if let Some(state) = app.try_state::<AppState>() {
                        state.agent.remove_discovery_file();
                    }
                    app.exit(0);
                }
            }
        })
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn switching_ai_provider_remembers_independent_profiles_without_leaking() {
        let db = Db::open_in_memory().unwrap();

        // 1. 配置 openai（本地 11434 + qwen3:8b）
        let v1 = apply_ai_config_patch(
            &db,
            AgentAiConfigPatch {
                provider: Some("openai".into()),
                port: Some(11434),
                model: Some("qwen3:8b".into()),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(v1.provider, "openai");
        assert_eq!(v1.base_url, "http://127.0.0.1:11434/v1");
        assert_eq!(v1.model, "qwen3:8b");
        assert_eq!(
            v1.profiles.get("openai"),
            Some(&AiProviderProfile {
                base_url: "http://127.0.0.1:11434/v1".into(),
                model: "qwen3:8b".into(),
            })
        );

        // 2. 切到 anthropic（claude-sonnet-5-5），不传 base_url，不能串用 openai 的地址
        let v2 = apply_ai_config_patch(
            &db,
            AgentAiConfigPatch {
                provider: Some("anthropic".into()),
                model: Some("claude-sonnet-5-5".into()),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(v2.provider, "anthropic");
        assert_eq!(v2.base_url, "");
        assert_eq!(v2.model, "claude-sonnet-5-5");
        assert_eq!(
            v2.profiles.get("openai"),
            Some(&AiProviderProfile {
                base_url: "http://127.0.0.1:11434/v1".into(),
                model: "qwen3:8b".into(),
            })
        );
        assert_eq!(
            v2.profiles.get("anthropic"),
            Some(&AiProviderProfile {
                base_url: String::new(),
                model: "claude-sonnet-5-5".into(),
            })
        );

        // 3. 切回 openai（不传 base_url 和 model），自动恢复独立记忆的 URL 和模型
        let v3 = apply_ai_config_patch(
            &db,
            AgentAiConfigPatch {
                provider: Some("openai".into()),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(v3.provider, "openai");
        assert_eq!(v3.base_url, "http://127.0.0.1:11434/v1");
        assert_eq!(v3.model, "qwen3:8b");
        assert_eq!(
            v3.profiles.get("anthropic"),
            Some(&AiProviderProfile {
                base_url: String::new(),
                model: "claude-sonnet-5-5".into(),
            })
        );

        // 4. read_settings 也应透出完整 ai_profiles
        let settings = read_settings(&db).unwrap();
        assert_eq!(settings.ai_profiles, v3.profiles);
    }

    #[test]
    fn legacy_database_without_profile_keys_preserves_old_provider_on_switch() {
        let db = Db::open_in_memory().unwrap();
        db.set_setting("ai_provider", "openai").unwrap();
        db.set_setting("ai_base_url", "http://127.0.0.1:11434/v1").unwrap();
        db.set_setting("ai_model", "qwen3:8b").unwrap();

        // 读取时对当前活跃协议做向后兼容回退
        let initial = read_ai_config_view(&db).unwrap();
        assert_eq!(
            initial.profiles.get("openai"),
            Some(&AiProviderProfile {
                base_url: "http://127.0.0.1:11434/v1".into(),
                model: "qwen3:8b".into(),
            })
        );
        assert_eq!(
            initial.profiles.get("anthropic"),
            Some(&AiProviderProfile::default())
        );

        // 切换到 anthropic 时先将旧版 openai 配置落盘到独立 profile
        let switched = apply_ai_config_patch(
            &db,
            AgentAiConfigPatch {
                provider: Some("anthropic".into()),
                model: Some("claude-sonnet-5-5".into()),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(switched.base_url, "");
        assert_eq!(
            db.get_setting("ai_profile_openai_base_url").unwrap().as_deref(),
            Some("http://127.0.0.1:11434/v1")
        );
        assert_eq!(
            db.get_setting("ai_profile_openai_model").unwrap().as_deref(),
            Some("qwen3:8b")
        );

        // 切回 openai 可完整恢复
        let back = apply_ai_config_patch(
            &db,
            AgentAiConfigPatch {
                provider: Some("openai".into()),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(back.base_url, "http://127.0.0.1:11434/v1");
        assert_eq!(back.model, "qwen3:8b");
    }

    #[test]
    fn auto_backup_writes_daily_snapshot_and_prunes_to_seven() {
        let db = Db::open_in_memory().unwrap();
        db.create_task(&TaskInput {
            workspace: Default::default(),
            links: Default::default(),
            title: "backup-check".into(),
            description: String::new(),
            quadrant: 1,
            priority: 80.0,
            importance_score: 4.0,
            urgency_score: 4.0,
            due_at: None,
            recurrence: None,
        })
        .unwrap();

        let root = std::env::temp_dir().join(format!("eisenhower-backup-test-{}", uuid::Uuid::new_v4()));
        let bdir = backups_dir(&root);
        std::fs::create_dir_all(&bdir).unwrap();
        // Seed 8 older daily snapshots so adding today's trims the oldest ones down to 7.
        for day in 1..=8 {
            std::fs::write(bdir.join(format!("auto-2020-01-0{day}.json")), "{}").unwrap();
        }

        write_daily_auto_backup(&root, &db).unwrap();
        let info = read_auto_backup_info(&root);
        assert_eq!(info.count, AUTO_BACKUP_KEEP);
        let expected_latest = format!("auto-{}.json", chrono::Local::now().format("%Y-%m-%d"));
        assert_eq!(info.latest.as_deref(), Some(expected_latest.as_str()));
        assert!(!bdir.join("auto-2020-01-01.json").exists());
        assert!(!bdir.join("auto-2020-01-02.json").exists());

        let _ = std::fs::remove_dir_all(&root);
    }
}
