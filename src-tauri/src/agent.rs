use std::collections::{HashMap, HashSet, VecDeque};
#[cfg(not(any(target_os = "android", target_os = "ios")))]
use std::net::{IpAddr, SocketAddr};
#[cfg(not(any(target_os = "android", target_os = "ios")))]
use std::path::Path;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use chrono::Utc;
use serde::Deserialize;
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter};
#[cfg(not(any(target_os = "android", target_os = "ios")))]
use tauri::Manager;
#[cfg(not(any(target_os = "android", target_os = "ios")))]
use tokio::io::{AsyncReadExt, AsyncWriteExt};
#[cfg(not(any(target_os = "android", target_os = "ios")))]
use tokio::net::{TcpListener, TcpSocket};
use tokio::sync::{oneshot, watch};

pub(crate) mod access;
mod changes;
pub(crate) mod handoffs;
mod history;
mod reads;
mod reviews;
pub use reviews::new_session_id;

use crate::db::Db;
use crate::models::*;

pub const DEFAULT_AGENT_PORT: u16 = 47322;
const MAX_HEADER: usize = 64 * 1024;
const MAX_BODY: usize = 4 * 1024 * 1024;
const MAX_EVENTS: usize = 200;
const MAX_SESSIONS: usize = 64;
const DEFAULT_WAIT_MS: u64 = 180_000;
const MAX_WAIT_MS: u64 = 600_000;

static APP: OnceLock<AppHandle> = OnceLock::new();

pub fn set_app(app: AppHandle) {
    let _ = APP.set(app);
}

fn notify_tasks_changed() {
    if let Some(app) = APP.get() {
        let _ = app.emit("tasks-changed", ());
    }
}

fn notify_settings_changed() {
    if let Some(app) = APP.get() {
        let _ = app.emit("settings-changed", ());
    }
}

fn emit_popup_payload(payload: &AgentPopupPayload) {
    if let Some(app) = APP.get() {
        let _ = app.emit("agent-popup-payload", payload);
    }
}

fn quadrant_name(q: i64) -> &'static str {
    match q {
        1 => "重要且紧急（立即做）",
        2 => "重要不紧急（计划做）",
        3 => "紧急不重要（委托或快做）",
        _ => "不重要不紧急（删除或少做）",
    }
}

pub fn normalize_create_input(raw: &AgentTaskCreate) -> TaskInput {
    let (quadrant, importance, urgency, priority) = agent_task_scores(
        raw.quadrant, raw.priority, raw.importance_score, raw.urgency_score,
    );
    let title = match raw.tags.as_deref() {
        Some(tags) if !tags.is_empty() => {
            crate::db::append_tags_to_title(&raw.title, &raw.description, tags)
        }
        _ => raw.title.clone(),
    };
    TaskInput {
        title,
        description: raw.description.clone(),
        quadrant,
        priority,
        importance_score: importance,
        urgency_score: urgency,
        due_at: raw.due_at,
        recurrence: raw.recurrence.clone(),
        workspace: raw.workspace.clone(),
        links: raw.links.clone(),
    }
}

struct RunningBridge {
    url: String,
    port: u16,
    token: String,
    stop: watch::Sender<bool>,
    done: oneshot::Receiver<()>,
}

struct PopupCoordinator {
    current: AgentPopupPayload,
    waiters: HashMap<String, Vec<oneshot::Sender<AgentPopupSubmission>>>,
    submissions: HashMap<String, AgentPopupSubmission>,
    session_order: VecDeque<String>,
}

impl PopupCoordinator {
    fn new() -> Self {
        Self {
            current: AgentPopupPayload::default(),
            waiters: HashMap::new(),
            submissions: HashMap::new(),
            session_order: VecDeque::new(),
        }
    }

    fn record_submission(&mut self, submission: AgentPopupSubmission) {
        let id = submission.session_id.clone();
        if self.current.session_id == id {
            self.current.waiting = false;
            if submission.action == "cancelled"
                || (submission.action == "submitted" && (submission.errors.is_empty() || submission.applied_count > 0))
            {
                self.current.proposals.clear();
                if self.current.mode == "review" {
                    self.current.mode = "board".into();
                }
            }
        }
        if let Some(list) = self.waiters.remove(&id) {
            for tx in list {
                let _ = tx.send(submission.clone());
            }
        }
        if !id.is_empty() {
            if !self.submissions.contains_key(&id) {
                self.session_order.push_back(id.clone());
                while self.session_order.len() > MAX_SESSIONS {
                    if let Some(old) = self.session_order.pop_front() {
                        self.submissions.remove(&old);
                    }
                }
            }
            self.submissions.insert(id, submission);
        }
    }
}

pub struct AgentControl {
    data_dir: PathBuf,
    running: Mutex<Option<RunningBridge>>,
    last_error: Arc<Mutex<String>>,
    popup: Mutex<PopupCoordinator>,
    submit_lock: Mutex<()>,
    events: Mutex<VecDeque<AgentEvent>>,
    event_seq: AtomicU64,
}

impl AgentControl {
    pub fn new(data_dir: PathBuf) -> Self {
        Self {
            data_dir,
            running: Mutex::new(None),
            last_error: Arc::new(Mutex::new(String::new())),
            popup: Mutex::new(PopupCoordinator::new()),
            submit_lock: Mutex::new(()),
            events: Mutex::new(VecDeque::new()),
            event_seq: AtomicU64::new(0),
        }
    }

    pub fn discovery_path(&self) -> PathBuf {
        self.data_dir.join("agent-bridge.json")
    }

    pub fn status(&self, enabled: bool) -> AgentBridgeStatus {
        let (running, url, port, token) = self
            .running
            .lock()
            .ok()
            .and_then(|guard| {
                guard
                    .as_ref()
                    .map(|r| (true, r.url.clone(), r.port, r.token.clone()))
            })
            .unwrap_or_else(|| (false, String::new(), DEFAULT_AGENT_PORT, String::new()));
        let last_error = self
            .last_error
            .lock()
            .map(|g| g.clone())
            .unwrap_or_default();
        AgentBridgeStatus {
            running,
            enabled,
            url,
            port,
            token,
            discovery_path: self.discovery_path().display().to_string(),
            last_error,
        }
    }

    pub fn push_event(&self, kind: &str, payload: Value) -> AgentEvent {
        let seq = self.event_seq.fetch_add(1, Ordering::SeqCst) + 1;
        let event = AgentEvent {
            seq,
            kind: kind.to_string(),
            timestamp: Utc::now().timestamp_millis(),
            payload,
        };
        if let Ok(mut guard) = self.events.lock() {
            guard.push_back(event.clone());
            while guard.len() > MAX_EVENTS {
                guard.pop_front();
            }
        }
        event
    }

    pub fn events_since(&self, since_seq: u64) -> Vec<AgentEvent> {
        self.events
            .lock()
            .map(|guard| {
                guard
                    .iter()
                    .filter(|ev| ev.seq > since_seq)
                    .cloned()
                    .collect()
            })
            .unwrap_or_default()
    }

    pub fn recent_events(&self, limit: usize) -> Vec<AgentEvent> {
        self.events
            .lock()
            .map(|guard| {
                let len = guard.len();
                let skip = len.saturating_sub(limit);
                guard.iter().skip(skip).cloned().collect()
            })
            .unwrap_or_default()
    }

    pub fn current_popup(&self) -> AgentPopupPayload {
        self.popup
            .lock()
            .map(|g| g.current.clone())
            .unwrap_or_default()
    }

    pub fn set_popup_payload(&self, mut payload: AgentPopupPayload) -> AgentPopupPayload {
        if payload.session_id.trim().is_empty() {
            payload.session_id = uuid::Uuid::new_v4().to_string();
        }
        if payload.mode.trim().is_empty() {
            payload.mode = if !payload.proposals.is_empty() {
                "review".into()
            } else {
                "board".into()
            };
        }
        if payload.title.trim().is_empty() {
            payload.title = match payload.mode.as_str() {
                "review" => "确认 Agent 提议的任务".into(),
                "pick" => "选择任务发给 Agent".into(),
                "focus" => "当前焦点任务".into(),
                _ => "四象限 · Agent 迷你窗".into(),
            };
        }
        for (idx, p) in payload.proposals.iter_mut().enumerate() {
            if p.id.trim().is_empty() {
                p.id = format!("p-{}", idx + 1);
            }
            p.quadrant = p.quadrant.filter(|q| (1..=4).contains(q));
        }
        if payload.created_at == 0 {
            payload.created_at = Utc::now().timestamp_millis();
        }
        if let Ok(mut guard) = self.popup.lock() {
            guard.current = payload.clone();
        }
        emit_popup_payload(&payload);
        payload
    }

    pub fn subscribe_session(&self, session_id: &str) -> Result<AgentPopupSubmission, oneshot::Receiver<AgentPopupSubmission>> {
        let mut guard = self.popup.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(done) = guard.submissions.get(session_id) {
            return Ok(done.clone());
        }
        let (tx, rx) = oneshot::channel();
        guard
            .waiters
            .entry(session_id.to_string())
            .or_default()
            .push(tx);
        Err(rx)
    }

    /// Remove closed `oneshot::Sender`s (e.g. after timeout) and drop empty session entries.
    pub fn prune_closed_waiters(&self, session_id: &str) {
        if let Ok(mut guard) = self.popup.lock() {
            let empty = if let Some(list) = guard.waiters.get_mut(session_id) {
                list.retain(|tx| !tx.is_closed());
                list.is_empty()
            } else {
                false
            };
            if empty {
                guard.waiters.remove(session_id);
            }
        }
    }

    pub fn get_submission(&self, session_id: &str) -> Option<AgentPopupSubmission> {
        self.popup
            .lock()
            .ok()
            .and_then(|g| g.submissions.get(session_id).cloned())
    }

    pub fn clear_reviews(&self, db:&Db)->Result<usize,String>{
        let _writer=self.submit_lock.lock().map_err(|e|e.to_string())?;
        let count=db.conn.lock().map_err(|e|e.to_string())?
            .execute("UPDATE agent_reviews SET fingerprint=NULL,request_key=NULL,summary=NULL WHERE summary IS NOT NULL",[])
            .map_err(|e|e.to_string())?;
        let mut popup=self.popup.lock().map_err(|e|e.to_string())?;
        popup.submissions.clear();
        popup.session_order.clear();
        self.events.lock().map_err(|e|e.to_string())?.clear();
        Ok(count)
    }

    /// A review can still be pending when its caller did not wait for a reply.
    pub fn cancel_active_if_waiting(&self, db: &Db) -> Result<(), String> {
        let current = self.current_popup();
        if !current.session_id.is_empty()
            && (current.waiting || !current.proposals.is_empty())
            && reviews::status(self, db, &current.session_id)?["status"] == "pending"
        {
            let input = serde_json::from_value(json!({
                "session_id": current.session_id, "action": "cancelled"
            }))
            .map_err(|e| e.to_string())?;
            self.submit_popup(db, input)?;
        }
        Ok(())
    }

