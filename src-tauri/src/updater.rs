use std::time::Duration;

use chrono::Utc;
use serde::Deserialize;

use crate::db::Db;
use crate::models::{UpdateInfo, UpdateStatus};

/// 硬编码的官方发布地址：自动更新直接检查这里，无需用户配置。
pub const RELEASE_API_URL: &str =
    "https://api.github.com/repos/BevalZ/Eisenhower-matrix/releases/latest";
pub const RELEASE_PAGE_URL: &str =
    "https://github.com/BevalZ/Eisenhower-matrix/releases/latest";

const KEY_AUTO_CHECK: &str = "update_auto_check";
const KEY_PENDING_JSON: &str = "update_pending_json";
const KEY_DISMISSED_VERSION: &str = "update_dismissed_version";
const CHECK_TIMEOUT: Duration = Duration::from_secs(10);

pub fn current_version() -> &'static str {
    env!("CARGO_PKG_VERSION")
}

pub fn auto_check_enabled(db: &Db) -> Result<bool, String> {
    Ok(db.get_setting(KEY_AUTO_CHECK)?.as_deref() != Some("0"))
}

pub fn set_auto_check_enabled(db: &Db, enabled: bool) -> Result<(), String> {
    db.set_setting(KEY_AUTO_CHECK, if enabled { "1" } else { "0" })
}

pub fn dismissed_version(db: &Db) -> Result<String, String> {
    Ok(db.get_setting(KEY_DISMISSED_VERSION)?.unwrap_or_default())
}

pub fn dismiss_version(db: &Db, version: &str) -> Result<(), String> {
    let cleaned = version.trim().trim_start_matches(['v', 'V']);
    db.set_setting(KEY_DISMISSED_VERSION, cleaned)
}

/// 读取上次后台检查缓存的更新信息（用于「下一次启动时提示」）。
/// 如果当前已升级到 >= 缓存版本，自动清理过时缓存；若该版本已被用户忽略则返回 None。
pub fn get_pending_update(db: &Db) -> Result<Option<UpdateInfo>, String> {
    let Some(raw) = db.get_setting(KEY_PENDING_JSON)? else {
        return Ok(None);
    };
    if raw.trim().is_empty() {
        return Ok(None);
    }
    let Ok(mut info) = serde_json::from_str::<UpdateInfo>(&raw) else {
        let _ = db.set_setting(KEY_PENDING_JSON, "");
        return Ok(None);
    };
    let current = current_version();
    if !is_newer_version(&info.latest_version, current) {
        let _ = db.set_setting(KEY_PENDING_JSON, "");
        return Ok(None);
    }
    let dismissed = dismissed_version(db)?;
    if !dismissed.is_empty() && normalize_version(&dismissed) == normalize_version(&info.latest_version) {
        return Ok(None);
    }
    info.current_version = current.to_string();
    info.has_update = true;
    Ok(Some(info))
}

pub fn get_status(db: &Db) -> Result<UpdateStatus, String> {
    let pending = get_pending_update(db)?;
    Ok(UpdateStatus {
        current_version: current_version().to_string(),
        release_page_url: RELEASE_PAGE_URL.to_string(),
        release_api_url: RELEASE_API_URL.to_string(),
        auto_check: auto_check_enabled(db)?,
        dismissed_version: dismissed_version(db)?,
        pending,
    })
}

#[derive(Debug, Deserialize)]
struct GithubAsset {
    #[serde(default)]
    name: String,
    #[serde(default)]
    browser_download_url: String,
}

#[derive(Debug, Deserialize)]
struct GithubRelease {
    #[serde(default)]
    tag_name: String,
    #[serde(default)]
    html_url: String,
    #[serde(default)]
    body: Option<String>,
    #[serde(default)]
    published_at: Option<String>,
    #[serde(default)]
    assets: Vec<GithubAsset>,
}

