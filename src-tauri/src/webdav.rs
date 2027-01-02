use crate::db::{self, Db};
use crate::models::{SyncEnvelope, SyncResult, SyncTask, WorkspaceData, SYNC_SCHEMA};
use crate::secrets;
use std::collections::{HashMap, HashSet};

pub mod schedule;

const TIMEOUT: std::time::Duration = std::time::Duration::from_secs(20);
// Recheck the full file once after upgrading. Earlier cursors could include
// edits made during GET that were never part of an upload.
const CURSOR: &str = "webdav_cursor_v2";
pub(crate) const LAST_SUCCESS_AT: &str = "webdav_last_success_at";

const LAST_VERSION: &str = "webdav_last_version";
const LAST_ERROR: &str = "webdav_last_error";

#[derive(Debug, PartialEq, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Status {
    Synced,
    Pending,
    Conflict,
    Failed,
}

pub fn status(db: &Db, settings: &HashMap<String, String>) -> Result<Option<Status>, String> {
    if !settings.contains_key("webdav_url") {
        return Ok(None);
    }
    match settings.get(LAST_ERROR).map(String::as_str) {
        Some("conflict") => return Ok(Some(Status::Conflict)),
        Some("failed") => return Ok(Some(Status::Failed)),
        _ => {}
    }
    let current = LocalVersion::read(db)?;
    let previous = settings
        .get(LAST_VERSION)
        .and_then(|value| serde_json::from_str::<LocalVersion>(value).ok());
    Ok(match previous {
        Some(version) if version == current => Some(Status::Synced),
        None if current == LocalVersion::default() => None,
        _ => Some(Status::Pending),
    })
}

#[derive(Debug)]
pub enum Failure {
    Conflict(String),
    Failed(String),
    Temporary(String),
}

impl From<String> for Failure {
    fn from(message: String) -> Self {
        Self::Failed(message)
    }
}

impl Failure {
    pub fn message(self) -> String {
        match self {
            Self::Conflict(message) | Self::Failed(message) | Self::Temporary(message) => message,
        }
    }

    pub fn record(&self, db: &Db) {
        // Store only the category. Keep the original error and the last uploaded version.
        let code = if matches!(self, Self::Conflict(_)) {
            "conflict"
        } else {
            "failed"
        };
        let _ = db.set_setting(LAST_ERROR, code);
    }
}

pub fn save_target(db: &Db, url: &str, username: &str) -> Result<(), String> {
    // ETags are local to the resource. Even unrelated files can share a tag.
    let mut updates = vec![
        ("webdav_url", url),
        ("webdav_username", username),
        (CURSOR, ""),
    ];
    let previous_user = db.get_setting("webdav_username")?.unwrap_or_default();
    if db.get_setting("webdav_url")?.as_deref() != Some(url) || previous_user != username {
        updates.extend([
            (LAST_SUCCESS_AT, ""),
            (LAST_VERSION, ""),
            (LAST_ERROR, ""),
            (schedule::KEY, ""),
        ]);
    }
    db.set_settings_batch(&updates)
}

pub struct DavEndpoint {
    url: reqwest::Url,
    jianguoyun: bool,
}

pub fn parse_endpoint(url: &str) -> Result<DavEndpoint, String> {
    let parsed = reqwest::Url::parse(url.trim()).map_err(|_| "WebDAV 地址无效".to_string())?;
    match parsed.scheme() {
        "https" | "http" => {}
        _ => return Err("WebDAV 仅支持 http 或 https".into()),
    }
    if parsed.host_str().is_none() {
        return Err("WebDAV 地址缺少主机名".into());
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("请把账号密码填在单独的字段，不要写进地址".into());
    }
    let jianguoyun = parsed.scheme() == "https"
        && parsed.host_str() == Some("dav.jianguoyun.com")
        && parsed.port().is_none()
        && parsed.path().starts_with("/dav/");
    Ok(DavEndpoint {
        url: parsed,
        jianguoyun,
    })
}

fn client() -> Result<&'static reqwest::Client, String> {
    crate::http::client_no_redirect()
}