    /// The write and receipt commit before a waiter or event can observe success.
    pub fn submit_popup(&self, db: &Db, mut input: AgentPopupSubmitInput) -> Result<AgentPopupSubmission, String> {
        let _writer = self.submit_lock.lock().map_err(|e|e.to_string())?;
        if input.session_id.trim().is_empty(){input.session_id=self.current_popup().session_id;}
        let (mut submission,replay)=reviews::commit(self,db,&input)?;
        let policy=access::Policy::current(db)?;
        if policy.limited() {
            policy.session(&submission.session_id)?;
            submission=access::read(db, |conn| policy.filter_reply(conn,submission))?;
        }
        if replay {return Ok(submission);}
        if submission.applied_count>0 {notify_tasks_changed();}

        if let Ok(mut guard) = self.popup.lock() {
            guard.record_submission(submission.clone());
        }

        let event_kind = match submission.action.as_str() {
            "cancelled" => "popup_cancelled",
            "message" => "user_message",
            _ => "popup_submitted",
        };
        self.push_event(
            event_kind,
            serde_json::to_value(&submission).unwrap_or(Value::Null),
        );

        if input.close_after {
            hide_popup_window();
        }

        Ok(submission)
    }

    pub fn build_context(
        &self,
        db: &Db,
        include_done: bool,
        max_per_quadrant: usize,
    ) -> Result<AgentContextSnapshot, String> {
        let mut all_tasks = db.get_tasks()?;
        all_tasks.retain(|t|t.status != "canceled");
        let stats = db.get_stats()?;
        let now = Utc::now().timestamp_millis();

        let overdue: Vec<Task> = all_tasks
            .iter()
            .filter(|t| !t.done && t.due_at.is_some_and(|d| d < now))
            .cloned()
            .collect();

        let mut quadrants = Vec::with_capacity(4);
        for q in 1..=4 {
            let mut pending_count = 0usize;
            let mut done_count = 0usize;
            let mut bucket = Vec::new();
            for task in all_tasks.iter().filter(|t| t.quadrant == q) {
                if task.done {
                    done_count += 1;
                } else {
                    pending_count += 1;
                }
                if (!task.done || include_done) && bucket.len() < max_per_quadrant {
                    bucket.push(task.clone());
                }
            }
            quadrants.push(AgentQuadrantBucket {
                quadrant: q,
                name: quadrant_name(q).into(),
                pending_count,
                done_count,
                tasks: bucket,
            });
        }

        let learning_full = db.get_learning_stats().unwrap_or(LearningStats {
            total_corrections: 0,
            importance_bias: 0.0,
            urgency_bias: 0.0,
            accuracy_rate: 1.0,
            recent_corrections: Vec::new(),
        });
        let learning = AgentLearningSummary {
            total_corrections: learning_full.total_corrections,
            accuracy_rate: learning_full.accuracy_rate,
            importance_bias: learning_full.importance_bias,
            urgency_bias: learning_full.urgency_bias,
        };

        Ok(AgentContextSnapshot {
            generated_at: now,
            stats,
            overdue,
            quadrants,
            recent_events: self.recent_events(20),
            learning,
        })
    }

    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    pub async fn start(
        self: &Arc<Self>,
        db: Arc<Db>,
        preferred_port: Option<u16>,
    ) -> Result<AgentBridgeStatus, String> {
        self.stop().await;
        let port = preferred_port
            .or_else(|| {
                std::env::var("EISENHOWER_AGENT_PORT")
                    .ok()
                    .and_then(|v| v.parse::<u16>().ok())
            })
            .unwrap_or(DEFAULT_AGENT_PORT);

        let listener = bind_loopback(port).await.map_err(|e| {
            self.set_error(&e);
            e
        })?;
        let actual_port = listener.local_addr().map_err(|e| e.to_string())?.port();
        let url = format!("http://127.0.0.1:{actual_port}");
        let token = std::env::var("EISENHOWER_AGENT_TOKEN")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| {
                format!(
                    "{}{}",
                    uuid::Uuid::new_v4().simple(),
                    uuid::Uuid::new_v4().simple()
                )
            });

        let (stop_tx, stop_rx) = watch::channel(false);
        let (done_tx, done_rx) = oneshot::channel();
        let server_db = Arc::clone(&db);
        let server_agent = Arc::clone(self);
        let server_token = token.clone();
        tokio::spawn(async move {
            run_bridge_server(listener, server_db, server_agent, server_token, stop_rx).await;
            let _ = done_tx.send(());
        });

        write_discovery_file(
            &self.discovery_path(),
            &self.data_dir.join("tasks.db"),
            &url,
            actual_port,
            &token,
        )?;

        if let Ok(mut guard) = self.running.lock() {
            *guard = Some(RunningBridge {
                url,
                port: actual_port,
                token,
                stop: stop_tx,
                done: done_rx,
            });
        }
        self.set_error("");
        Ok(self.status(true))
    }

    #[cfg(any(target_os = "android", target_os = "ios"))]
    pub async fn start(
        self: &Arc<Self>,
        _db: Arc<Db>,
        _preferred_port: Option<u16>,
    ) -> Result<AgentBridgeStatus, String> {
        Err("移动端不提供本地 Agent Bridge 监听服务".into())
    }

    pub async fn stop(&self) {
        let done = {
            let mut guard = match self.running.lock() {
                Ok(g) => g,
                Err(_) => return,
            };
            guard.take().map(|r| {
                let _ = r.stop.send(true);
                r.done
            })
        };
        if let Some(done) = done {
            let _ = tokio::time::timeout(Duration::from_secs(2), done).await;
        }
        self.remove_discovery_file();
    }

    pub fn remove_discovery_file(&self) {
        let path = self.discovery_path();
        if path.exists() {
            let _ = std::fs::remove_file(path);
        }
    }

    fn set_error(&self, msg: &str) {
        if let Ok(mut guard) = self.last_error.lock() {
            *guard = msg.to_string();
        }
    }
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
pub fn show_popup_window(
    always_on_top: Option<bool>,
    width: Option<f64>,
    height: Option<f64>,
) -> Result<(), String> {
    let app = APP.get().ok_or("应用尚未就绪")?;
    let win = app
        .get_webview_window("agent-popup")
        .ok_or("未找到 agent-popup 窗口")?;
    if let (Some(w), Some(h)) = (width, height) {
        let w = w.clamp(360.0, 1200.0);
        let h = h.clamp(420.0, 1000.0);
        let _ = win.set_size(tauri::Size::Logical(tauri::LogicalSize::new(w, h)));
    }
    if let Some(top) = always_on_top {
        let _ = win.set_always_on_top(top);
    }
    let _ = win.unminimize();
    win.show().map_err(|e| e.to_string())?;
    let _ = win.set_focus();
    Ok(())
}