/// 联网检查官方发布地址并写入本地缓存：
/// - 优先请求 GitHub Releases API（携带发布说明与各平台直链）
/// - 若 API 遇到匿名限流（HTTP 403/429），自动回退检查 `RELEASE_PAGE_URL` 重定向目标 `/releases/tag/vX.Y.Z`
/// - 发现更新版本：持久化写入 `update_pending_json`，以便下一次启动时立即提示。
/// - 已是最新版：清理旧缓存。
pub async fn check_latest_and_cache(db: &Db) -> Result<UpdateInfo, String> {
    let client = crate::http::client()?;
    let current = current_version();
    let resp = client
        .get(RELEASE_API_URL)
        .timeout(CHECK_TIMEOUT)
        .header("Accept", "application/vnd.github+json")
        .header("User-Agent", format!("Eisenhower-Matrix/{current}"))
        .send()
        .await
        .map_err(|e| format!("无法连接发布服务器：{e}"))?;

    let status = resp.status();
    let info = if status.is_success() {
        let release: GithubRelease = resp
            .json()
            .await
            .map_err(|e| format!("解析发布信息失败：{e}"))?;
        build_update_info(release, current)
    } else if status.as_u16() == 403 || status.as_u16() == 429 {
        fallback_via_release_redirect(current).await?
    } else {
        return Err(format!("检查更新失败：发布服务器返回 HTTP {status}"));
    };

    cache_update_info(db, &info)?;
    Ok(info)
}

async fn fallback_via_release_redirect(current: &str) -> Result<UpdateInfo, String> {
    let no_redirect = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(CHECK_TIMEOUT)
        .build()
        .map_err(|e| format!("无法初始化网络客户端：{e}"))?;

    let resp = no_redirect
        .get(RELEASE_PAGE_URL)
        .header("User-Agent", format!("Eisenhower-Matrix/{current}"))
        .send()
        .await
        .map_err(|e| format!("发布 API 限流且无法访问发布页：{e}"))?;

    let location = resp
        .headers()
        .get(reqwest::header::LOCATION)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    let tag = extract_tag_from_release_url(location)
        .ok_or_else(|| "GitHub API 暂时限流，且无法从发布页解析最新版本号".to_string())?;

    let latest_version = normalize_version(&tag);
    let release_url = location.to_string();
    let has_update = !latest_version.is_empty() && is_newer_version(&latest_version, current);
    Ok(UpdateInfo {
        current_version: current.to_string(),
        latest_version,
        has_update,
        release_url: release_url.clone(),
        download_url: release_url,
        asset_name: String::new(),
        notes: String::new(),
        published_at: String::new(),
        checked_at: Utc::now().timestamp_millis(),
        source_url: RELEASE_PAGE_URL.to_string(),
    })
}

fn extract_tag_from_release_url(url: &str) -> Option<String> {
    let (_, after) = url.split_once("/releases/tag/")?;
    let tag = after.split(['?', '#']).next()?.trim();
    if tag.is_empty() {
        None
    } else {
        Some(tag.to_string())
    }
}

fn cache_update_info(db: &Db, info: &UpdateInfo) -> Result<(), String> {
    if info.has_update {
        let json = serde_json::to_string(info).map_err(|e| e.to_string())?;
        db.set_setting(KEY_PENDING_JSON, &json)
    } else {
        db.set_setting(KEY_PENDING_JSON, "")
    }
}

fn build_update_info(release: GithubRelease, current: &str) -> UpdateInfo {
    let latest_version = normalize_version(&release.tag_name);
    let release_url = if release.html_url.trim().is_empty() {
        RELEASE_PAGE_URL.to_string()
    } else {
        release.html_url.trim().to_string()
    };
    let (asset_name, download_url) = match pick_platform_asset(&release.assets) {
        Some((name, url)) => (name, url),
        None => (String::new(), release_url.clone()),
    };
    let notes = release
        .body
        .unwrap_or_default()
        .trim()
        .chars()
        .take(4000)
        .collect();
    let has_update = !latest_version.is_empty() && is_newer_version(&latest_version, current);

    UpdateInfo {
        current_version: current.to_string(),
        latest_version,
        has_update,
        release_url,
        download_url,
        asset_name,
        notes,
        published_at: release.published_at.unwrap_or_default(),
        checked_at: Utc::now().timestamp_millis(),
        source_url: RELEASE_API_URL.to_string(),
    }
}

fn pick_platform_asset(assets: &[GithubAsset]) -> Option<(String, String)> {
    let find = |pred: &dyn Fn(&str) -> bool| -> Option<(String, String)> {
        assets
            .iter()
            .find(|a| !a.browser_download_url.is_empty() && pred(&a.name.to_lowercase()))
            .map(|a| (a.name.clone(), a.browser_download_url.clone()))
    };

    if cfg!(target_os = "windows") {
        find(&|n| n.ends_with("-setup.exe"))
            .or_else(|| find(&|n| n.contains("portable") && n.ends_with(".exe")))
            .or_else(|| find(&|n| n.ends_with(".exe")))
    } else if cfg!(target_os = "macos") {
        if cfg!(target_arch = "aarch64") {
            find(&|n| n.ends_with(".dmg") && (n.contains("aarch64") || n.contains("arm64")))
                .or_else(|| find(&|n| n.ends_with(".dmg")))
        } else {
            find(&|n| n.ends_with(".dmg") && (n.contains("x64") || n.contains("x86_64")))
                .or_else(|| find(&|n| n.ends_with(".dmg")))
        }
    } else if cfg!(target_os = "android") {
        find(&|n| n.ends_with("-release.apk")).or_else(|| find(&|n| n.ends_with(".apk")))
    } else {
        find(&|n| n.ends_with(".appimage")).or_else(|| find(&|n| n.ends_with(".deb")))
    }
}