fn status_error(status: reqwest::StatusCode) -> Failure {
    let hint = match status.as_u16() {
        401 | 403 => "，请检查账号和密码（坚果云等服务需使用「应用专用密码」，不是登录密码）",
        404 | 409 => "，请确认地址中的文件夹已在网盘里创建",
        301 | 302 | 307 | 308 => "，服务器要求跳转，请填写最终地址（常见于 http 应改为 https）",
        507 => "，网盘空间不足",
        500..=599 => "，服务器暂时出错，请稍后再试",
        _ => "",
    };
    let message = format!("WebDAV 返回错误: {}{}", status, hint);
    match status.as_u16() {
        408 | 429 | 500 | 502..=504 => Failure::Temporary(message),
        412 => Failure::Conflict(message),
        _ => Failure::Failed(message),
    }
}

fn network_error(error: reqwest::Error) -> Failure {
    if error.is_timeout() {
        Failure::Temporary("WebDAV 连接超时，请稍后重试".into())
    } else if error.is_builder() {
        Failure::Failed("无法构建 WebDAV 请求，请检查配置".into())
    } else {
        Failure::Temporary("WebDAV 连接中断，请检查网络后重试".into())
    }
}

enum WebdavDownload {
    NotFound,
    NotModified,
    Found { body: String, etag: Etag },
}

enum WebdavUpload {
    Uploaded { etag: Etag },
    PreconditionFailed,
}

enum Etag {
    Missing,
    Invalid,
    Strong(String),
    Jianguoyun(String),
}

impl DavEndpoint {
    fn etag(&self, headers: &reqwest::header::HeaderMap) -> Etag {
        let mut values = headers.get_all(reqwest::header::ETAG).iter();
        let Some(value) = values.next() else {
            return Etag::Missing;
        };
        // A malformed or repeated field must never enable the manual missing-tag fallback.
        let Ok(tag) = value.to_str() else {
            return Etag::Invalid;
        };
        let tag = tag.trim();
        if values.next().is_some() {
            return Etag::Invalid;
        }
        if strong_etag(tag) {
            return Etag::Strong(tag.to_owned());
        }
        // Nutstore compares its unquoted, URL-safe token verbatim in If-Match.
        // Adding quotes causes a 412. Only use it for this download's PUT.
        if self.jianguoyun
            && !tag.is_empty()
            && tag
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
        {
            return Etag::Jianguoyun(tag.to_owned());
        }
        Etag::Invalid
    }
}

// A wildcard or a list would test a different condition than the specific
// representation we merged. Weak validators cannot protect an If-Match PUT.
fn strong_etag(tag: &str) -> bool {
    tag.strip_prefix('"')
        .and_then(|inner| inner.strip_suffix('"'))
        .is_some_and(|inner| inner.bytes().all(|b| matches!(b, b'!' | b'#'..=b'~')))
}

enum WriteCondition<'a> {
    Create,
    Replace(&'a str),
    // A server without ETags can check existence only. Never use this after a conflict.
    Existing,
}

async fn upload(
    endpoint: &DavEndpoint,
    username: &str,
    password: &str,
    body: String,
    condition: WriteCondition<'_>,
) -> Result<WebdavUpload, Failure> {
    let client = client()?;
    let req = client
        .put(endpoint.url.clone())
        .timeout(TIMEOUT)
        .basic_auth(username, Some(password))
        .header("Content-Type", "application/json");
    let req = match condition {
        WriteCondition::Create => req.header(reqwest::header::IF_NONE_MATCH, "*"),
        WriteCondition::Replace(tag) => req.header(reqwest::header::IF_MATCH, tag),
        WriteCondition::Existing => req.header(reqwest::header::IF_MATCH, "*"),
    };
    let resp = req.body(body).send().await.map_err(network_error)?;

    if resp.status() == reqwest::StatusCode::PRECONDITION_FAILED {
        return Ok(WebdavUpload::PreconditionFailed);
    }
    if !resp.status().is_success() {
        return Err(status_error(resp.status()));
    }
    let etag = endpoint.etag(resp.headers());
    Ok(WebdavUpload::Uploaded { etag })
}