#[cfg(any(target_os = "android", target_os = "ios"))]
pub fn show_popup_window(
    _always_on_top: Option<bool>,
    _width: Option<f64>,
    _height: Option<f64>,
) -> Result<(), String> {
    Err("移动端没有独立的 Agent 迷你窗口".into())
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
pub fn hide_popup_window() {
    if let Some(app) = APP.get() {
        if let Some(win) = app.get_webview_window("agent-popup") {
            let _ = win.hide();
        }
    }
}

#[cfg(any(target_os = "android", target_os = "ios"))]
pub fn hide_popup_window() {}

pub(crate) fn validate_proposals(proposals: &[AgentProposal]) -> Result<(), String> {
    static ACTIONS: OnceLock<HashMap<String, String>> = OnceLock::new();
    let actions = ACTIONS.get_or_init(|| {
        serde_json::from_str(include_str!("../../agent/proposal-actions.json"))
            .expect("invalid proposal-actions.json")
    });
    for p in proposals {
        if !actions.contains_key(&p.action) {
            return Err("不支持的提案操作，请核对 action 或升级服务。".into());
        }
        if p.action == "restore" && p.task_id.unwrap_or(0) < 1 {
            return Err("恢复提案需要原任务的整数 task_id。".into());
        }
        if p.action == "create" && p.task_id.is_some() {
            return Err("新增提案不能指定 task_id，请核对操作并升级小窗。".into());
        }
    }
    Ok(())
}

// Proposal IDs label cards, while task_id identifies the task to change.
// Preview and submit must perform the very same sparse updates.
fn proposal_ops(proposals: &[AgentProposal]) -> Result<Vec<AgentBatchOp>, String> {
    validate_proposals(proposals)?;
    Ok(proposals.iter().map(|p| AgentBatchOp {
        action: p.action.clone(),
        task_id: p.task_id,
        title: Some(p.title.clone()),
        description: p.description.clone(),
        quadrant: p.quadrant,
        priority: p.priority,
        importance_score: p.importance_score,
        urgency_score: p.urgency_score,
        due_at: p.due_at,
        recurrence: p.recurrence.clone(),
        done: p.done,
        workspace: p.workspace.clone(),
        links: p.links.clone(),
        ..Default::default()
    }).collect())
}

pub fn preview_proposals(db: &Db, proposals: &[AgentProposal], cursor: Option<&str>) -> Result<crate::planning::Preview, String> {
    db.preview_agent_page(&proposal_ops(proposals)?, cursor)
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
async fn bind_loopback(preferred: u16) -> Result<TcpListener, String> {
    let try_bind = |port: u16| -> Result<TcpListener, String> {
        let addr: SocketAddr = format!("127.0.0.1:{port}")
            .parse()
            .map_err(|_| "回环地址无效".to_string())?;
        let socket = TcpSocket::new_v4().map_err(|e| e.to_string())?;
        socket.set_reuseaddr(true).map_err(|e| e.to_string())?;
        socket.bind(addr).map_err(|e| e.to_string())?;
        socket.listen(128).map_err(|e| e.to_string())
    };
    if preferred != 0 {
        if let Ok(listener) = try_bind(preferred) {
            return Ok(listener);
        }
    }
    try_bind(0).map_err(|e| format!("无法监听本地 Agent Bridge 端口: {e}"))
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn write_discovery_file(
    path: &Path,
    db_path: &Path,
    url: &str,
    port: u16,
    token: &str,
) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let payload = json!({
        "pid": std::process::id(),
        "version": env!("CARGO_PKG_VERSION"),
        "url": url,
        "port": port,
        "token": token,
        "db_path": db_path.display().to_string(),
        "started_at": Utc::now().timestamp_millis(),
    });
    let text = serde_json::to_string_pretty(&payload).map_err(|e| e.to_string())?;
    std::fs::write(path, text).map_err(|e| format!("写入 Agent 发现文件失败: {e}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600));
    }
    Ok(())
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
async fn run_bridge_server(
    listener: TcpListener,
    db: Arc<Db>,
    agent: Arc<AgentControl>,
    token: String,
    mut stop: watch::Receiver<bool>,
) {
    loop {
        tokio::select! {
            changed = stop.changed() => {
                if changed.is_err() || *stop.borrow() {
                    break;
                }
            }
            accepted = listener.accept() => {
                let Ok((socket, addr)) = accepted else { break };
                if !is_loopback(addr.ip()) {
                    continue;
                }
                let db = Arc::clone(&db);
                let agent = Arc::clone(&agent);
                let token = token.clone();
                tokio::spawn(async move {
                    let _ = handle_connection(socket, db, agent, &token).await;
                });
            }
        }
    }
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn is_loopback(ip: IpAddr) -> bool {
    ip.is_loopback()
}

struct BridgeRequest {
    method: String,
    path: String,
    query: HashMap<String, String>,
    authorization: String,
    origin: String,
    body: Vec<u8>,
}

#[derive(Debug, Deserialize)]
struct PopupOpenApiInput {
    #[serde(default)]
    session_id: String,
    #[serde(default)]
    mode: String,
    #[serde(default)]
    title: String,
    #[serde(default)]
    message: String,
    #[serde(default)]
    quadrant: Option<i64>,
    #[serde(default)]
    task_ids: Vec<i64>,
    #[serde(default)]
    task_notes: HashMap<String, String>,
    #[serde(default)]
    include_done: bool,
    #[serde(default)]
    proposals: Vec<AgentProposal>,
    #[serde(default)]
    always_on_top: Option<bool>,
    #[serde(default)]
    width: Option<f64>,
    #[serde(default)]
    height: Option<f64>,
    #[serde(default)]
    wait: bool,
    #[serde(default)]
    timeout_ms: Option<u64>,
}

#[derive(Debug, Deserialize)]
struct BatchCreateInput {
    tasks: Vec<AgentTaskCreate>,
}

#[derive(Debug, Deserialize)]
struct ClassifyApiInput {
    description: String,
}

#[derive(Debug, Deserialize)]
struct ReorderApiInput {
    moves: Vec<TaskMove>,
}

#[derive(Debug, Deserialize)]
struct RestoreApiInput {
    ids: Vec<i64>,
}

#[derive(Debug, Deserialize)]
struct PopupPreviewInput {
    accepted_proposals: Vec<AgentProposal>,
    cursor: Option<String>,
}

#[derive(Debug, Deserialize)]
struct BatchOpsApiInput {
    cursor: Option<String>,
    ops: Vec<AgentBatchOp>,
    preconditions: Option<crate::batch_guard::Preconditions>,
    idempotency_key: Option<String>,
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
async fn handle_connection(
    mut socket: tokio::net::TcpStream,
    db: Arc<Db>,
    agent: Arc<AgentControl>,
    token: &str,
) -> Result<(), String> {
    let response = match read_bridge_request(&mut socket).await {
        Err(err) => http_json_response("400 Bad Request", "", &json!({ "error": err })),
        Ok(req) => {
            let cors_origin = allowed_origin(&req.origin);
            if req.method == "OPTIONS" {
                http_options_response(cors_origin)
            } else if !authorized(&req, token) {
                http_json_response(
                    "401 Unauthorized",
                    cors_origin,
                    &json!({ "error": "unauthorized" }),
                )
            } else {
                match dispatch_bridge(&db, &agent, &req).await {
                    Ok(val) => http_json_response("200 OK", cors_origin, &val),
                    Err((status, msg)) => {
                        http_json_response(status, cors_origin, &json!({ "error": msg }))
                    }
                }
            }
        }
    };
    let _ = tokio::time::timeout(Duration::from_secs(15), socket.write_all(response.as_bytes()))
        .await;
    Ok(())
}

fn allowed_origin(origin: &str) -> &str {
    let trimmed = origin.trim();
    if trimmed.starts_with("http://127.0.0.1:")
        || trimmed.starts_with("http://localhost:")
        || trimmed == "http://127.0.0.1"
        || trimmed == "http://localhost"
        || trimmed == "tauri://localhost"
        || trimmed == "http://tauri.localhost"
    {
        trimmed
    } else {
        ""
    }
}

fn authorized(req: &BridgeRequest, expected_token: &str) -> bool {
    if let Some(presented) = req.authorization.strip_prefix("Bearer ") {
        if constant_time_eq(presented.trim().as_bytes(), expected_token.as_bytes()) {
            return true;
        }
    }
    if let Some(query_token) = req.query.get("token") {
        if constant_time_eq(query_token.trim().as_bytes(), expected_token.as_bytes()) {
            return true;
        }
    }
    false
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

async fn dispatch_bridge(
    db: &Arc<Db>,
    agent: &Arc<AgentControl>,
    req: &BridgeRequest,
) -> Result<Value, (&'static str, String)> {
    let method = req.method.as_str();
    let path = req.path.as_str();
    let gate = access::GATE.read().await;
    let policy = access::Policy::current(db).map_err(err_400)?;
    policy.route(method,path,&req.query).map_err(|e|("403 Forbidden",e))?;

    match (method, path) {
        ("GET", "/v1/access") => policy.describe(db,false).map_err(err_400),
        ("GET", "/v1/health") => {
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            let popup_visible = APP
                .get()
                .and_then(|app| app.get_webview_window("agent-popup"))
                .and_then(|w| w.is_visible().ok())
                .unwrap_or(false);
            #[cfg(any(target_os = "android", target_os = "ios"))]
            let popup_visible = false;
            Ok(json!({
                "ok": true,
                "service": "eisenhower-matrix",
                "version": env!("CARGO_PKG_VERSION"),
                "mode": "tauri",
                "task_planning": true,
                "compact_tasks": true,
                "task_workspace": true,
                "guarded_batches": true,
                "preview_pages": true,
                "restore_proposals": true,
                "agent_reads": true,
                "history_reads": true,
                "change_feed": true,
                "handoffs": true,
                "duplicate_titles": true,
                "durable_reviews": true,
                "access_policy": true,
                "popup_visible": popup_visible,
            }))
        }

        ("GET", "/v1/context" | "/v1/triage") if reads::wants_brief(&req.query) => {
            access::read(db,|conn|reads::brief(conn,&req.query)).map_err(err_400)
        }
        ("GET", "/v1/context") => {
            let include_done = parse_bool_query(&req.query, "include_done").unwrap_or(false);
            let max_per_quadrant = req
                .query
                .get("max_per_quadrant")
                .and_then(|v| v.parse::<usize>().ok())
                .unwrap_or(30)
                .clamp(1, 500);
            let ctx = agent
                .build_context(db, include_done, max_per_quadrant)
                .map_err(err_400)?;
            serde_json::to_value(ctx).map_err(err_500)
        }

        ("GET", "/v1/duplicates/titles") => {
            access::read(db, |conn| reads::duplicate_titles(conn, &req.query)).map_err(err_400)
        }
        ("GET", "/v1/handoff") => {
            access::read(db, |c| handoffs::resume_in(c, req.query.get("group_id").map(String::as_str))).map_err(err_400)
        }
        ("POST", "/v1/handoff") => {
            let input = serde_json::from_slice(&req.body).map_err(err_400)?;
            handoffs::save_inner(db, input, true).map_err(err_400)
        }
        ("GET", "/v1/changes") => {
            access::read(db, |conn| changes::read(conn, &req.query)).map_err(err_400)
        }
        ("GET", "/v1/stats") => {
            let stats = db.get_stats().map_err(err_500)?;
            serde_json::to_value(stats).map_err(err_500)
        }

        ("GET", "/v1/triage") => {
            let triage = db.get_triage().map_err(err_500)?;
            serde_json::to_value(triage).map_err(err_500)
        }

        ("GET", "/v1/analytics") => {
            let days = req
                .query
                .get("days")
                .and_then(|v| v.parse::<i64>().ok())
                .unwrap_or(30);
            let stale_days = req
                .query
                .get("stale_days")
                .and_then(|v| v.parse::<i64>().ok())
                .unwrap_or(7);
            let analytics = db.get_analytics(days, stale_days).map_err(err_500)?;
            serde_json::to_value(analytics).map_err(err_500)
        }

        ("GET", "/v1/learning") => {
            let stats = db.get_learning_stats().map_err(err_500)?;
            serde_json::to_value(stats).map_err(err_500)
        }

        ("GET", "/v1/digest") => {
            let period = req
                .query
                .get("period")
                .map(String::as_str)
                .unwrap_or("daily");
            let days = req.query.get("days").and_then(|v| v.parse::<i64>().ok());
            let digest = db.get_digest(period, days).map_err(err_500)?;
            serde_json::to_value(digest).map_err(err_500)
        }

        ("GET", "/v1/update/check") => {
            let info = crate::updater::check_latest_and_cache(db)
                .await
                .map_err(err_500)?;
            serde_json::to_value(info).map_err(err_500)
        }

        ("GET", "/v1/ai/config") => {
            let view = crate::read_ai_config_view(db).map_err(err_500)?;
            serde_json::to_value(view).map_err(err_500)
        }

        ("PUT", "/v1/ai/config") | ("POST", "/v1/ai/config") => {
            let patch: AgentAiConfigPatch = serde_json::from_slice(&req.body)
                .map_err(|e| err_400(format!("JSON 解析失败: {e}")))?;
            let run_test = patch.test;
            let view = crate::apply_ai_config_patch(db, patch).map_err(err_400)?;
            notify_settings_changed();
            let mut out = json!({
                "ok": true,
                "config": view,
            });
            if run_test {
                match crate::classify_with_db(db, "测试任务：明天上午发布核心服务安全补丁").await {
                    Ok(res) => {
                        out["test_ok"] = json!(true);
                        out["test_result"] = serde_json::to_value(res).map_err(err_500)?;
                    }
                    Err(err) => {
                        out["test_ok"] = json!(false);
                        out["test_error"] = json!(err);
                    }
                }
            }
            Ok(out)
        }

        ("POST", "/v1/ai/classify") => {
            let input: AgentAiClassifyInput = serde_json::from_slice(&req.body)
                .map_err(|e| err_400(format!("JSON 解析失败: {e}")))?;
            if input.description.trim().is_empty() {
                return Err(("400 Bad Request", "description 不能为空".into()));
            }
            let res = crate::classify_with_db(db, &input.description)
                .await
                .map_err(err_500)?;
            serde_json::to_value(res).map_err(err_500)
        }

        ("POST", "/v1/history/find" | "/v1/history/scope") => {
            let input: history::Input = serde_json::from_slice(&req.body).map_err(err_400)?;
            access::read(db, |conn| if path.ends_with("/find") {
                history::find(conn, &input)
            } else {
                history::scope(conn, &input)
            }).map_err(err_400)
        }

        ("GET", "/v1/history/notes" | "/v1/groups" | "/v1/tasks") => {
            access::read(db,|conn|reads::collection(conn,path,&req.query)).map_err(err_400)
        }

        ("POST", "/v1/tasks") => {
            if let Ok(batch) = serde_json::from_slice::<BatchCreateInput>(&req.body) {
                if batch.tasks.is_empty() {
                    return Err(("400 Bad Request", "tasks 不能为空".into()));
                }
                let inputs: Vec<TaskInput> =
                    batch.tasks.iter().map(normalize_create_input).collect();
                let created = db.create_tasks_batch(&inputs).map_err(err_400)?;
                notify_tasks_changed();
                Ok(json!({ "created": created, "count": created.len() }))
            } else {
                let raw: AgentTaskCreate =
                    serde_json::from_slice(&req.body).map_err(|e| err_400(format!("JSON 解析失败: {e}")))?;
                let input = normalize_create_input(&raw);
                let task = db.create_task(&input).map_err(err_400)?;
                notify_tasks_changed();
                Ok(json!({ "task": task }))
            }
        }

        ("POST", "/v1/tasks/reorder") => {
            let body: ReorderApiInput =
                serde_json::from_slice(&req.body).map_err(|e| err_400(format!("JSON 解析失败: {e}")))?;
            db.reorder_tasks(&body.moves).map_err(err_400)?;
            notify_tasks_changed();
            Ok(json!({ "ok": true, "moved": body.moves.len() }))
        }

        ("POST", "/v1/tasks/restore") => {
            let body: RestoreApiInput =
                serde_json::from_slice(&req.body).map_err(|e| err_400(format!("JSON 解析失败: {e}")))?;
            if body.ids.is_empty() {
                return Err(err_400("ids 不能为空"));
            }
            let restored = db.restore_tasks(&body.ids).map_err(err_400)?;
            if restored > 0 {
                notify_tasks_changed();
            }
            let tasks = db.get_tasks_by_ids(&body.ids).unwrap_or_default();
            Ok(json!({ "ok": true, "restored": restored, "tasks": tasks }))
        }

        ("POST", "/v1/tasks/preview") => {
            let body: BatchOpsApiInput = serde_json::from_slice(&req.body).map_err(err_400)?;
            serde_json::to_value(db.preview_agent_page(&body.ops, body.cursor.as_deref()).map_err(err_400)?).map_err(err_500)
        }

        ("POST", "/v1/tasks/batch") => {
            let body: BatchOpsApiInput =
                serde_json::from_slice(&req.body).map_err(|e| err_400(format!("JSON 解析失败: {e}")))?;
            let res = access::commit(db, &body).map_err(err_400)?;
            notify_tasks_changed();
            serde_json::to_value(res).map_err(err_500)
        }

        ("POST", "/v1/tasks/classify") => {
            let body: ClassifyApiInput =
                serde_json::from_slice(&req.body).map_err(|e| err_400(format!("JSON 解析失败: {e}")))?;
            let result = crate::classify_with_db(db, &body.description)
                .await
                .map_err(err_400)?;
            serde_json::to_value(result).map_err(err_500)
        }

        ("GET", "/v1/popup/state") => {
            let mut payload = agent.current_popup();
            if !payload.session_id.is_empty() {policy.session(&payload.session_id).map_err(err_400)?;}
            payload.access=Some(policy.describe(db,false).map_err(err_400)?);
            serde_json::to_value(payload).map_err(err_500)
        }

        ("POST", "/v1/popup/preview") => {
            let input: PopupPreviewInput = serde_json::from_slice(&req.body).map_err(err_400)?;
            let preview = preview_proposals(db, &input.accepted_proposals, input.cursor.as_deref()).map_err(err_400)?;
            serde_json::to_value(preview).map_err(err_500)
        }

        ("POST", "/v1/popup") => {
            let input: PopupOpenApiInput = if req.body.is_empty() {
                serde_json::from_value(json!({})).map_err(err_400)?
            } else {
                serde_json::from_slice(&req.body)
                    .map_err(|e| err_400(format!("JSON 解析失败: {e}")))?
            };

            let session_id = if policy.limited() {
                let conn = db.conn.lock().map_err(err_500)?;
                if !input.proposals.is_empty() {
                    let ops = proposal_ops(&input.proposals).map_err(err_400)?;
                    policy.ops(&conn, &ops, true).map_err(err_400)?;
                }
                let mut ids=input.task_ids.clone();
                for key in input.task_notes.keys() {ids.push(key.parse::<i64>().map_err(err_400)?);}
                policy.ids(&conn,&ids).map_err(err_400)?;
                format!("{}{}",policy.prefix,uuid::Uuid::new_v4())
            } else {
                validate_proposals(&input.proposals).map_err(err_400)?;
                reviews::open(db, &input.session_id).map_err(err_400)?
            };
            let payload = agent.set_popup_payload(AgentPopupPayload {
                access: Some(policy.describe(db,false).map_err(err_400)?),
                session_id,
                mode: input.mode,
                title: input.title,
                message: input.message,
                quadrant: input.quadrant,
                task_ids: input.task_ids,
                task_notes: input.task_notes,
                include_done: input.include_done,
                proposals: input.proposals,
                always_on_top: input.always_on_top.or(Some(true)),
                waiting: input.wait,
                created_at: Utc::now().timestamp_millis(),
            });

            show_popup_window(payload.always_on_top, input.width, input.height)
                .map_err(err_500)?;

            if !input.wait {
                return Ok(json!({
                    "session_id": payload.session_id,
                    "status": "opened",
                    "payload": payload,
                }));
            }

            let timeout_ms = input
                .timeout_ms
                .unwrap_or(DEFAULT_WAIT_MS)
                .clamp(1_000, MAX_WAIT_MS);
            drop(gate);
            if let Err(rx)=agent.subscribe_session(&payload.session_id) {
                if !matches!(tokio::time::timeout(Duration::from_millis(timeout_ms),rx).await,Ok(Ok(_))) {
                    agent.prune_closed_waiters(&payload.session_id);
                    return Ok(json!({"session_id":payload.session_id,"status":"timeout",
                        "message":"等待用户交互超时，可稍后查询原会话结果"}));
                }
            }
            reviews::status(agent,db,&payload.session_id).map_err(err_400)
        }

        ("POST", "/v1/popup/submit") => {
            let input: AgentPopupSubmitInput =
                serde_json::from_slice(&req.body).map_err(|e| err_400(format!("JSON 解析失败: {e}")))?;
            let submission = agent.submit_popup(db, input).map_err(err_400)?;
            serde_json::to_value(submission).map_err(err_500)
        }

        ("POST", "/v1/popup/close") => {
            agent.cancel_active_if_waiting(db).map_err(err_400)?;
            hide_popup_window();
            Ok(json!({ "ok": true }))
        }

        ("GET", "/v1/events") => {
            let since = req
                .query
                .get("since_seq")
                .and_then(|v| v.parse::<u64>().ok())
                .unwrap_or(0);
            let events = agent.events_since(since);
            let latest_seq = events.last().map(|e| e.seq).unwrap_or(since);
            Ok(json!({
                "latest_seq": latest_seq,
                "events": events,
            }))
        }

        _ => {
            if path.starts_with("/v1/popup/session/") {drop(gate);}
            dispatch_dynamic_route(db, agent, method, path, req).await
        }
    }
}

async fn dispatch_dynamic_route(
    db: &Arc<Db>,
    agent: &Arc<AgentControl>,
    method: &str,
    path: &str,
    req: &BridgeRequest,
) -> Result<Value, (&'static str, String)> {
    if let Some(session_id) = path.strip_prefix("/v1/popup/session/") {
        if method == "GET" && !session_id.is_empty() {
            let wait = parse_bool_query(&req.query, "wait").unwrap_or(false);
            let result=reviews::status(agent,db,session_id).map_err(err_500)?;
            if !wait || result["status"]!="pending" {return Ok(result);}
            let timeout_ms=req.query.get("timeout_ms").and_then(|v|v.parse::<u64>().ok())
                .unwrap_or(30_000).clamp(1_000,MAX_WAIT_MS);
            if let Err(rx)=agent.subscribe_session(session_id){
                let _=tokio::time::timeout(Duration::from_millis(timeout_ms),rx).await;
                agent.prune_closed_waiters(session_id);
            }
            return reviews::status(agent,db,session_id).map_err(err_500);
        }
    }

    if let Some(rest) = path.strip_prefix("/v1/tasks/") {
        if method=="GET" && rest.ends_with("/notes") && rest.matches('/').count()==1 {
            return access::read(db,|conn|reads::collection(conn,path,&req.query)).map_err(err_400);
        }
        if let Some(id_str) = rest.strip_suffix("/events") {
            if method == "GET" {
                let id = id_str.parse::<i64>().map_err(|_| err_400("无效的任务 id"))?;
                let limit = req
                    .query
                    .get("limit")
                    .and_then(|v| v.parse::<usize>().ok())
                    .unwrap_or(50);
                let events = access::read(db, |c| Db::task_events_in(c,id,limit)).map_err(err_500)?;
                return Ok(json!({ "task_id": id, "count": events.len(), "events": events }));
            }
        }
        if let Some(id_str) = rest.strip_suffix("/toggle") {
            if method == "POST" {
                let id = id_str.parse::<i64>().map_err(|_| err_400("无效的任务 id"))?;
                let next_task = db.toggle_done(id).map_err(err_400)?;
                notify_tasks_changed();
                let task = db.get_task(id).map_err(err_500)?;
                return Ok(json!({ "ok": true, "task": task, "next_task": next_task }));
            }
        }
        if let Ok(id) = rest.parse::<i64>() {
            match method {
                "GET" => {
                    let task = access::read(db, |c| Db::tasks_by_ids_in(c,&[id]))
                        .map_err(err_500)?.pop()
                        .ok_or_else(|| ("404 Not Found", "任务不存在".into()))?;
                    return Ok(json!({ "task": task }));
                }
                "PATCH" | "PUT" => {
                    let patch: AgentTaskPatch = serde_json::from_slice(&req.body)
                        .map_err(|e| err_400(format!("JSON 解析失败: {e}")))?;
                    if patch.title.as_deref().is_some_and(|t| t.trim().is_empty()) {
                        return Err(err_400("任务标题不能为空"));
                    }
                    let result = db.execute_batch_ops(&[AgentBatchOp {
                        action: "update".into(),
                        id: Some(id),
                        title: patch.title,
                        description: patch.description,
                        quadrant: patch.quadrant,
                        priority: patch.priority,
                        due_at: patch.due_at,
                        recurrence: patch.recurrence,
                        done: patch.done,
                        tags: patch.tags,
                        workspace: patch.workspace,
                        links: patch.links,
                        ..Default::default()
                    }]).map_err(err_400)?;
                    let next_task = result.spawned_tasks.into_iter().next();
                    notify_tasks_changed();
                    let updated = db.get_task(id).map_err(err_500)?;
                    return Ok(json!({ "task": updated, "next_task": next_task }));
                }
                "DELETE" => {
                    db.delete_task(id).map_err(err_400)?;
                    notify_tasks_changed();
                    return Ok(json!({ "ok": true, "deleted_id": id }));
                }
                _ => {}
            }
        }
    }

    Err(("404 Not Found", format!("未知接口: {method} {path}")))
}

fn workspace_page(query:&HashMap<String,String>)->Result<(usize,usize),String>{
    let parse = |k:&str, default:usize| query.get(k).map_or(Some(default),|s| {
        if !s.bytes().all(|b|b.is_ascii_digit()){return None;}
        s.parse::<usize>().ok()
    });
    let limit=parse("limit",30).filter(|n|(1..=100).contains(n)).ok_or("limit 应为 1–100")?;
    let offset=parse("offset",0).filter(|&n|n as u64<=9_007_199_254_740_991).ok_or("offset 应为非负整数")?;
    Ok((limit,offset))
}

fn effective_done_filter(query: &HashMap<String, String>) -> Option<bool> {
    let done_raw = query
        .get("done")
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty());
    let done_all = matches!(done_raw.as_deref(), Some("all"));
    let done = parse_bool_query(query, "done");
    let include_done = done_all
        || parse_bool_query(query, "include_done").unwrap_or(false)
        || parse_bool_query(query, "deleted_only").unwrap_or(false);
    let has_completed_range = query.contains_key("completed_after") || query.contains_key("completed_before");
    // 默认仅返回未完成项目；若按完成时间区间查询且未显式指定 done，则默认查已完成项。
    match done {
        Some(d) => Some(d),
        None if has_completed_range || (done_raw.is_none() && query.get("status").is_some_and(|v|v=="done")) => Some(true),
        None if include_done => None,
        None => Some(false),
    }
}

#[cfg(test)]
fn filter_tasks(tasks: Vec<Task>, query: &HashMap<String, String>) -> Vec<Task> {
    filter_tasks_at(tasks,query,Utc::now().timestamp_millis())
}

fn filter_tasks_at(tasks: Vec<Task>, query: &HashMap<String, String>,now:i64) -> Vec<Task> {
    let quadrant = query.get("quadrant").and_then(|v| v.parse::<i64>().ok());
    let effective_done = effective_done_filter(query);
    let overdue_only = parse_bool_query(query, "overdue").unwrap_or(false);
    let has_due = parse_bool_query(query, "has_due");
    let recurring = parse_bool_query(query, "recurring");
    let blocked = parse_bool_query(query, "blocked");
    let status = query.get("status");
    let group = query.get("group_id");
    let archived = parse_bool_query(query,"archived");
    let actionable = parse_bool_query(query,"actionable");
    let trash = parse_bool_query(query,"deleted_only")==Some(true);
    let parent_id = query.get("parent_id").map(|v| v.trim().trim_start_matches('#'));
    let due_after = query.get("due_after").and_then(|v| v.parse::<i64>().ok());
    let due_before = query.get("due_before").and_then(|v| v.parse::<i64>().ok());
    let due_within_hours = query
        .get("due_within_hours")
        .and_then(|v| v.parse::<f64>().ok())
        .filter(|v| v.is_finite() && *v > 0.0);
    let created_after = query.get("created_after").and_then(|v| v.parse::<i64>().ok());
    let created_before = query.get("created_before").and_then(|v| v.parse::<i64>().ok());
    let completed_after = query.get("completed_after").and_then(|v| v.parse::<i64>().ok());
    let completed_before = query.get("completed_before").and_then(|v| v.parse::<i64>().ok());
    let sort = query
        .get("sort")
        .map(|s| s.trim().to_ascii_lowercase())
        .unwrap_or_default();
    let keyword = query
        .get("q")
        .map(|s| s.trim().to_lowercase())
        .filter(|s| !s.is_empty());
    let tag_filters: Option<Vec<String>> = {
        let mut list: Vec<String> = Vec::new();
        for key in ["tag", "tags"] {
            if let Some(raw) = query.get(key) {
                for part in raw.split(',') {
                    let clean = part.trim().trim_start_matches('#').to_lowercase();
                    if !clean.is_empty() && !list.contains(&clean) {
                        list.push(clean);
                    }
                }
            }
        }
        if list.is_empty() { None } else { Some(list) }
    };
    let ids: Option<HashSet<&str>> = query.get("ids").map(|raw| {
        raw.split(',').map(|p| p.trim().trim_start_matches('#')).collect()
    });
    let limit = query
        .get("limit")
        .and_then(|v| v.parse::<usize>().ok())
        .filter(|&n| n > 0);
    let due_within_cutoff = due_within_hours.map(|h| now.saturating_add((h * 3_600_000.0).round() as i64));

    let mut out: Vec<Task> = tasks
        .into_iter()
        .filter(|t| {
            if let Some(q) = quadrant {
                if t.quadrant != q {
                    return false;
                }
            }
            if status.map_or(!trash && t.status=="canceled",|s|s!=&t.status)
                || group.is_some_and(|g|t.group_id.as_ref()!=Some(g))
                || archived.is_some_and(|a|a!=(t.archived_at.is_some() || t.group_archived_at.is_some()))
                || actionable.is_some_and(|a|a!=t.actionable()) { return false; }
            if blocked.is_some_and(|wanted| t.done || crate::planning::blocked(t) != wanted) {
                return false;
            }
            if let Some(parent) = parent_id {
                let Some(id) = t.plan.as_ref().and_then(|p| p.parent_id) else { return false };
                if parent != id.to_string() && !t.display_id.rsplit_once('.').is_some_and(|(p, _)| p == parent) {
                    return false;
                }
            }
            if let Some(d) = effective_done {
                if t.done != d {
                    return false;
                }
            }
            if overdue_only && (t.done || !t.due_at.is_some_and(|due| due < now)) {
                return false;
            }
            if let Some(want_due) = has_due {
                if t.due_at.is_some() != want_due {
                    return false;
                }
            }
            if let Some(want_rec) = recurring {
                let is_rec = t.recurrence.as_deref().is_some_and(|r| !r.is_empty());
                if is_rec != want_rec {
                    return false;
                }
            }
            if let Some(after) = due_after {
                if !t.due_at.is_some_and(|due| due >= after) {
                    return false;
                }
            }
            if let Some(before) = due_before {
                if !t.due_at.is_some_and(|due| due <= before) {
                    return false;
                }
            }
            if let Some(cutoff) = due_within_cutoff {
                if t.done || !t.due_at.is_some_and(|due| due <= cutoff) {
                    return false;
                }
            }
            if let Some(after) = created_after {
                if t.created_at < after {
                    return false;
                }
            }
            if let Some(before) = created_before {
                if t.created_at > before {
                    return false;
                }
            }
            if let Some(after) = completed_after {
                if !t.completed_at.is_some_and(|c| c >= after) {
                    return false;
                }
            }
            if let Some(before) = completed_before {
                if !t.completed_at.is_some_and(|c| c <= before) {
                    return false;
                }
            }
            if let Some(ref list) = ids {
                if !list.contains(t.display_id.as_str()) && !list.contains(t.id.to_string().as_str()) {
                    return false;
                }
            }
            if let Some(ref wanted_tags) = tag_filters {
                let task_tags = crate::db::extract_tags(&t.title, &t.description);
                if !wanted_tags.iter().any(|w| task_tags.contains(w)) {
                    return false;
                }
            }
            if let Some(ref kw) = keyword {
                if let Some(number) = kw.strip_prefix('#') {
                    if number.split('.').all(|s| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit())) {
                        return t.display_id == number;
                    }
                }
                if &t.display_id == kw {
                    return true;
                }
                let hay = format!("{} {}", t.title, t.description).to_lowercase();
                if !hay.contains(kw) {
                    return false;
                }
            }
            true
        })
        .collect();

    match sort.as_str() {
        "due_asc" => out.sort_by(|a, b| {
            let a_key = a.due_at.unwrap_or(i64::MAX);
            let b_key = b.due_at.unwrap_or(i64::MAX);
            a_key.cmp(&b_key).then_with(|| b.priority.total_cmp(&a.priority)).then_with(|| a.id.cmp(&b.id))
        }),
        "created_desc" => out.sort_by(|a, b| b.created_at.cmp(&a.created_at).then_with(|| b.id.cmp(&a.id))),
        "created_asc" | "oldest" => out.sort_by(|a, b| a.created_at.cmp(&b.created_at).then_with(|| a.id.cmp(&b.id))),
        "completed_desc" => out.sort_by(|a, b| {
            let a_key = a.completed_at.unwrap_or(0);
            let b_key = b.completed_at.unwrap_or(0);
            b_key.cmp(&a_key).then_with(|| b.id.cmp(&a.id))
        }),
        _ => {}
    }

    if let Some(limit) = limit {
        out.truncate(limit);
    }
    out
}

fn parse_bool_query(query: &HashMap<String, String>, key: &str) -> Option<bool> {
    match query.get(key).map(|s| s.trim().to_ascii_lowercase()) {
        Some(ref s) if s == "1" || s == "true" || s == "yes" => Some(true),
        Some(ref s) if s == "0" || s == "false" || s == "no" => Some(false),
        _ => None,
    }
}

fn err_400(e: impl ToString) -> (&'static str, String) {
    if e.to_string().starts_with("ACCESS_DENIED") {return ("403 Forbidden",e.to_string());}
    ("400 Bad Request", e.to_string())
}

fn err_500(e: impl ToString) -> (&'static str, String) {
    ("500 Internal Server Error", e.to_string())
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
async fn read_bridge_request(socket: &mut tokio::net::TcpStream) -> Result<BridgeRequest, String> {
    let mut buf = Vec::new();
    let mut tmp = [0u8; 4096];
    let mut searched = 0usize;
    let header_end = loop {
        let read = tokio::time::timeout(Duration::from_secs(15), socket.read(&mut tmp))
            .await
            .map_err(|_| "读取超时".to_string())?
            .map_err(|e| e.to_string())?;
        if read == 0 {
            return Err("连接已关闭".into());
        }
        buf.extend_from_slice(&tmp[..read]);
        let from = searched.saturating_sub(3);
        if let Some(pos) = buf[from..].windows(4).position(|w| w == b"\r\n\r\n") {
            break from + pos + 4;
        }
        searched = buf.len();
        if buf.len() > MAX_HEADER {
            return Err("请求头过大".into());
        }
    };

    let header_text =
        std::str::from_utf8(&buf[..header_end]).map_err(|_| "请求头编码无效".to_string())?;
    let mut lines = header_text.split("\r\n");
    let first = lines.next().ok_or("缺少请求行")?;
    let mut parts = first.split_whitespace();
    let method = parts.next().ok_or("缺少请求方法")?.to_string();
    let raw_target = parts.next().ok_or("缺少请求路径")?;
    let (path, query) = parse_target(raw_target);

    let mut content_length = 0usize;
    let mut authorization = String::new();
    let mut origin = String::new();
    for line in lines {
        if line.is_empty() {
            continue;
        }
        if let Some((name, value)) = line.split_once(':') {
            let name = name.trim().to_ascii_lowercase();
            let value = value.trim();
            match name.as_str() {
                "content-length" => {
                    content_length = value
                        .parse::<usize>()
                        .map_err(|_| "Content-Length 无效".to_string())?;
                    if content_length > MAX_BODY {
                        return Err("请求体过大".into());
                    }
                }
                "authorization" => authorization = value.to_string(),
                "origin" => origin = value.to_string(),
                _ => {}
            }
        }
    }

    let mut body = buf[header_end..].to_vec();
    while body.len() < content_length {
        let read = tokio::time::timeout(Duration::from_secs(15), socket.read(&mut tmp))
            .await
            .map_err(|_| "读取请求体超时".to_string())?
            .map_err(|e| e.to_string())?;
        if read == 0 {
            return Err("请求体不完整".into());
        }
        body.extend_from_slice(&tmp[..read]);
        if body.len() > MAX_BODY {
            return Err("请求体过大".into());
        }
    }
    body.truncate(content_length);

    Ok(BridgeRequest {
        method,
        path,
        query,
        authorization,
        origin,
        body,
    })
}

fn parse_target(target: &str) -> (String, HashMap<String, String>) {
    let mut query = HashMap::new();
    let Some((path, raw_query)) = target.split_once('?') else {
        return (target.to_string(), query);
    };
    for pair in raw_query.split('&') {
        if pair.is_empty() {
            continue;
        }
        let (k, v) = pair.split_once('=').unwrap_or((pair, ""));
        query.insert(percent_decode(k), percent_decode(v));
    }
    (path.to_string(), query)
}

fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'+' => {
                out.push(b' ');
                i += 1;
            }
            b'%' if i + 2 < bytes.len() => {
                if let (Some(hi), Some(lo)) = (hex_val(bytes[i + 1]), hex_val(bytes[i + 2])) {
                    out.push((hi << 4) | lo);
                    i += 3;
                    continue;
                }
                out.push(bytes[i]);
                i += 1;
            }
            b => {
                out.push(b);
                i += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn cors_headers(origin: &str) -> String {
    if origin.is_empty() {
        String::new()
    } else {
        format!(
            "Access-Control-Allow-Origin: {origin}\r\n\
             Access-Control-Allow-Methods: GET, POST, PATCH, PUT, DELETE, OPTIONS\r\n\
             Access-Control-Allow-Headers: Authorization, Content-Type\r\n\
             Vary: Origin\r\n"
        )
    }
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn http_options_response(origin: &str) -> String {
    format!(
        "HTTP/1.1 204 No Content\r\n{}Content-Length: 0\r\nConnection: close\r\n\r\n",
        cors_headers(origin)
    )
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn http_json_response(status: &str, origin: &str, value: &Value) -> String {
    let body = serde_json::to_string(value).unwrap_or_else(|_| "{}".into());
    format!(
        "HTTP/1.1 {status}\r\n\
         {}Content-Type: application/json; charset=utf-8\r\n\
         Content-Length: {}\r\n\
         Connection: close\r\n\r\n{}",
        cors_headers(origin),
        body.len(),
        body
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn linked_fixture() -> Value {
        serde_json::from_str(include_str!("../../agent/fixtures/linked-tasks.json")).unwrap()
    }

    fn create_linked(db: &Db) -> Vec<Task> {
        let input: BatchCreateInput = serde_json::from_value(linked_fixture()).unwrap();
        db.create_tasks_batch(&input.tasks.iter().map(normalize_create_input).collect::<Vec<_>>()).unwrap()
    }

    #[tokio::test]
    async fn bridge_serves_facts_and_compact_pages_for_agent_review() {
        let db = Arc::new(Db::open_in_memory().unwrap());
        let agent = Arc::new(AgentControl::new(PathBuf::new()));
        let fixture = linked_fixture();
        let call = |method: &str, target: &str, body: Value| {
            let (path, query) = parse_target(target);
            let req = BridgeRequest {
                method: method.into(), path, query, authorization: String::new(),
                origin: String::new(), body: serde_json::to_vec(&body).unwrap(),
            };
            let (db, agent) = (db.clone(), agent.clone());
            async move { dispatch_bridge(&db, &agent, &req).await }
        };
        let ids = |arr: &Value| json!(arr.as_array().unwrap().iter()
            .map(|t| t["id"].as_i64().unwrap()).collect::<Vec<_>>());
        assert_eq!(call("GET", "/v1/health", Value::Null).await.unwrap()["task_planning"], true);
        assert_eq!(call("GET", "/v1/health", Value::Null).await.unwrap()["restore_proposals"], true);
        for invalid in [json!({"action":"unknown"}), json!({"action":"restore"}), json!({"action":"create","task_id":3})] {
            let err = call("POST", "/v1/popup", json!({"proposals":[invalid]})).await.unwrap_err();
            assert_eq!(err.0, "400 Bad Request");
        }
        let result = call("POST", "/v1/tasks", fixture.clone()).await.unwrap();
        let tasks = &result["created"];
        assert_eq!(tasks[0]["plan"], fixture["first_plan"]);
        assert_eq!(tasks[2]["display_id"], "1.1");
        assert_eq!(tasks[3]["display_id"], "1.2");
        for query in ["ids=1.1", "q=%231.1", "compact=true&q=1.1"] {
            let page = call("GET", &format!("/v1/tasks?{query}"), Value::Null).await.unwrap();
            assert_eq!(ids(&page["tasks"]), json!([3]));
            assert_eq!(page["tasks"][0]["display_id"], "1.1");
        }
        assert_eq!(tasks[1]["plan"]["dependent_ids"], json!([3]));
        assert_eq!(tasks[1]["priority"], 12.0);
        assert_eq!(tasks[1]["due_at"], Value::Null);
        assert!(tasks[1]["plan"].get("effective_priority").is_none());
        let all = call("GET", "/v1/tasks", Value::Null).await.unwrap();
        assert_eq!(ids(&all["tasks"]), fixture["priority_order"]);
        assert!(all.get("next_offset").is_none());
        let selected = call("GET", "/v1/tasks?blocked=true&parent_id=1&limit=1", Value::Null).await.unwrap();
        assert_eq!(ids(&selected["tasks"]), json!([4]));
        let first = call("GET", "/v1/tasks?compact=true&blocked=false&limit=1", Value::Null).await.unwrap();
        assert_eq!(ids(&first["tasks"]), json!([5]));
        assert_eq!(first["next_offset"], 1);
        let second = call("GET", "/v1/tasks?compact=true&blocked=false&limit=1&offset=1", Value::Null).await.unwrap();
        assert_eq!(second["next_offset"], Value::Null);
        assert_eq!(second["tasks"][0], json!({
            "id": 2, "display_id": "2", "title": "构建", "quadrant": 4, "priority": 12.0, "due_at": null,
            "status":"pending","archived":false,"group_id":null,"note_count":0,
            "done": false, "tags": ["流水线"], "plan": tasks[1]["plan"]
        }));
        let detail = call("GET", "/v1/tasks?ids=2,2,404", Value::Null).await.unwrap();
        assert_eq!(detail["tasks"], json!([tasks[1]]));
        for path in ["?offset=1", "?compact=true&offset=-1", "?compact=true&limit=101", "?sort=execution"] {
            assert!(call("GET", &format!("/v1/tasks{path}"), Value::Null).await.is_err());
        }
        for route in ["/v1/triage", "/v1/context?max_per_quadrant=1"] {
            let response = call("GET", route, Value::Null).await.unwrap();
            assert!(response.get("next_actions").is_none());
            assert_eq!(ids(&response["overdue"]), json!([1]));
        }
        let digest = call("GET", "/v1/digest", Value::Null).await.unwrap();
        assert_eq!(ids(&digest["focus_top"]), json!([1, 4]));
        assert_eq!(db.get_triage().unwrap().q1_focus[0].id, 1);
        assert_eq!(db.get_ball_summary().unwrap().top_tasks[0].id, 1);

        let initial = db.get_tasks_delta(None, None).unwrap();
        let projection = call("POST", "/v1/popup/preview", json!({"accepted_proposals":[
            {"id":"p-1","action":"update","task_id":1,"priority":99},
            {"id":"p-2","action":"complete","task_id":2}
        ]})).await.unwrap();
        assert!(projection.get("next_actions").is_none());
        assert_eq!(projection["changes"][0]["after"]["priority"], 99.0);
        assert_eq!(projection["changes"][2]["after"]["state"], "ready");
        let cycle = call("POST", "/v1/popup/preview", json!({"accepted_proposals":[
            {"action":"update","task_id":2,"depends_on_ids":[1]}
        ]})).await.unwrap_err();
        assert!(cycle.1.contains("#1 → #3 → #2 → #1"));
        let mixed = call("POST", "/v1/popup/preview", json!({"accepted_proposals":[
            {"action":"create","ref":"check","title":"复核","parent_id":2,"depends_on_ids":[2]}
        ]})).await.unwrap_err();
        assert!(mixed.1.contains("#2 → @check → #2"));
        let untouched = db.get_tasks_delta(Some(initial.generation), Some(initial.watermark)).unwrap();
        assert!(!untouched.full && untouched.tasks.is_empty());
        assert_eq!(untouched.watermark, initial.watermark);
        call("PATCH", "/v1/tasks/1", json!({"priority":97, "due_at":2000})).await.unwrap();
        let delta = db.get_tasks_delta(Some(initial.generation), Some(initial.watermark)).unwrap();
        assert!(delta.full);
        let build = delta.tasks.iter().find(|t| t.id == 2).unwrap();
        assert_eq!(build.priority, 12.0);
        assert_eq!(build.due_at, None);
        call("PATCH", "/v1/tasks/2", json!({"done":true})).await.unwrap();
        assert!(!crate::planning::blocked(&db.get_task(3).unwrap().unwrap()));
        call("POST", "/v1/tasks/batch", json!({"ops":[
            {"action":"complete","id":3}, {"action":"complete","id":4}
        ]})).await.unwrap();
        assert!(!crate::planning::blocked(&db.get_task(1).unwrap().unwrap()));
        call("PATCH", "/v1/tasks/3", json!({"done":false})).await.unwrap();
        assert_eq!(db.get_task(1).unwrap().unwrap().plan.unwrap().blocked_by_ids, vec![3]);
        for patch in [
            json!({"parent_id":1}), json!({"parent_id":4}), json!({"depends_on_ids":[1]}),
            json!({"related_ids":[1]}), json!({"related_ids":[12345]}), json!({"depends_on_ids":null}),
            json!({"parent_id":"@missing"}), json!({"depends_on_ids":["2"]})
        ] {
            assert!(call("PATCH", "/v1/tasks/1", patch).await.is_err());
        }
        let cycle = json!({"title":"不应生效","depends_on_ids":[1],"done":false});
        assert!(call("PATCH", "/v1/tasks/2", cycle).await.unwrap_err().1.contains("循环"));
        let unchanged = db.get_task(2).unwrap().unwrap();
        assert!(unchanged.done);
        assert_eq!(unchanged.title, "构建");
        call("PATCH", "/v1/tasks/1", json!({"related_ids":[]})).await.unwrap();
        assert!(db.get_task(5).unwrap().unwrap().plan.is_none());
        call("PATCH", "/v1/tasks/3", json!({"parent_id":null,"depends_on_ids":[]})).await.unwrap();
        assert!(db.get_task(2).unwrap().unwrap().plan.is_none());
        // Reopening a prerequisite must not automatically reopen finished work.
        assert!(db.get_task(4).unwrap().unwrap().done);
        db.set_done(4, false).unwrap();
        db.delete_task(3).unwrap();
        assert!(db.get_task(4).unwrap().unwrap().plan.unwrap().blocked_by_ids.is_empty());
        let trash = call("GET", "/v1/tasks?deleted_only=true&blocked=false", Value::Null).await.unwrap();
        assert_eq!(trash["count"], 0);
        let visible = call("GET", "/v1/tasks?include_deleted=true&blocked=false&ids=3,4", Value::Null).await.unwrap();
        assert_eq!(ids(&visible["tasks"]), json!([4]));
        for op in [
            json!({"action":"restore","id":3,"related_ids":[4]}),
            json!({"action":"delete","id":4,"parent_id":null}),
            json!({"action":"update","id":4,"ref":"invalid"})
        ] {
            assert!(call("POST", "/v1/tasks/preview", json!({"ops":[op]})).await.is_err());
        }
        let accepted = json!([{"id":"card","action":"restore","task_id":3,"title":"仅作提示"}]);
        let preview = call("POST", "/v1/popup/preview", json!({"accepted_proposals":accepted})).await.unwrap();
        assert_eq!(preview["provisional_ids"], json!([]));
        assert_eq!(preview["changes"][0]["id"], 3);
        assert_eq!(preview["changes"][0]["title"], tasks[2]["title"]);
        assert_eq!(db.get_deleted_tasks().unwrap().len(), 1);
        let submission = call("POST", "/v1/popup/submit", json!({
            "accepted_proposals":accepted,"preconditions":preview["preconditions"]
        })).await.unwrap();
        assert_eq!(submission["applied_task_ids"], json!([3]));
        assert_eq!(db.get_tasks().unwrap().len(), tasks.as_array().unwrap().len());
        assert_eq!(db.get_task(4).unwrap().unwrap().plan.unwrap().blocked_by_ids, vec![3]);
    }

    #[test]
    fn large_preview_requires_every_page_and_an_unchanged_board() {
        let db = Db::open_in_memory().unwrap();
        let ops: Vec<AgentBatchOp> = serde_json::from_value(json!([{"action":"complete","id":1}])).unwrap();
        let initial: Vec<AgentBatchOp> = serde_json::from_value(json!([{"action":"create","title":"验收"}])).unwrap();
        db.execute_batch_ops(&initial).unwrap();
        let mut count = 1;
        for total in [39,40,41,121] {
            let downstream = (count..total).map(|_| serde_json::from_value::<AgentBatchOp>(
                json!({"action":"create","title":"部署","depends_on_ids":[1]})).unwrap()).collect::<Vec<_>>();
            db.execute_batch_ops(&downstream).unwrap();
            count = total;
            let mut ids = vec![];
            let mut page = db.preview_batch_ops(&ops).unwrap();
            loop {
                let result = serde_json::to_value(&page).unwrap();
                assert_eq!(result["direct_count"],1);
                assert_eq!(result["unlocked_count"],total-1);
                assert_eq!(result["offset"],ids.len());
                ids.extend(result["changes"].as_array().unwrap().iter().map(|v| v["id"].as_i64().unwrap()));
                let Some(cursor) = result["next_cursor"].as_str() else { break };
                let err = db.commit_batch(&ops,Some(&page.preconditions),Some("preview")).unwrap_err();
                assert!(err.contains("INCOMPLETE_PREVIEW"));
                assert!(db.preview_page(&initial,Some(cursor)).is_err());
                page = db.preview_page(&ops,Some(cursor)).unwrap();
            }
            assert_eq!(ids, (1..=total).collect::<Vec<i64>>());
            assert!(!db.get_task(1).unwrap().unwrap().done);
            if total == 41 {
                db.execute_batch_ops(&initial).unwrap();
                count += 1;
                let err = db.commit_batch(&ops,Some(&page.preconditions),Some("preview")).unwrap_err();
                assert!(err.contains("STALE_PREVIEW"));
                // One extra task without a dependency, link it for the next iteration.
                let link: Vec<AgentBatchOp> = serde_json::from_value(json!([
                    {"action":"update","id":count,"depends_on_ids":[1]}])).unwrap();
                db.execute_batch_ops(&link).unwrap();
            }
            if total == 121 {
                for _ in 0..2 {
                    let done = db.commit_batch(&ops,Some(&page.preconditions),Some("preview")).unwrap();
                    assert_eq!(done.updated_ids, [1]);
                }
            }
        }
    }

    #[test]
    fn preview_shows_indirect_changes_and_rolls_back_every_write() {
        let db = Db::open_in_memory().unwrap();
        create_linked(&db);
        let ops: Vec<AgentBatchOp> = serde_json::from_value(json!([
            {"action":"update","id":1,"priority":99,"due_at":2000,"quadrant":2},
            {"action":"complete","id":2,"recurrence":"daily"},
            {"action":"create","ref":"audit","title":"复核"},
            {"action":"update","id":4,"depends_on_ids":[3,"@audit"]}
        ])).unwrap();
        let snapshot = db.sync_snapshot().unwrap();
        let preview = serde_json::to_value(db.preview_batch_ops(&ops).unwrap()).unwrap();
        assert_eq!(preview["preview"], true);
        assert_eq!(preview["provisional_ids"].as_array().unwrap().len(), 2);
        let changes = preview["changes"].as_array().unwrap();
        let qa = changes.iter().find(|t| t["id"] == 3).unwrap();
        assert_eq!(qa["before"]["state"], "blocked");
        assert_eq!(qa["after"]["state"], "ready");
        assert_eq!(qa["after"]["priority"], 45.0);
        assert_eq!(db.get_task_events(1, 10).unwrap().len(), 0);
        assert_eq!(serde_json::to_value(db.sync_snapshot().unwrap()).unwrap(), serde_json::to_value(snapshot).unwrap());
        let cycle = serde_json::from_value::<Vec<AgentBatchOp>>(json!([
            {"action":"update","id":2,"depends_on_ids":[1]}
        ])).unwrap();
        assert!(db.preview_batch_ops(&cycle).is_err());
        assert_eq!(db.get_tasks().unwrap().len(), 5);
    }

    #[test]
    fn sibling_order_uses_only_their_own_priorities() {
        let db = Db::open_in_memory().unwrap();
        let ops = serde_json::from_value::<Vec<AgentBatchOp>>(json!([
            {"action":"create","title":"项目","ref":"p","priority":98,"due_at":1000},
            {"action":"create","title":"稍后","parent_id":"@p","priority":40},
            {"action":"create","title":"优先","parent_id":"@p","priority":50,"quadrant":4}
        ])).unwrap();
        db.execute_batch_ops(&ops).unwrap();
        let ready = || db.get_pending_tasks().unwrap().into_iter()
            .filter(|task| !crate::planning::blocked(task)).map(|t| t.id).collect::<Vec<_>>();
        assert_eq!(ready(), [3, 2]);
        db.execute_batch_ops(&[AgentBatchOp {
            action: "update".into(), id: Some(2), priority: Some(60.0), ..Default::default()
        }]).unwrap();
        assert_eq!(ready(), [2, 3]);
    }

    #[test]
    fn popup_keeps_agent_order_and_notes_out_of_task_storage() {
        let agent = AgentControl::new(PathBuf::new());
        let db = Db::open_in_memory().unwrap();
        let tasks = create_linked(&db);
        let payload = agent.set_popup_payload(serde_json::from_value(json!({
            "mode": "focus", "task_ids": [2, 1], "task_notes": {"2": "先核实流水线"}
        })).unwrap());
        assert_eq!(agent.current_popup().task_ids, [2, 1]);
        assert_eq!(agent.current_popup().task_notes["2"], "先核实流水线");
        let submitted = agent.submit_popup(&db, serde_json::from_value(json!({
            "session_id": payload.session_id, "selected_task_ids": [2, 1], "note": "先看构建"
        })).unwrap()).unwrap();
        assert_eq!(submitted.selected_tasks[0].id, 2);
        assert!(submitted.applied_tasks.is_empty());
        assert_eq!(db.get_task(2).unwrap().unwrap().description, tasks[1].description);
        assert!(agent.set_popup_payload(Default::default()).task_notes.is_empty());
    }

    #[test]
    fn linked_popup_is_atomic_and_preserves_omitted_fields() {
        let agent = AgentControl::new(PathBuf::new());
        let db = Db::open_in_memory().unwrap();
        let existing: AgentTaskCreate = serde_json::from_value(json!({
            "title":"上线", "quadrant":1, "priority":92.5, "due_at":1000,
            "description":"保留", "recurrence":"weekly"
        })).unwrap();
        let before = db.create_task(&normalize_create_input(&existing)).unwrap();
        let proposals: Vec<AgentProposal> = serde_json::from_value(json!([
            {"action":"create","title":"交付报告","ref":"report"},
            {"action":"create","title":"验收","ref":"qa","parent_id":"@report"},
            {"action":"update","task_id":before.id,"depends_on_ids":["@qa"]}
        ])).unwrap();
        let roundtrip = serde_json::to_value(&proposals).unwrap();
        assert!(roundtrip[2].get("parent_id").is_none());
        assert!(roundtrip[2].get("due_at").is_none());
        let submit = |accepted: &[AgentProposal]| agent.submit_popup(&db,
            serde_json::from_value(json!({"accepted_proposals":accepted})).unwrap()).unwrap();
        let rejected = submit(&proposals[1..]);
        assert_eq!(rejected.errors.len(), 1);
        assert_eq!(db.get_tasks().unwrap().len(), 1);
        let ok = submit(&proposals);
        assert!(ok.errors.is_empty());
        let tasks = ok.applied_tasks;
        assert_eq!(tasks[0].plan.as_ref().unwrap().child_ids, vec![tasks[1].id]);
        assert_eq!(tasks[1].plan.as_ref().unwrap().parent_id, Some(tasks[0].id));
        let mut after = tasks[2].clone();
        assert_eq!(after.plan.take().unwrap().depends_on_ids, vec![tasks[1].id]);
        assert!(after.updated_at > before.updated_at);
        after.updated_at = before.updated_at;
        assert_eq!(serde_json::to_value(before).unwrap(), serde_json::to_value(after).unwrap());
    }

    #[test]
    fn links_survive_backup_and_peer_id_changes_and_old_peers_cannot_erase_them() {
        let db = Db::open_in_memory().unwrap();
        create_linked(&db);
        let backup = db.export_all().unwrap();
        let restored = Db::open_in_memory().unwrap();
        restored.import_all(&backup).unwrap();
        let expected = linked_fixture()["first_plan"].clone();
        assert_eq!(serde_json::to_value(restored.get_task(1).unwrap().unwrap().plan).unwrap(), expected);
        assert_eq!(restored.get_task(3).unwrap().unwrap().display_id, "1.1");
        assert_eq!(restored.get_task(4).unwrap().unwrap().display_id, "1.2");

        let peer = Db::open_in_memory().unwrap();
        let unrelated: AgentTaskCreate = serde_json::from_value(json!({"title":"原有任务"})).unwrap();
        peer.create_task(&normalize_create_input(&unrelated)).unwrap();
        let snapshot = db.sync_snapshot().unwrap();
        peer.merge_remote(&snapshot, SYNC_SCHEMA).unwrap();
        let id = |title: &str| peer.get_tasks().unwrap().into_iter().find(|t| t.title == title).unwrap().id;
        let (launch, build, qa) = (id("版本交付"), id("构建"), id("验证"));
        assert_ne!(launch, 1);
        let peer_qa = peer.get_task(qa).unwrap().unwrap();
        assert_eq!(peer_qa.display_id, format!("{launch}.1"));
        assert_eq!(peer.get_task(id("发布")).unwrap().unwrap().display_id, format!("{launch}.2"));
        let plan = peer_qa.plan.unwrap();
        assert_eq!(plan.parent_id, Some(launch));
        assert_eq!(plan.depends_on_ids, [build]);
        let mut legacy = snapshot.iter().find(|t| t.title == "验证").unwrap().clone();
        legacy.links = None;
        legacy.updated_at += 500;
        legacy.title = "旧版编辑".into();
        peer.merge_remote(&[legacy.clone()], 2).unwrap();
        assert_eq!(peer.get_task(qa).unwrap().unwrap().plan.unwrap().parent_id, Some(launch));
        legacy.updated_at += 500;
        peer.merge_remote(&[legacy], SYNC_SCHEMA).unwrap();
        assert!(peer.get_task(build).unwrap().unwrap().plan.is_none());

        let mut invalid = snapshot.iter().find(|t| t.title == "构建").unwrap().clone();
        invalid.updated_at += 2000;
        invalid.links = Some(StoredLinks {
            depends_on_uids: vec![snapshot.iter().find(|t| t.title == "版本交付").unwrap().uid.clone()],
            ..Default::default()
        });
        assert!(db.merge_remote(&[invalid], SYNC_SCHEMA).unwrap_err().contains("循环"));
        assert_eq!(serde_json::to_value(db.sync_snapshot().unwrap()).unwrap(), serde_json::to_value(snapshot).unwrap());
    }

    #[test]
    fn normalize_create_computes_quadrant_from_scores() {
        let input = normalize_create_input(&AgentTaskCreate {
            workspace: Default::default(),
            links: Default::default(),
            title: "上线热修".into(),
            description: String::new(),
            quadrant: None,
            priority: None,
            importance_score: Some(3.8),
            urgency_score: Some(3.6),
            due_at: None,
            recurrence: None,
            tags: None,
        });
        assert_eq!(input.quadrant, 1);
        assert!(input.priority > 80.0);
    }

    #[test]
    fn parse_target_decodes_query_params() {
        let (path, q) = parse_target("/v1/tasks?quadrant=1&q=%E6%B5%8B%E8%AF%95+hello");
        assert_eq!(path, "/v1/tasks");
        assert_eq!(q.get("quadrant").map(String::as_str), Some("1"));
        assert_eq!(q.get("q").map(String::as_str), Some("测试 hello"));
    }

    #[test]
    fn submit_popup_applies_proposals_and_records_event() {
        let db = Db::open_in_memory().unwrap();
        let agent = AgentControl::new(PathBuf::from("."));
        let payload = agent.set_popup_payload(AgentPopupPayload {
            mode: "review".into(),
            title: "确认提案".into(),
            waiting: true,
            ..Default::default()
        });
        let submission = agent
            .submit_popup(
                &db,
                AgentPopupSubmitInput {
                    preconditions: None,
                    idempotency_key: None,
                    session_id: payload.session_id.clone(),
                    action: "submitted".into(),
                    note: "已确认".into(),
                    selected_task_ids: Vec::new(),
                    accepted_proposals: vec![AgentProposal {
                        workspace: Default::default(),
                        links: Default::default(),
                        id: "p-1".into(),
                        action: "create".into(),
                        task_id: None,
                        title: "准备演示材料".into(),
                        description: Some("Agent 从对话提取".into()),
                        quadrant: Some(1),
                        priority: Some(85.0),
                        importance_score: None,
                        urgency_score: None,
                        due_at: None,
                        recurrence: None,
                        done: None,
                        reason: "明天评审".into(),
                    }],
                    rejected_count: 0,
                    close_after: false,
                },
            )
            .unwrap();
        assert_eq!(submission.applied_tasks.len(), 1);
        assert_eq!(submission.applied_tasks[0].title, "准备演示材料");
        assert_eq!(db.get_tasks().unwrap().len(), 1);
        let events = agent.events_since(0);
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].kind, "popup_submitted");
    }

    #[test]
    fn build_context_groups_quadrants_and_overdue() {
        let db = Db::open_in_memory().unwrap();
        let past = Utc::now().timestamp_millis() - 60_000;
        db.create_task(&TaskInput {
            workspace: Default::default(),
            links: Default::default(),
            title: "逾期任务".into(),
            description: String::new(),
            quadrant: 1,
            priority: 90.0,
            importance_score: 3.5,
            urgency_score: 3.5,
            due_at: Some(past),
            recurrence: None,
        })
        .unwrap();
        let agent = AgentControl::new(PathBuf::from("."));
        let ctx = agent.build_context(&db, false, 10).unwrap();
        assert_eq!(ctx.overdue.len(), 1);
        assert_eq!(ctx.quadrants[0].pending_count, 1);
        assert_eq!(ctx.quadrants[0].tasks.len(), 1);
    }

    #[test]
    fn filter_tasks_defaults_to_pending_unless_done_or_include_done_hinted() {
        let tasks = vec![
            Task {
                status: "pending".into(), group_id: None, note_count: 0, archived_at: None, group_archived_at: None,
                updated_at: 1, origin_id: None, has_origin: false,
                plan: None,
                id: 1,
                display_id: "1".into(),
                title: "未完成项目".into(),
                description: String::new(),
                quadrant: 1,
                priority: 90.0,
                importance_score: 3.5,
                urgency_score: 3.5,
                done: false,
                created_at: 1,
                completed_at: None,
                due_at: None,
                recurrence: None,
            },
            Task {
                status: "pending".into(), group_id: None, note_count: 0, archived_at: None, group_archived_at: None,
                updated_at: 1, origin_id: None, has_origin: false,
                plan: None,
                id: 2,
                display_id: "2".into(),
                title: "已完成项目".into(),
                description: String::new(),
                quadrant: 1,
                priority: 80.0,
                importance_score: 3.5,
                urgency_score: 3.5,
                done: true,
                created_at: 2,
                completed_at: Some(3),
                due_at: None,
                recurrence: None,
            },
        ];

        // 默认不传 done / include_done：只返回未完成项目
        let default_res = filter_tasks(tasks.clone(), &HashMap::new());
        assert_eq!(default_res.len(), 1);
        assert_eq!(default_res[0].id, 1);
        assert!(!default_res[0].done);

        // 明确传 done=true：只返回已完成项目
        let mut q_done = HashMap::new();
        q_done.insert("done".into(), "true".into());
        let done_res = filter_tasks(tasks.clone(), &q_done);
        assert_eq!(done_res.len(), 1);
        assert_eq!(done_res[0].id, 2);

        // 明确传 include_done=true：包含未完成与已完成
        let mut q_inc = HashMap::new();
        q_inc.insert("include_done".into(), "true".into());
        let inc_res = filter_tasks(tasks.clone(), &q_inc);
        assert_eq!(inc_res.len(), 2);

        // 明确传 done=all：包含全部
        let mut q_all = HashMap::new();
        q_all.insert("done".into(), "all".into());
        let all_res = filter_tasks(tasks.clone(), &q_all);
        assert_eq!(all_res.len(), 2);

        // ids 过滤使用 HashSet
        let mut q_ids = HashMap::new();
        q_ids.insert("done".into(), "all".into());
        q_ids.insert("ids".into(), "2".into());
        let id_res = filter_tasks(tasks, &q_ids);
        assert_eq!(id_res.len(), 1);
        assert_eq!(id_res[0].id, 2);
    }

    #[test]
    fn prune_closed_waiters_removes_dropped_receivers_and_empty_entries() {
        let agent = AgentControl::new(PathBuf::from("."));
        let rx1 = agent.subscribe_session("sess-1").unwrap_err();
        let _rx2 = agent.subscribe_session("sess-1").unwrap_err();
        drop(rx1);

        agent.prune_closed_waiters("sess-1");
        {
            let guard = agent.popup.lock().unwrap();
            assert_eq!(guard.waiters.get("sess-1").map(Vec::len), Some(1));
        }

        drop(_rx2);
        agent.prune_closed_waiters("sess-1");
        {
            let guard = agent.popup.lock().unwrap();
            assert!(!guard.waiters.contains_key("sess-1"));
        }
    }
}
