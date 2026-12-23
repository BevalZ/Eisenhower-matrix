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

fn default_priority_for(quadrant: i64) -> f64 {
    match quadrant {
        1 => 70.0,
        2 => 60.0,
        3 => 40.0,
        _ => 20.0,
    }
}

pub fn normalize_create_input(raw: &AgentTaskCreate) -> TaskInput {
    let (quadrant, importance, urgency, priority) = match (raw.importance_score, raw.urgency_score)
    {
        (Some(imp), Some(urg)) => {
            let imp = imp.clamp(0.0, 4.0);
            let urg = urg.clamp(0.0, 4.0);
            let q = raw
                .quadrant
                .filter(|&v| (1..=4).contains(&v))
                .unwrap_or_else(|| scores_to_quadrant(imp, urg));
            let p = raw
                .priority
                .unwrap_or_else(|| compute_priority(imp, urg))
                .clamp(0.0, 100.0);
            (q, imp, urg, p)
        }
        _ => {
            let q = raw.quadrant.filter(|&v| (1..=4).contains(&v)).unwrap_or(2);
            let p = raw
                .priority
                .unwrap_or_else(|| default_priority_for(q))
                .clamp(0.0, 100.0);
            let imp = raw.importance_score.unwrap_or(2.5).clamp(0.0, 4.0);
            let urg = raw.urgency_score.unwrap_or(2.5).clamp(0.0, 4.0);
            (q, imp, urg, p)
        }
    };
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
            if !(1..=4).contains(&p.quadrant) {
                p.quadrant = 2;
            }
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

    /// Cancels the active waiting popup session if the user closes the window directly.
    pub fn cancel_active_if_waiting(&self) {
        let active = {
            let guard = match self.popup.lock() {
                Ok(g) => g,
                Err(_) => return,
            };
            if guard.current.waiting && !guard.current.session_id.is_empty() {
                Some(guard.current.session_id.clone())
            } else {
                None
            }
        };
        if let Some(session_id) = active {
            if self.get_submission(&session_id).is_some() {
                return;
            }
            let submission = AgentPopupSubmission {
                session_id: session_id.clone(),
                action: "cancelled".into(),
                note: String::new(),
                selected_task_ids: Vec::new(),
                selected_tasks: Vec::new(),
                applied_tasks: Vec::new(),
                rejected_count: 0,
                errors: Vec::new(),
                submitted_at: Utc::now().timestamp_millis(),
            };
            if let Ok(mut guard) = self.popup.lock() {
                guard.current.waiting = false;
                guard.record_submission(submission.clone());
            }
            self.push_event(
                "popup_cancelled",
                serde_json::to_value(&submission).unwrap_or(Value::Null),
            );
        }
    }

    /// Apply accepted proposals (if any), collect selected tasks, record an Agent event,
    /// and wake any Agent caller waiting on this popup session.
    pub fn submit_popup(&self, db: &Db, input: AgentPopupSubmitInput) -> Result<AgentPopupSubmission, String> {
        let mut applied_tasks = Vec::new();
        let mut errors = Vec::new();
        let mut mutated = false;

        if input.action != "cancelled" {
            for proposal in &input.accepted_proposals {
                match apply_proposal(db, proposal) {
                    Ok(Some(task)) => {
                        mutated = true;
                        applied_tasks.push(task);
                    }
                    Ok(None) => {
                        mutated = true;
                    }
                    Err(err) => {
                        errors.push(format!("{}: {err}", proposal.title));
                    }
                }
            }
        }

        if mutated {
            notify_tasks_changed();
        }

        let selected_tasks = db.get_tasks_by_ids(&input.selected_task_ids)?;

        let session_id = if input.session_id.trim().is_empty() {
            self.current_popup().session_id
        } else {
            input.session_id.clone()
        };

        let submission = AgentPopupSubmission {
            session_id: session_id.clone(),
            action: if input.action.trim().is_empty() {
                "submitted".into()
            } else {
                input.action.clone()
            },
            note: input.note.clone(),
            selected_task_ids: input.selected_task_ids.clone(),
            selected_tasks,
            applied_tasks,
            rejected_count: input.rejected_count,
            errors,
            submitted_at: Utc::now().timestamp_millis(),
        };

        if let Ok(mut guard) = self.popup.lock() {
            if guard.current.session_id == session_id {
                guard.current.waiting = false;
            }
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
        let all_tasks = db.get_tasks()?;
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

fn apply_proposal(db: &Db, proposal: &AgentProposal) -> Result<Option<Task>, String> {
    match proposal.action.as_str() {
        "create" => {
            let input = normalize_create_input(&AgentTaskCreate {
                title: proposal.title.clone(),
                description: proposal.description.clone(),
                quadrant: Some(proposal.quadrant),
                priority: proposal.priority,
                importance_score: proposal.importance_score,
                urgency_score: proposal.urgency_score,
                due_at: proposal.due_at,
                recurrence: proposal.recurrence.clone(),
                tags: None,
            });
            let created = db.create_task(&input)?;
            Ok(Some(created))
        }
        "update" | "move" => {
            let id = proposal.task_id.ok_or("缺少 task_id")?;
            let existing = db.get_task(id)?.ok_or("任务不存在或已被删除")?;
            let title = if proposal.title.trim().is_empty() {
                existing.title.clone()
            } else {
                proposal.title.clone()
            };
            let description = if proposal.description.is_empty() && proposal.action == "move" {
                existing.description.clone()
            } else {
                proposal.description.clone()
            };
            let quadrant = if (1..=4).contains(&proposal.quadrant) {
                proposal.quadrant
            } else {
                existing.quadrant
            };
            let priority = proposal.priority.unwrap_or(existing.priority);
            let due_at = proposal.due_at.or(existing.due_at);
            let recurrence = proposal.recurrence.clone().or(existing.recurrence);
            db.update_task(&TaskUpdate {
                id,
                title,
                description,
                quadrant,
                priority,
                due_at,
                recurrence,
            })?;
            if let Some(done) = proposal.done {
                let _ = db.set_done(id, done)?;
            }
            db.get_task(id)
        }
        "complete" => {
            let id = proposal.task_id.ok_or("缺少 task_id")?;
            let target_done = proposal.done.unwrap_or(true);
            let _ = db.set_done(id, target_done)?;
            db.get_task(id)
        }
        "delete" => {
            let id = proposal.task_id.ok_or("缺少 task_id")?;
            db.delete_task(id)?;
            Ok(None)
        }
        other => Err(format!("未知提案动作: {other}")),
    }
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
struct BatchOpsApiInput {
    ops: Vec<AgentBatchOp>,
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

    match (method, path) {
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
                "popup_visible": popup_visible,
            }))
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

        ("GET", "/v1/tasks") => {
            let deleted_only = parse_bool_query(&req.query, "deleted_only").unwrap_or(false);
            let include_deleted = parse_bool_query(&req.query, "include_deleted").unwrap_or(false);
            let raw_tasks = if deleted_only {
                db.get_deleted_tasks().map_err(err_500)?
            } else if include_deleted {
                db.get_tasks_including_deleted().map_err(err_500)?
            } else if effective_done_filter(&req.query) == Some(false) {
                db.get_pending_tasks().map_err(err_500)?
            } else {
                db.get_tasks().map_err(err_500)?
            };
            let tasks = filter_tasks(raw_tasks, &req.query);
            Ok(json!({
                "count": tasks.len(),
                "tasks": tasks,
            }))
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

        ("POST", "/v1/tasks/batch") => {
            let body: BatchOpsApiInput =
                serde_json::from_slice(&req.body).map_err(|e| err_400(format!("JSON 解析失败: {e}")))?;
            let res = db.execute_batch_ops(&body.ops).map_err(err_400)?;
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
            let payload = agent.current_popup();
            serde_json::to_value(payload).map_err(err_500)
        }

        ("POST", "/v1/popup") => {
            let input: PopupOpenApiInput = if req.body.is_empty() {
                serde_json::from_value(json!({})).map_err(err_400)?
            } else {
                serde_json::from_slice(&req.body)
                    .map_err(|e| err_400(format!("JSON 解析失败: {e}")))?
            };

            let payload = agent.set_popup_payload(AgentPopupPayload {
                session_id: input.session_id,
                mode: input.mode,
                title: input.title,
                message: input.message,
                quadrant: input.quadrant,
                task_ids: input.task_ids,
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
            match agent.subscribe_session(&payload.session_id) {
                Ok(submission) => Ok(json!({
                    "session_id": payload.session_id,
                    "status": submission.action,
                    "result": submission,
                })),
                Err(rx) => match tokio::time::timeout(Duration::from_millis(timeout_ms), rx).await {
                    Ok(Ok(submission)) => Ok(json!({
                        "session_id": payload.session_id,
                        "status": submission.action,
                        "result": submission,
                    })),
                    _ => {
                        agent.prune_closed_waiters(&payload.session_id);
                        Ok(json!({
                            "session_id": payload.session_id,
                            "status": "timeout",
                            "message": "等待用户交互超时，小窗口仍保持打开；可稍后调用 GET /v1/popup/session/{id} 查询结果",
                        }))
                    }
                },
            }
        }

        ("POST", "/v1/popup/submit") => {
            let input: AgentPopupSubmitInput =
                serde_json::from_slice(&req.body).map_err(|e| err_400(format!("JSON 解析失败: {e}")))?;
            let submission = agent.submit_popup(db, input).map_err(err_400)?;
            serde_json::to_value(submission).map_err(err_500)
        }

        ("POST", "/v1/popup/close") => {
            agent.cancel_active_if_waiting();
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

        _ => dispatch_dynamic_route(db, agent, method, path, req).await,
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
            if !wait {
                return match agent.get_submission(session_id) {
                    Some(sub) => Ok(json!({
                        "session_id": session_id,
                        "status": sub.action,
                        "result": sub,
                    })),
                    None => Ok(json!({
                        "session_id": session_id,
                        "status": "pending",
                    })),
                };
            }
            let timeout_ms = req
                .query
                .get("timeout_ms")
                .and_then(|v| v.parse::<u64>().ok())
                .unwrap_or(30_000)
                .clamp(1_000, MAX_WAIT_MS);
            return match agent.subscribe_session(session_id) {
                Ok(sub) => Ok(json!({
                    "session_id": session_id,
                    "status": sub.action,
                    "result": sub,
                })),
                Err(rx) => match tokio::time::timeout(Duration::from_millis(timeout_ms), rx).await {
                    Ok(Ok(sub)) => Ok(json!({
                        "session_id": session_id,
                        "status": sub.action,
                        "result": sub,
                    })),
                    _ => {
                        agent.prune_closed_waiters(session_id);
                        Ok(json!({
                            "session_id": session_id,
                            "status": "pending",
                        }))
                    }
                },
            };
        }
    }

    if let Some(rest) = path.strip_prefix("/v1/tasks/") {
        if let Some(id_str) = rest.strip_suffix("/events") {
            if method == "GET" {
                let id = id_str.parse::<i64>().map_err(|_| err_400("无效的任务 id"))?;
                let limit = req
                    .query
                    .get("limit")
                    .and_then(|v| v.parse::<usize>().ok())
                    .unwrap_or(50);
                let events = db.get_task_events(id, limit).map_err(err_500)?;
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
                    let task = db
                        .get_task(id)
                        .map_err(err_500)?
                        .ok_or_else(|| ("404 Not Found", "任务不存在".into()))?;
                    return Ok(json!({ "task": task }));
                }
                "PATCH" | "PUT" => {
                    let patch: AgentTaskPatch = serde_json::from_slice(&req.body)
                        .map_err(|e| err_400(format!("JSON 解析失败: {e}")))?;
                    let existing = db
                        .get_task(id)
                        .map_err(err_500)?
                        .ok_or_else(|| ("404 Not Found", "任务不存在".into()))?;
                    let needs_update = patch.title.is_some()
                        || patch.description.is_some()
                        || patch.quadrant.is_some()
                        || patch.priority.is_some()
                        || patch.due_at.is_some()
                        || patch.recurrence.is_some()
                        || patch.tags.as_ref().is_some_and(|t| !t.is_empty());
                    if needs_update {
                        let base_title = patch.title.unwrap_or(existing.title);
                        let desc = patch.description.unwrap_or(existing.description);
                        let title = match patch.tags.as_deref() {
                            Some(tags) if !tags.is_empty() => {
                                crate::db::append_tags_to_title(&base_title, &desc, tags)
                            }
                            _ => base_title,
                        };
                        db.update_task(&TaskUpdate {
                            id,
                            title,
                            description: desc,
                            quadrant: patch.quadrant.unwrap_or(existing.quadrant),
                            priority: patch.priority.unwrap_or(existing.priority),
                            due_at: patch.due_at.unwrap_or(existing.due_at),
                            recurrence: patch.recurrence.unwrap_or(existing.recurrence),
                        })
                        .map_err(err_400)?;
                    }
                    let next_task = if let Some(done) = patch.done {
                        db.set_done(id, done).map_err(err_400)?
                    } else {
                        None
                    };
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
        None if has_completed_range => Some(true),
        None if include_done => None,
        None => Some(false),
    }
}

fn filter_tasks(tasks: Vec<Task>, query: &HashMap<String, String>) -> Vec<Task> {
    let quadrant = query.get("quadrant").and_then(|v| v.parse::<i64>().ok());
    let effective_done = effective_done_filter(query);
    let overdue_only = parse_bool_query(query, "overdue").unwrap_or(false);
    let has_due = parse_bool_query(query, "has_due");
    let recurring = parse_bool_query(query, "recurring");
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
    let ids: Option<HashSet<i64>> = query.get("ids").map(|raw| {
        raw.split(',')
            .filter_map(|p| p.trim().parse::<i64>().ok())
            .collect()
    });
    let limit = query
        .get("limit")
        .and_then(|v| v.parse::<usize>().ok())
        .filter(|&n| n > 0);
    let now = Utc::now().timestamp_millis();
    let due_within_cutoff = due_within_hours.map(|h| now + (h * 3_600_000.0) as i64);

    let mut out: Vec<Task> = tasks
        .into_iter()
        .filter(|t| {
            if let Some(q) = quadrant {
                if t.quadrant != q {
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
                if !list.contains(&t.id) {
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
            a_key.cmp(&b_key).then_with(|| b.priority.total_cmp(&a.priority))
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

    #[test]
    fn normalize_create_computes_quadrant_from_scores() {
        let input = normalize_create_input(&AgentTaskCreate {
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
                    session_id: payload.session_id.clone(),
                    action: "submitted".into(),
                    note: "已确认".into(),
                    selected_task_ids: Vec::new(),
                    accepted_proposals: vec![AgentProposal {
                        id: "p-1".into(),
                        action: "create".into(),
                        task_id: None,
                        title: "准备演示材料".into(),
                        description: "Agent 从对话提取".into(),
                        quadrant: 1,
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
                id: 1,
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
                id: 2,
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