/// Download the payload from the WebDAV server with optional `If-None-Match` fast-path.
async fn download_with_etag(
    endpoint: &DavEndpoint,
    username: &str,
    password: &str,
    if_none_match: Option<&str>,
) -> Result<WebdavDownload, Failure> {
    let client = client()?;
    let mut req = client
        .get(endpoint.url.clone())
        .timeout(TIMEOUT)
        .basic_auth(username, Some(password));
    if let Some(tag) = if_none_match.map(str::trim).filter(|s| !s.is_empty()) {
        req = req.header(reqwest::header::IF_NONE_MATCH, tag);
    }
    let resp = req.send().await.map_err(network_error)?;

    if resp.status() == reqwest::StatusCode::NOT_FOUND {
        return Ok(WebdavDownload::NotFound);
    }
    if resp.status() == reqwest::StatusCode::NOT_MODIFIED {
        if if_none_match.is_none() {
            return Err(Failure::Failed(
                "WebDAV 未返回文件内容，请检查服务器后重试".into(),
            ));
        }
        return Ok(WebdavDownload::NotModified);
    }
    if !resp.status().is_success() {
        return Err(status_error(resp.status()));
    }
    let etag = endpoint.etag(resp.headers());
    let body = resp.text().await.map_err(network_error)?;
    Ok(WebdavDownload::Found { body, etag })
}

/// Download the payload from the WebDAV server; `None` if the file doesn't exist yet.
pub async fn download(
    endpoint: &DavEndpoint,
    username: &str,
    password: &str,
) -> Result<Option<String>, String> {
    match download_with_etag(endpoint, username, password, None)
        .await
        .map_err(Failure::message)?
    {
        WebdavDownload::Found { body, .. } => Ok(Some(body)),
        WebdavDownload::NotFound | WebdavDownload::NotModified => Ok(None),
    }
}

#[derive(serde::Serialize, serde::Deserialize)]
struct Cursor {
    etag: String,
    #[serde(flatten)]
    version: LocalVersion,
}

#[derive(Clone, Copy, Default, PartialEq, serde::Serialize, serde::Deserialize)]
struct LocalVersion {
    watermark: i64,
    revision: i64,
    ai_saved_at: i64,
}

impl LocalVersion {
    fn read(db: &Db) -> Result<Self, String> {
        let (watermark, revision) = db.webdav_version()?;
        let ai_saved_at = db
            .get_setting("ai_saved_at")?
            .and_then(|s| s.parse().ok())
            .unwrap_or(0);
        Ok(Self {
            watermark,
            revision,
            ai_saved_at,
        })
    }

    fn current(&self, db: &Db) -> Result<bool, String> {
        Ok(*self == Self::read(db)?)
    }

    fn save(self, db: &Db, etag: Etag) -> Result<(), String> {
        let Etag::Strong(etag) = etag else {
            return db.delete_setting(CURSOR);
        };
        let cursor = Cursor {
            etag,
            version: self,
        };
        db.set_setting(
            CURSOR,
            &serde_json::to_string(&cursor).map_err(|e| e.to_string())?,
        )
    }
}

// Compare versions rather than local IDs, child numbers or just the highest timestamp.
// A remote device's future timestamp can mask a simultaneous local edit. Use the same
// per-entity identity and version as the merge, including tombstones.
fn contains_all<T>(remote: &[T], local: &[T], key: fn(&T) -> (&str, i64, &str)) -> bool {
    if local.len() > remote.len() {
        return false;
    }
    let versions: HashSet<_> = remote.iter().map(key).collect();
    local.iter().all(|row| versions.contains(&key(row)))
}

fn covers_snapshot(tasks: &[SyncTask], workspace: &WorkspaceData, local: &SyncEnvelope) -> bool {
    contains_all(tasks, &local.tasks, |t| {
        (&t.uid, t.updated_at, &t.updated_by)
    }) && contains_all(&workspace.groups, &local.workspace.groups, |g| {
        (&g.uid, g.updated_at, &g.updated_by)
    }) && contains_all(&workspace.comments, &local.workspace.comments, |n| {
        (&n.uid, n.updated_at, &n.updated_by)
    })
}