fn normalize_version(raw: &str) -> String {
    raw.trim().trim_start_matches(['v', 'V']).to_string()
}

#[derive(Debug, PartialEq, Eq)]
struct Semver {
    major: u64,
    minor: u64,
    patch: u64,
    pre: String,
}

fn parse_semver(raw: &str) -> Option<Semver> {
    let cleaned = normalize_version(raw);
    if cleaned.is_empty() {
        return None;
    }
    let (core, pre) = match cleaned.split_once('-') {
        Some((c, p)) => (c, p.to_string()),
        None => (cleaned.as_str(), String::new()),
    };
    let mut parts = core.split('.');
    let major = parts.next()?.parse::<u64>().ok()?;
    let minor = parts.next().unwrap_or("0").parse::<u64>().ok()?;
    let patch = parts.next().unwrap_or("0").parse::<u64>().ok()?;
    Some(Semver {
        major,
        minor,
        patch,
        pre,
    })
}

pub fn is_newer_version(latest: &str, current: &str) -> bool {
    let (Some(a), Some(b)) = (parse_semver(latest), parse_semver(current)) else {
        return false;
    };
    if a.major != b.major {
        return a.major > b.major;
    }
    if a.minor != b.minor {
        return a.minor > b.minor;
    }
    if a.patch != b.patch {
        return a.patch > b.patch;
    }
    match (a.pre.is_empty(), b.pre.is_empty()) {
        (true, false) => true,
        (false, true) => false,
        _ => a.pre > b.pre,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn semver_comparison_handles_prefixes_and_prereleases() {
        assert!(is_newer_version("v3.5.0", "3.4.4"));
        assert!(is_newer_version("3.4.5", "3.4.4"));
        assert!(is_newer_version("4.0.0", "3.9.9"));
        assert!(!is_newer_version("3.4.4", "3.4.4"));
        assert!(!is_newer_version("3.4.3", "3.4.4"));
        assert!(is_newer_version("3.5.0", "3.5.0-beta.1"));
        assert!(!is_newer_version("3.5.0-beta.1", "3.5.0"));
    }

    #[test]
    fn pending_update_persists_for_next_launch_and_respects_dismiss() {
        let db = Db::open_in_memory().unwrap();
        let info = UpdateInfo {
            current_version: current_version().into(),
            latest_version: "99.0.0".into(),
            has_update: true,
            release_url: RELEASE_PAGE_URL.into(),
            download_url: RELEASE_PAGE_URL.into(),
            asset_name: "setup.exe".into(),
            notes: "新版本测试".into(),
            published_at: "2026-12-21T00:00:00Z".into(),
            checked_at: 12345,
            source_url: RELEASE_API_URL.into(),
        };
        cache_update_info(&db, &info).unwrap();

        let pending = get_pending_update(&db).unwrap();
        assert!(pending.is_some());
        assert_eq!(pending.unwrap().latest_version, "99.0.0");

        dismiss_version(&db, "v99.0.0").unwrap();
        assert!(get_pending_update(&db).unwrap().is_none());
    }

    #[test]
    fn older_cached_update_is_cleared_automatically() {
        let db = Db::open_in_memory().unwrap();
        let old = UpdateInfo {
            current_version: "1.0.0".into(),
            latest_version: "1.0.0".into(),
            has_update: true,
            release_url: RELEASE_PAGE_URL.into(),
            download_url: RELEASE_PAGE_URL.into(),
            asset_name: String::new(),
            notes: String::new(),
            published_at: String::new(),
            checked_at: 1,
            source_url: RELEASE_API_URL.into(),
        };
        let raw = serde_json::to_string(&old).unwrap();
        db.set_setting(KEY_PENDING_JSON, &raw).unwrap();
        assert!(get_pending_update(&db).unwrap().is_none());
        assert_eq!(db.get_setting(KEY_PENDING_JSON).unwrap().as_deref(), Some(""));
    }
}
