//! API key and WebDAV password live in the OS credential store (Windows Credential
//! Manager, macOS Keychain, Secret Service on Linux) instead of plaintext SQLite.
//! If the store is unavailable (e.g. no Secret Service on a headless Linux), the value
//! falls back to the settings table as before, and `PLAINTEXT_FLAG` records that so the
//! settings page can say the secrets are not encrypted instead of hiding it.
//!
//! A non-secret `<name>_set` flag records whether a value exists, so showing the
//! settings page never touches the credential store (no macOS keychain prompt).

use std::collections::HashMap;
#[cfg(all(not(any(target_os = "android", target_os = "ios")), not(test)))]
use std::sync::{OnceLock, RwLock};

use crate::db::Db;

#[cfg(all(not(any(target_os = "android", target_os = "ios")), not(test)))]
const SERVICE: &str = "com.eisenhower.app";
pub const API_KEY: &str = "api_key";
pub const WEBDAV_PASSWORD: &str = "webdav_password";
pub const OPENAI_API_KEY: &str = "openai_api_key";
pub const ANTHROPIC_API_KEY: &str = "anthropic_api_key";

/// Set while at least one secret sits in the database in cleartext.
const PLAINTEXT_FLAG: &str = "secrets_plaintext";

const ALL: [&str; 4] = [API_KEY, WEBDAV_PASSWORD, OPENAI_API_KEY, ANTHROPIC_API_KEY];

#[cfg(all(not(any(target_os = "android", target_os = "ios")), not(test)))]
static KEYRING_CACHE: OnceLock<RwLock<HashMap<String, Option<String>>>> = OnceLock::new();

#[cfg(all(not(any(target_os = "android", target_os = "ios")), not(test)))]
fn keyring_cache() -> &'static RwLock<HashMap<String, Option<String>>> {
    KEYRING_CACHE.get_or_init(|| RwLock::new(HashMap::new()))
}

#[cfg(all(not(any(target_os = "android", target_os = "ios")), not(test)))]
fn cache_set(name: &str, value: Option<String>) {
    if let Ok(mut guard) = keyring_cache().write() {
        guard.insert(name.to_string(), value);
    }
}

#[cfg(all(not(any(target_os = "android", target_os = "ios")), not(test)))]
fn cache_invalidate(name: &str) {
    if let Ok(mut guard) = keyring_cache().write() {
        guard.remove(name);
    }
}

#[cfg(any(target_os = "android", target_os = "ios", test))]
fn cache_invalidate(_name: &str) {}

/// Android and iOS builds ship without a credential-store backend, so `keyring` is only a
/// dependency on desktop and these two helpers are the only place that knows about it.
/// Tests also bypass the host OS keyring so unit tests never touch real user credentials.
#[cfg(all(not(any(target_os = "android", target_os = "ios")), not(test)))]
fn entry(name: &str) -> keyring::Result<keyring::Entry> {
    keyring::Entry::new(SERVICE, name)
}

#[cfg(all(not(any(target_os = "android", target_os = "ios")), not(test)))]
fn keyring_store(name: &str, value: &str) -> bool {
    let Ok(e) = entry(name) else {
        return false;
    };
    if e.set_password(value).is_err() {
        return false;
    }
    // 写入后立刻回读校验，确认系统凭据库真正持久化并可读回，
    // 防止升级/无持久化 Secret Service/签名变化场景下误删 SQLite 中已保存的 key。
    if matches!(e.get_password(), Ok(read_back) if read_back == value) {
        cache_set(name, Some(value.to_string()));
        true
    } else {
        false
    }
}

#[cfg(all(not(any(target_os = "android", target_os = "ios")), not(test)))]
fn keyring_load(name: &str) -> Result<Option<String>, String> {
    if let Ok(guard) = keyring_cache().read() {
        if let Some(cached) = guard.get(name) {
            return Ok(cached.clone());
        }
    }
    match entry(name).and_then(|e| e.get_password()) {
        Ok(value) => {
            cache_set(name, Some(value.clone()));
            Ok(Some(value))
        }
        Err(keyring::Error::NoEntry) => {
            cache_set(name, None);
            Ok(None)
        }
        Err(err) => Err(format!("读取系统凭据失败：{err}")),
    }
}

/// Mobile (and unit tests) store secrets in SQLite directly.
#[cfg(any(target_os = "android", target_os = "ios", test))]
fn keyring_store(_name: &str, _value: &str) -> bool {
    false
}

#[cfg(any(target_os = "android", target_os = "ios", test))]
fn keyring_load(_name: &str) -> Result<Option<String>, String> {
    Ok(None)
}

#[cfg(all(not(any(target_os = "android", target_os = "ios")), not(test)))]
fn keyring_delete(name: &str) {
    if let Ok(e) = entry(name) {
        let _ = e.delete_credential();
    }
    cache_invalidate(name);
}

#[cfg(any(target_os = "android", target_os = "ios", test))]
fn keyring_delete(_name: &str) {}