fn completed(db: &Db, version: LocalVersion, mut message: String, task_count: usize) -> SyncResult {
    // A status write failure must not turn a completed transfer into a retry.
    let now = chrono::Utc::now().timestamp_millis();
    let saved = serde_json::to_string(&version)
        .map_err(|e| e.to_string())
        .and_then(|json| {
            db.set_settings_batch(&[
                (LAST_SUCCESS_AT, &now.to_string()),
                (LAST_VERSION, &json),
                (LAST_ERROR, ""),
            ])
        });
    if saved.is_err() {
        message.push_str("。本机未能保存本次同步状态");
    }
    SyncResult {
        success: true,
        message,
        task_count,
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Mode {
    Manual,
    Automatic,
}

pub async fn run(app: &tauri::AppHandle, mode: Mode) -> Result<SyncResult, Failure> {
    use tauri::{Emitter, Manager};
    let state = app.state::<crate::AppState>();
    // Resolve the saved target only after imports, restores and previous runs have finished.
    let _guard = match mode {
        Mode::Manual => state.webdav_lock.lock().await,
        Mode::Automatic => tokio::select! {
            biased;
            _ = state.webdav_wake.notified() => return Err(Failure::Failed("同步计划已更新".into())),
            guard = state.webdav_lock.lock() => guard,
        },
    };
    let db = &state.db;
    if mode == Mode::Automatic && !schedule::Schedule::load(db)?.enabled {
        return Err(Failure::Failed("自动同步已关闭".into()));
    }
    let before = db.webdav_version().ok();
    let result = match crate::webdav_credentials(&state) {
        Ok((endpoint, username, password)) => sync(db, &endpoint, &username, &password, mode).await,
        Err(message) => {
            let error = Failure::Failed(message);
            error.record(db);
            Err(error)
        }
    };
    // A failed PUT can follow a committed merge. Other windows need that update too.
    if before.is_none() || before != db.webdav_version().ok() {
        let _ = app.emit("tasks-changed", ());
    }
    if mode == Mode::Automatic {
        let _ = app.emit("webdav-status-changed", ());
    } else {
        state.webdav_wake.notify_one();
    }
    result
}

async fn sync(
    db: &Db,
    endpoint: &DavEndpoint,
    username: &str,
    password: &str,
    mode: Mode,
) -> Result<SyncResult, Failure> {
    let result = merge(db, endpoint, username, password, mode).await;
    if let Err(failure) = &result {
        failure.record(db);
    }
    result
}

async fn merge(
    db: &Db,
    endpoint: &DavEndpoint,
    username: &str,
    password: &str,
    mode: Mode,
) -> Result<SyncResult, Failure> {
    let cursor = db
        .get_setting(CURSOR)?
        .and_then(|value| serde_json::from_str::<Cursor>(&value).ok());
    let mut probe = match cursor.as_ref() {
        Some(c) if strong_etag(&c.etag) && c.version.current(db)? => Some(c),
        _ => None,
    };
    let mut retried = false;
    let mut applied = 0;
    let mut ai_changed = false;
    loop {
        // Only the first request may use the cached tag. After a 412 always fetch
        // the full file, re-merge it and protect the PUT with its new version.
        let conditional = probe.take();
        let download = download_with_etag(
            endpoint,
            username,
            password,
            conditional.map(|c| c.etag.as_str()),
        )
        .await?;
        let (remote_body, remote_etag) = match download {
            WebdavDownload::NotModified => {
                // Local edits made while awaiting a 304 still need an upload.
                let version = conditional
                    .ok_or_else(|| Failure::Failed("WebDAV 未返回文件内容".into()))?
                    .version;
                if !version.current(db)? {
                    continue;
                }
                return Ok(completed(
                    db,
                    version,
                    "WebDAV 已是最新，无需传输".into(),
                    0,
                ));
            }
            WebdavDownload::NotFound => (None, Etag::Missing),
            WebdavDownload::Found { body, etag } => (Some(body), etag),
        };

        let (incoming, schema, remote_ai, workspace) =
            db::parse_webdav_payload(remote_body.as_deref())?;
        let missing = remote_body.is_none();
        drop(remote_body);
        applied += db.merge_workspace(&incoming, schema, &workspace)?;
        if let Some(ai) = remote_ai.as_ref() {
            ai_changed |= secrets::apply_remote_ai(db, ai)?;
        }

        let ai = secrets::ai_sync_snapshot(db)?;
        let ai_saved_at = ai.saved_at;
        let (snapshot, revision) = db.webdav_snapshot(ai)?;
        let version = LocalVersion {
            watermark: snapshot.watermark,
            revision,
            ai_saved_at,
        };
        let ai_note = if ai_changed {
            "，并更新了 AI 配置"
        } else {
            ""
        };
        let needs_upload = missing
            || schema < SYNC_SCHEMA
            || ai_saved_at > remote_ai.as_ref().map_or(0, |a| a.saved_at)
            || !covers_snapshot(&incoming, &workspace, &snapshot);
        if !needs_upload {
            version.save(db, remote_etag)?;
            let message = if applied == 0 && !ai_changed {
                "WebDAV 已是最新，无需上传".into()
            } else {
                format!("同步完成，本机更新了 {applied} 条{ai_note}，远端无需重写")
            };
            return Ok(completed(db, version, message, applied));
        }
        drop((incoming, workspace));
        let condition = match (missing, &remote_etag) {
            (true, _) => WriteCondition::Create,
            (false, Etag::Strong(tag) | Etag::Jianguoyun(tag)) => WriteCondition::Replace(tag),
            (false, Etag::Missing) if !retried && mode == Mode::Manual => WriteCondition::Existing,
            (false, Etag::Missing) if !retried => {
                return Err(Failure::Conflict(
                    "服务器未提供强 ETag，已停止自动上传。本机修改已保留。".into(),
                ))
            }
            (false, Etag::Invalid) => {
                return Err(Failure::Conflict(
                    "WebDAV 返回的版本号无法保护写入，已停止上传。本机修改已保留，请检查服务器是否支持强 ETag"
                        .into(),
                ))
            }
            (false, Etag::Missing) => {
                return Err(Failure::Conflict(
                    "WebDAV 冲突后未返回文件版本，已停止上传。请检查其他设备的同步状态后重试"
                        .into(),
                ))
            }
        };
        let uploaded = snapshot
            .tasks
            .iter()
            .filter(|t| t.deleted_at.is_none())
            .count();
        let body = serde_json::to_string(&snapshot).map_err(|e| e.to_string())?;
        drop(snapshot);
        match upload(endpoint, username, password, body, condition).await? {
            WebdavUpload::PreconditionFailed if !retried => retried = true,
            WebdavUpload::PreconditionFailed => {
                return Err(Failure::Conflict(
                    "WebDAV 文件再次被其他设备修改，本机更改尚未上传，请稍后重试".into(),
                ));
            }
            WebdavUpload::Uploaded { etag } => {
                // Only the uploaded snapshot can advance the cursor. The live
                // version is checked separately to warn about pending edits.
                version.save(db, etag)?;
                let mut message = if missing {
                    format!("WebDAV 上还没有数据，已上传 {uploaded} 个任务")
                } else {
                    format!("同步完成，本机更新了 {applied} 条{ai_note}，上传了 {uploaded} 个任务")
                };
                if !missing && matches!(remote_etag, Etag::Missing) {
                    message.push_str("。服务器未提供版本号，请避免多台设备同时同步");
                }
                if !version.current(db)? {
                    message.push_str("。上传期间本机有新修改，请再次同步");
                }
                return Ok(completed(db, version, message, applied));
            }
        }
    }
}

pub(super) fn restore(db: &Db, json: &str, expected_version: &str) -> Result<SyncResult, String> {
    let (backup, remote_ai) = db::parse_webdav_backup(json)?;
    let count = db.restore_webdav_parsed(&backup, expected_version)?;
    // Applying remote settings may touch the OS credential store. A rejected restore
    // must never reach it, and a later failure must not suggest repeating the overwrite.
    let suffix = match remote_ai.as_ref().map(|ai| secrets::apply_remote_ai(db, ai)) {
        Some(Ok(true)) => "，并更新了 AI 配置",
        Some(Err(_)) => "。AI 配置未能完全恢复，请在设置中检查，无需再次覆盖任务",
        _ => "",
    };
    Ok(SyncResult {
        success: true,
        message: format!("已从 WebDAV 恢复 {count} 个任务{suffix}"),
        task_count: count,
    })
}

#[cfg(test)]
mod tests;