fn flag(name: &str) -> String {
    format!("{name}_set")
}

pub fn clear(db: &Db, name: &str) -> Result<(), String> {
    keyring_delete(name);
    db.delete_setting(name)?;
    db.delete_setting(&flag(name))?;
    refresh_plaintext_flag(db);
    Ok(())
}

pub fn set(db: &Db, name: &str, value: &str) -> Result<(), String> {
    // Storing "" would set the `<name>_set` flag while get() returns nothing, so the
    // settings page would claim a key is configured that no request can use.
    if value.trim().is_empty() {
        return Err("凭据不能为空".into());
    }
    if keyring_store(name, value) {
        db.delete_setting(name)?;
        refresh_plaintext_flag(db);
    } else {
        cache_invalidate(name);
        // Keep working without a credential store rather than losing the value; the flag
        // below is what tells the user the value is not protected by the OS.
        db.set_setting(name, value)?;
        let _ = db.set_setting(PLAINTEXT_FLAG, "1");
    }
    db.set_setting(&flag(name), "1")
}

pub fn get(db: &Db, name: &str) -> Result<Option<String>, String> {
    if let Some(plain) = db.get_setting(name)?.filter(|v| !v.is_empty()) {
        return Ok(Some(plain));
    }
    if !is_set(db, name)? {
        return Ok(None);
    }
    keyring_load(name)
}

pub fn is_set(db: &Db, name: &str) -> Result<bool, String> {
    Ok(db.get_setting(&flag(name))?.as_deref() == Some("1")
        || db.get_setting(name)?.is_some_and(|v| !v.is_empty()))
}

pub fn is_set_from_map(map: &HashMap<String, String>, name: &str) -> bool {
    map.get(&flag(name)).map(String::as_str) == Some("1")
        || map.get(name).is_some_and(|v| !v.is_empty())
}

/// Whether any secret is currently stored in the database in cleartext.
pub fn stored_in_plaintext_from_map(map: &HashMap<String, String>) -> bool {
    map.get(PLAINTEXT_FLAG).map(String::as_str) == Some("1")
}

/// provider 对应的凭据名。
pub fn provider_key(provider: &str) -> &'static str {
    match provider {
        "openai" => OPENAI_API_KEY,
        "anthropic" => ANTHROPIC_API_KEY,
        _ => API_KEY,
    }
}

/// 组装随同步一起走的 AI 配置；密钥只在用户允许「同步 AI 密钥」时才带上。
pub fn ai_sync_snapshot(db: &Db) -> Result<crate::models::SyncAiSettings, String> {
    let (provider, base_url, model, saved_at) = db.ai_config_snapshot()?;
    let capabilities = db.get_setting("ai_capabilities")?.unwrap_or_default();
    let api_key = if db.sync_ai_key_enabled()? {
        get(db, provider_key(&provider))?
    } else {
        None
    };
    Ok(crate::models::SyncAiSettings {
        provider,
        base_url,
        model,
        capabilities,
        api_key,
        saved_at,
    })
}

/// 应用对端同步过来的 AI 配置，密钥写进凭据存储（移动端退化为应用数据库里的明文存储）。
/// 返回是否更新了本机配置或补齐了缺失密钥。
pub fn apply_remote_ai(db: &Db, remote: &crate::models::SyncAiSettings) -> Result<bool, String> {
    let changed = db.adopt_remote_ai(remote)?;
    let mut key_updated = false;
    if let Some(key) = remote.api_key.as_deref().map(str::trim).filter(|k| !k.is_empty()) {
        let provider = if remote.provider.trim().is_empty() {
            db.ai_config_snapshot()?.0
        } else {
            remote.provider.trim().to_string()
        };
        let slot = provider_key(&provider);
        // 仅当对端配置确实更新并被采纳，或本机对应槽位尚未保存 key 时才写入，
        // 绝不让旧设备或未更新的同步数据冲掉本机已有的 key。
        if changed || !is_set(db, slot)? {
            set(db, slot, key)?;
            key_updated = true;
        }
    }
    Ok(changed || key_updated)
}

/// Recompute the flag from what is actually in the settings table.
fn refresh_plaintext_flag(db: &Db) {
    let any_plain = ALL
        .iter()
        .any(|name| matches!(db.get_setting(name), Ok(Some(value)) if !value.is_empty()));
    if any_plain {
        let _ = db.set_setting(PLAINTEXT_FLAG, "1");
    } else {
        let _ = db.delete_setting(PLAINTEXT_FLAG);
    }
}

/// Move plaintext values written by older versions into the credential store.
pub fn migrate(db: &Db) {
    for name in ALL {
        let Ok(Some(plain)) = db.get_setting(name) else { continue };
        if plain.is_empty() {
            continue;
        }
        if keyring_store(name, &plain) {
            let _ = db.set_setting(&flag(name), "1");
            let _ = db.delete_setting(name);
        }
    }
    // Whatever is still in the settings table could not be moved: say so.
    refresh_plaintext_flag(db);
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::SyncAiSettings;

    #[test]
    fn sync_snapshot_only_sends_the_active_key_when_enabled() {
        let db = Db::open_in_memory().unwrap();
        db.set_setting("ai_provider", "openai").unwrap();
        db.set_setting("ai_model", "local-model").unwrap();
        let active = uuid::Uuid::new_v4().to_string();
        let other = uuid::Uuid::new_v4().to_string();
        let password = uuid::Uuid::new_v4().to_string();
        set(&db, OPENAI_API_KEY, &active).unwrap();
        set(&db, ANTHROPIC_API_KEY, &other).unwrap();
        set(&db, WEBDAV_PASSWORD, &password).unwrap();

        for enabled in [true, false, true] {
            db.set_sync_ai_key(enabled).unwrap();
            let snapshot = ai_sync_snapshot(&db).unwrap();
            assert_eq!(snapshot.model, "local-model");
            let json = serde_json::to_string(&snapshot).unwrap();
            assert_eq!(json.contains(&active), enabled);
            assert!(!json.contains(&other) && !json.contains(&password));
        }
    }

    #[test]
    fn apply_remote_ai_never_overwrites_newer_or_legacy_local_key() {
        let db = Db::open_in_memory().unwrap();
        // 本机已配置较新的 OpenAI 配置和 Key
        db.set_setting("ai_provider", "openai").unwrap();
        db.set_setting("ai_base_url", "http://127.0.0.1:11434/v1").unwrap();
        db.set_setting("ai_model", "qwen3:8b").unwrap();
        db.set_setting("ai_saved_at", "2000").unwrap();
        let local = uuid::Uuid::new_v4().to_string();
        set(&db, OPENAI_API_KEY, &local).unwrap();

        // 1. 较旧的对端同步数据携带旧 Key：绝不能冲掉本机 Key
        let stale_remote = SyncAiSettings {
            provider: "openai".into(),
            base_url: "https://old.example/v1".into(),
            model: "old-model".into(),
            capabilities: String::new(),
            api_key: Some(uuid::Uuid::new_v4().to_string()),
            saved_at: 1000,
        };
        let changed = apply_remote_ai(&db, &stale_remote).unwrap();
        assert!(!changed);
        assert_eq!(
            get(&db, OPENAI_API_KEY).unwrap().as_deref(),
            Some(local.as_str())
        );

        // 2. 更新的对端配置未携带 Key（api_key: None）：更新模型但绝不能清空本机已有 Key
        let newer_without_key = SyncAiSettings {
            provider: "openai".into(),
            base_url: "http://127.0.0.1:11434/v1".into(),
            model: "qwen3:14b".into(),
            capabilities: "偏向研发".into(),
            api_key: None,
            saved_at: 3000,
        };
        let changed = apply_remote_ai(&db, &newer_without_key).unwrap();
        assert!(changed);
        assert_eq!(db.get_setting("ai_model").unwrap().as_deref(), Some("qwen3:14b"));
        assert_eq!(
            get(&db, OPENAI_API_KEY).unwrap().as_deref(),
            Some(local.as_str())
        );

        // 3. 老版本升级后无 ai_saved_at (saved_at == 0) 但已有 Key：对端 saved_at == 0 不能冲掉
        let legacy_db = Db::open_in_memory().unwrap();
        let legacy = uuid::Uuid::new_v4().to_string();
        set(&legacy_db, API_KEY, &legacy).unwrap();
        let blank_peer = SyncAiSettings {
            provider: "jevai".into(),
            base_url: String::new(),
            model: String::new(),
            capabilities: String::new(),
            api_key: Some(uuid::Uuid::new_v4().to_string()),
            saved_at: 0,
        };
        assert!(!apply_remote_ai(&legacy_db, &blank_peer).unwrap());
        assert_eq!(
            get(&legacy_db, API_KEY).unwrap().as_deref(),
            Some(legacy.as_str())
        );
        // 老版本仅有 api_key 时，快照也应识别为 jevai
        assert_eq!(legacy_db.ai_config_snapshot().unwrap().0, "jevai");
    }

    #[test]
    fn map_helpers_match_db_queries() {
        let db = Db::open_in_memory().unwrap();
        let empty = db.get_all_settings().unwrap();
        assert!(!is_set_from_map(&empty, OPENAI_API_KEY));
        assert!(!stored_in_plaintext_from_map(&empty));

        set(&db, OPENAI_API_KEY, &uuid::Uuid::new_v4().to_string()).unwrap();
        let map = db.get_all_settings().unwrap();
        assert!(is_set_from_map(&map, OPENAI_API_KEY));
        assert!(!is_set_from_map(&map, ANTHROPIC_API_KEY));
        assert!(stored_in_plaintext_from_map(&map));

        clear(&db, OPENAI_API_KEY).unwrap();
        let after = db.get_all_settings().unwrap();
        assert!(!is_set_from_map(&after, OPENAI_API_KEY));
        assert!(!stored_in_plaintext_from_map(&after));
    }
}
