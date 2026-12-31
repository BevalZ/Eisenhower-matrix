use serde::{Deserialize, Serialize};

/// Stored on the task that declares a link. Local numeric IDs never cross devices.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct StoredLinks {
    pub parent_uid: Option<String>,
    pub depends_on_uids: Vec<String>,
    pub related_uids: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(untagged)]
pub enum TaskRef {
    Id(i64),
    Alias(String),
}

/// Missing fields mean "keep". null clears the parent, [] clears a list.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct TaskLinkPatch {
    #[serde(default, rename = "ref", skip_serializing_if = "Option::is_none")]
    pub alias: Option<String>,
    #[serde(default, deserialize_with = "deserialize_double_option", skip_serializing_if = "Option::is_none")]
    pub parent_id: Option<Option<TaskRef>>,
    #[serde(default, deserialize_with = "task_refs", skip_serializing_if = "Option::is_none")]
    pub depends_on_ids: Option<Vec<TaskRef>>,
    #[serde(default, deserialize_with = "task_refs", skip_serializing_if = "Option::is_none")]
    pub related_ids: Option<Vec<TaskRef>>,
}

fn task_refs<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<Vec<TaskRef>>, D::Error> {
    Vec::deserialize(d).map(Some)
}

/// Direct links resolved to local IDs, independent of filtering and pagination.
#[derive(Debug, Default, Clone, Serialize, Deserialize, PartialEq)]
pub struct TaskPlan {
    pub parent_id: Option<i64>,
    pub depends_on_ids: Vec<i64>,
    pub related_ids: Vec<i64>,
    pub child_ids: Vec<i64>,
    pub dependent_ids: Vec<i64>,
    pub blocked_by_ids: Vec<i64>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub blocked_outside_scope: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub canceled_dependency_ids: Vec<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Task {
    pub id: i64,
    /// Dotted local number for humans. Writes still use the integer row ID.
    #[serde(default)]
    pub display_id: String,
    pub title: String,
    pub description: String,
    pub quadrant: i64,
    pub priority: f64,
    pub importance_score: f64,
    pub urgency_score: f64,
    pub done: bool,
    pub created_at: i64,
    pub completed_at: Option<i64>,
    /// Deadline (unix ms), if any.
    #[serde(default)]
    pub due_at: Option<i64>,
    /// Optional recurrence rule: "daily" | "weekly" | "monthly" | "every:N" (1..=365).
    #[serde(default)]
    pub recurrence: Option<String>,
    #[serde(default)]
    pub plan: Option<TaskPlan>,
    pub status: String,
    pub note_count: i64,
    pub group_id: Option<String>,
    pub archived_at: Option<i64>,
    pub group_archived_at: Option<i64>,
    pub updated_at: i64,
    pub origin_id: Option<i64>,
    pub has_origin: bool,
}

#[derive(Debug, Deserialize)]
pub struct TaskInput {
    pub title: String,
    pub description: String,
    pub quadrant: i64,
    pub priority: f64,
    pub importance_score: f64,
    pub urgency_score: f64,
    #[serde(default)]
    pub due_at: Option<i64>,
    #[serde(default)]
    pub recurrence: Option<String>,
    #[serde(flatten)]
    pub links: TaskLinkPatch,
    #[serde(flatten)]
    pub workspace: WorkspacePatch,
}

/// Fields editable after creation.
#[derive(Debug, Deserialize)]
pub struct TaskUpdate {
    pub id: i64,
    pub title: String,
    pub description: String,
    pub quadrant: i64,
    pub priority: f64,
    #[serde(default)]
    pub due_at: Option<i64>,
    #[serde(default)]
    pub recurrence: Option<String>,
    #[serde(flatten)]
    pub links: TaskLinkPatch,
    #[serde(flatten)]
    pub workspace: WorkspacePatch,
}

/// One row of a drag-and-drop reorder: the task's new quadrant and priority.
#[derive(Debug, Clone, Deserialize)]
pub struct TaskMove {
    pub id: i64,
    pub quadrant: i64,
    pub priority: f64,
}

#[derive(Debug, Serialize)]
pub struct ClassificationResult {
    pub quadrant: i64,
    pub priority: f64,
    pub importance_score: f64,
    pub urgency_score: f64,
    pub importance_label: String,
    pub urgency_label: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct AiProviderProfile {
    #[serde(default)]
    pub base_url: String,
    #[serde(default)]
    pub model: String,
}

#[derive(Debug, Serialize)]
pub struct Settings {
    /// The selected AI provider is usable (kept under this name for the wizard).
    pub api_key_configured: bool,
    pub theme: String,
    pub webdav_configured: bool,
    pub webdav_status: Option<crate::webdav::Status>,
    pub webdav_auto_sync: crate::webdav::schedule::Schedule,
    pub webdav_last_success_at: Option<i64>,
    /// "openai" (OpenAI-compatible / Ollama / local port), "anthropic", or "jevai" (SystemOne).
    pub ai_provider: String,
    pub ai_base_url: String,
    pub ai_model: String,
    /// Natural-language description of model capabilities / decision preferences.
    pub ai_capabilities: String,
    pub ai_profiles: std::collections::HashMap<String, AiProviderProfile>,
    pub jevai_key_configured: bool,
    pub openai_key_configured: bool,
    pub anthropic_key_configured: bool,
    /// The OS credential store was unavailable and a secret had to be kept in the database.
    pub secrets_stored_in_plaintext: bool,
    /// Whether the AI config (including the API key) travels with WebDAV / peer sync.
    pub sync_ai_key: bool,
    /// Whether to gently remind about Daily Triage on the first open each day.
    #[serde(default = "default_true")]
    pub daily_triage_prompt: bool,
    /// Whether to fire native desktop notifications in the background for near-due/overdue tasks.
    #[serde(default = "default_true")]
    pub desktop_notifications: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct BallSummary {
    pub q1_pending: usize,
    pub overdue: usize,
    pub total_pending: usize,
    pub top_tasks: Vec<Task>,
}

#[derive(Debug, Clone, Serialize)]
pub struct AutoBackupInfo {
    pub dir: String,
    pub count: usize,
    pub latest: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct TriagePromotion {
    pub task: Task,
    pub suggested_quadrant: i64,
}

#[derive(Debug, Clone, Serialize)]
pub struct TriageSummary {
    pub generated_at: i64,
    pub overdue: Vec<Task>,
    pub due_today: Vec<Task>,
    pub promote_candidates: Vec<TriagePromotion>,
    pub q1_focus: Vec<Task>,
    pub total_actionable: usize,
}

#[derive(Debug, Clone, Serialize)]
pub struct DailyTrend {
    pub date: String,
    pub created: i64,
    pub completed: i64,
}

#[derive(Debug, Clone, Serialize)]
pub struct QuadrantAnalytics {
    pub pending: i64,
    pub overdue: i64,
    pub created_in_window: i64,
    pub completed_in_window: i64,
    pub avg_cycle_hours: Option<f64>,
}

#[derive(Debug, Clone, Serialize)]
pub struct StaleTaskInfo {
    pub task: Task,
    pub age_days: i64,
}

#[derive(Debug, Clone, Serialize)]
pub struct TagAnalytics {
    pub tag: String,
    pub pending: i64,
    pub overdue: i64,
    pub created_in_window: i64,
    pub completed_in_window: i64,
    pub avg_cycle_hours: Option<f64>,
}

#[derive(Debug, Clone, Serialize)]
pub struct TaskEventRecord {
    pub id: i64,
    pub task_id: i64,
    pub kind: String,
    pub old_value: Option<String>,
    pub new_value: Option<String>,
    pub created_at: i64,
}

#[derive(Debug, Clone, Serialize)]
pub struct ProcrastinationTaskInfo {
    pub task: Task,
    pub postpone_count: i64,
    pub move_count: i64,
    pub reopen_count: i64,
    pub last_event_at: i64,
}

#[derive(Debug, Clone, Serialize)]
pub struct AnalyticsSummary {
    pub generated_at: i64,
    pub window_days: i64,
    pub stale_days: i64,
    pub created_in_window: i64,
    pub completed_in_window: i64,
    pub net_backlog_delta: i64,
    pub prev_created_in_window: i64,
    pub prev_completed_in_window: i64,
    pub avg_cycle_hours: Option<f64>,
    pub median_cycle_hours: Option<f64>,
    pub on_time_total: i64,
    pub on_time_count: i64,
    pub on_time_rate: Option<f64>,
    pub current_streak_days: i64,
    pub best_streak_days: i64,
    pub weekday_completed: [i64; 7],
    pub recurring_active_count: i64,
    pub recurring_completed_in_window: i64,
    pub deleted_count: i64,
    pub postpone_events_in_window: i64,
    pub q2_to_q1_escalations_in_window: i64,
    pub reopen_events_in_window: i64,
    pub by_quadrant: std::collections::HashMap<i64, QuadrantAnalytics>,
    pub by_tag: Vec<TagAnalytics>,
    pub daily_series: Vec<DailyTrend>,
    pub stale_tasks: Vec<StaleTaskInfo>,
    pub procrastination_tasks: Vec<ProcrastinationTaskInfo>,
}

#[derive(Debug, Clone, Serialize)]
pub struct AgentLearningSummary {
    pub total_corrections: i64,
    pub accuracy_rate: f64,
    pub importance_bias: f64,
    pub urgency_bias: f64,
}

#[derive(Debug, Clone, Serialize)]
pub struct DigestTaskBrief {
    pub id: i64,
    pub display_id: String,
    pub title: String,
    pub quadrant: i64,
    pub due_at: Option<i64>,
    pub recurrence: Option<String>,
    pub tags: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct DigestSummaryMetrics {
    pub pending: i64,
    pub overdue: i64,
    pub due_today: i64,
    pub created_in_window: i64,
    pub completed_in_window: i64,
    pub prev_completed_in_window: i64,
    pub net_backlog_delta: i64,
    pub on_time_rate: Option<f64>,
    pub current_streak_days: i64,
    pub postpone_events_in_window: i64,
    pub q2_to_q1_escalations_in_window: i64,
}

#[derive(Debug, Clone, Serialize)]
pub struct DigestRiskWatch {
    pub stale_top: Vec<StaleTaskInfo>,
    pub procrastination_top: Vec<ProcrastinationTaskInfo>,
    pub promote_candidates_count: usize,
}

#[derive(Debug, Clone, Serialize)]
pub struct DigestSnapshot {
    pub generated_at: i64,
    pub period: String,
    pub window_days: i64,
    pub summary: DigestSummaryMetrics,
    pub focus_top: Vec<DigestTaskBrief>,
    pub completed_highlights: Vec<DigestTaskBrief>,
    pub risk_watch: DigestRiskWatch,
    pub top_tags: Vec<TagAnalytics>,
    pub learning: AgentLearningSummary,
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Deserialize)]
pub struct AiConfig {
    pub provider: String,
    #[serde(default)]
    pub base_url: String,
    #[serde(default)]
    pub model: String,
    /// Natural-language capability / decision preference hint injected into classification prompts.
    #[serde(default)]
    pub capabilities: String,
    /// Empty = keep the saved key.
    #[serde(default)]
    pub api_key: String,
    /// True = remove the saved key for this provider.
    #[serde(default)]
    pub clear_api_key: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct AgentAiConfigView {
    pub provider: String,
    pub base_url: String,
    pub model: String,
    pub capabilities: String,
    pub profiles: std::collections::HashMap<String, AiProviderProfile>,
    pub configured: bool,
    pub api_key_configured: bool,
    pub openai_key_configured: bool,
    pub anthropic_key_configured: bool,
    pub jevai_key_configured: bool,
    pub saved_at: i64,
    pub supported_providers: Vec<String>,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct AgentAiConfigPatch {
    #[serde(default)]
    pub provider: Option<String>,
    #[serde(default)]
    pub base_url: Option<String>,
    #[serde(default)]
    pub host: Option<String>,
    #[serde(default)]
    pub port: Option<u16>,
    #[serde(default)]
    pub path: Option<String>,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub capabilities: Option<String>,
    #[serde(default)]
    pub api_key: Option<String>,
    #[serde(default)]
    pub clear_api_key: bool,
    #[serde(default)]
    pub test: bool,
}

#[derive(Debug, Clone, Deserialize)]
pub struct AgentAiClassifyInput {
    pub description: String,
}


#[derive(Debug, Deserialize)]
pub struct WebdavConfig {
    pub url: String,
    pub username: String,
    pub password: String,
}

/// Saved WebDAV settings for the form; the password itself never leaves the backend.
#[derive(Debug, Serialize)]
pub struct WebdavInfo {
    pub url: String,
    pub username: String,
    pub has_password: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BackupTask {
    pub id: i64,
    pub title: String,
    pub description: String,
    pub quadrant: i64,
    pub priority: f64,
    pub importance_score: f64,
    pub urgency_score: f64,
    pub done: bool,
    pub created_at: i64,
    pub completed_at: Option<i64>,
    #[serde(default)]
    pub uid: String,
    #[serde(default)]
    pub updated_at: i64,
    #[serde(default)]
    pub updated_by: String,
    #[serde(default)]
    pub deleted_at: Option<i64>,
    #[serde(default)]
    pub due_at: Option<i64>,
    #[serde(default)]
    pub recurrence: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub links: Option<StoredLinks>,
    #[serde(flatten)]
    pub workspace: StoredWorkspace,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct BackupData {
    pub version: u32,
    pub exported_at: i64,
    pub tasks: Vec<BackupTask>,
    #[serde(default)]
    pub workspace: WorkspaceData,
    /// Local-only reservations for children that have left a parent.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub previous_child_slots: Vec<ChildSlot>,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct ChildSlot {
    pub parent_uid: String,
    pub child_uid: String,
    pub slot: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SyncTask {
    pub uid: String,
    pub title: String,
    pub description: String,
    pub quadrant: i64,
    pub priority: f64,
    pub importance_score: f64,
    pub urgency_score: f64,
    pub done: bool,
    pub created_at: i64,
    pub completed_at: Option<i64>,
    pub updated_at: i64,
    pub updated_by: String,
    pub deleted_at: Option<i64>,
    /// Missing from peers older than schema 1; see SyncEnvelope::schema.
    #[serde(default)]
    pub due_at: Option<i64>,
    /// Missing from peers older than schema 2; see SyncEnvelope::schema.
    #[serde(default)]
    pub recurrence: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub links: Option<StoredLinks>,
    #[serde(flatten)]
    pub workspace: StoredWorkspace,
}

/// Sync payload schema. 0 = before due dates, 1 = has `due_at`, 2 = has `recurrence`, 3 = UID-based links, 4 = stages, comments, groups and origins.
pub const SYNC_SCHEMA: u32 = 4;

/// AI 配置随同步一起走，这样换设备不必重新填一遍 Key。
/// `api_key` 只在用户允许「同步 AI 密钥」时才有值，且是**明文**，会落在 WebDAV 文件里。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct SyncAiSettings {
    #[serde(default)]
    pub provider: String,
    #[serde(default)]
    pub base_url: String,
    #[serde(default)]
    pub model: String,
    #[serde(default)]
    pub capabilities: String,
    #[serde(default)]
    pub api_key: Option<String>,
    /// 本机最后一次保存 AI 配置的时间（ms）：谁的更新就用谁的，避免旧设备覆盖新配置。
    #[serde(default)]
    pub saved_at: i64,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct SyncEnvelope {
    pub device_id: String,
    pub tasks: Vec<SyncTask>,
    #[serde(default)]
    pub workspace: WorkspaceData,
    /// Old peers don't send this, so it defaults to 0.
    #[serde(default)]
    pub schema: u32,
    /// AI 配置（含可选密钥）；旧版本对端不发送，解析为 None。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ai: Option<SyncAiSettings>,
    /// Largest `updated_at` in the sender's task table when this envelope was produced.
    #[serde(default)]
    pub watermark: i64,
    /// Peer watermark already observed by the sender; receiver may return only `updated_at > since`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub since: Option<i64>,
    /// Whether `tasks` is a complete snapshot (true) or a delta slice (false).
    #[serde(default)]
    pub full: bool,
    /// True for peers that understand watermark delta exchange; older peers deserialize as false.
    #[serde(default)]
    pub delta_supported: bool,
}

/// Lightweight health & watermark response for `GET /v1/health` peer probing.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SyncHealth {
    pub device_id: String,
    pub schema: u32,
    pub watermark: i64,
    #[serde(default)]
    pub delta_supported: bool,
    #[serde(default)]
    pub ai_saved_at: i64,
}

/// Per-peer persisted delta sync cursor stored in SQLite `sync_peers`.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct SyncPeerCursor {
    pub device_id: String,
    pub last_local_watermark: i64,
    pub last_remote_watermark: i64,
    pub last_local_generation: u64,
    pub last_sync_at: i64,
}

#[derive(Debug, Clone, Serialize)]
pub struct TailscalePeer {
    pub hostname: String,
    pub ip: String,
    pub online: bool,
    pub os: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct TailscaleStatus {
    pub running: bool,
    pub hostname: String,
    pub ip: String,
    pub peers: Vec<TailscalePeer>,
    pub message: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct PeerSyncStatus {
    pub listening: bool,
    pub address: String,
    pub port: u16,
    /// The shared secret itself is never part of this payload; the settings page asks for it
    /// explicitly with `reveal_sync_secret` when the user wants to read it.
    pub secret_set: bool,
    pub device_id: String,
    pub last_error: String,
}

#[derive(Debug, Deserialize)]
pub struct PeerSyncConfig {
    pub secret: String,
    pub port: u16,
}

#[derive(Debug, Serialize)]
pub struct SyncResult {
    pub success: bool,
    pub message: String,
    pub task_count: usize,
}

/// Incremental answer to "what changed since my last read?".
///
/// `watermark` is the largest `updated_at` in the table after this read; the frontend sends it
/// back to receive only later rows. `generation` changes whenever a command rewrites the task
/// table in bulk (import, WebDAV restore, peer merge) so that a cursor taken before it is not
/// trusted; `full` then tells the frontend the payload is a complete snapshot.
#[derive(Debug, Serialize)]
pub struct TaskDelta {
    pub generation: u64,
    pub watermark: i64,
    pub full: bool,
    pub tasks: Vec<Task>,
    /// Ids of tasks that were removed (tombstoned) since the client's watermark.
    pub removed: Vec<i64>,
}

#[derive(Debug, Serialize)]
pub struct QuadrantStat {
    pub total: i64,
    pub done: i64,
}

#[derive(Debug, Serialize)]
pub struct StatsSummary {
    pub total: i64,
    pub done: i64,
    pub pending: i64,
    pub completion_rate: f64,
    pub by_quadrant: std::collections::HashMap<i64, QuadrantStat>,
    pub recent_completed: Vec<DailyCount>,
    /// Completions in the last 7 local days, per quadrant (keys 1-4).
    pub week_by_quadrant: std::collections::HashMap<i64, i64>,
    /// Unfinished tasks past their deadline.
    pub overdue: i64,
}


#[derive(Debug, Serialize)]
pub struct DailyCount {
    pub date: String,
    pub count: i64,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct FeedbackRecord {
    pub id: i64,
    pub task_title: String,
    pub ai_importance: f64,
    pub ai_urgency: f64,
    pub ai_quadrant: i64,
    pub user_importance: f64,
    pub user_urgency: f64,
    pub user_quadrant: i64,
    pub created_at: i64,
}

#[derive(Debug, Serialize)]
pub struct LearningStats {
    pub total_corrections: i64,
    pub importance_bias: f64,
    pub urgency_bias: f64,
    pub accuracy_rate: f64,
    pub recent_corrections: Vec<FeedbackRecord>,
}

// ---- Agent integration ----

#[derive(Debug, Clone, Serialize)]
pub struct AgentBridgeStatus {
    pub running: bool,
    pub enabled: bool,
    pub url: String,
    pub port: u16,
    pub token: String,
    pub discovery_path: String,
    pub last_error: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct AgentTaskCreate {
    pub title: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub quadrant: Option<i64>,
    #[serde(default)]
    pub priority: Option<f64>,
    #[serde(default)]
    pub importance_score: Option<f64>,
    #[serde(default)]
    pub urgency_score: Option<f64>,
    #[serde(default)]
    pub due_at: Option<i64>,
    #[serde(default)]
    pub recurrence: Option<String>,
    #[serde(default)]
    pub tags: Option<Vec<String>>,
    #[serde(flatten)]
    pub links: TaskLinkPatch,
    #[serde(flatten)]
    pub workspace: WorkspacePatch,
}

#[derive(Debug, Clone, Deserialize)]
pub struct AgentTaskPatch {
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub quadrant: Option<i64>,
    #[serde(default)]
    pub priority: Option<f64>,
    /// Outer Option = whether field was provided; inner Option = Some(ts) or None to clear.
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pub due_at: Option<Option<i64>>,
    /// Outer Option = whether field was provided; inner Option = Some(rule) or None to clear.
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pub recurrence: Option<Option<String>>,
    #[serde(default)]
    pub done: Option<bool>,
    #[serde(default)]
    pub tags: Option<Vec<String>>,
    #[serde(flatten)]
    pub links: TaskLinkPatch,
    #[serde(flatten)]
    pub workspace: WorkspacePatch,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct AgentBatchOp {
    /// "create" | "update" | "move" | "complete" | "delete" | "restore"
    pub action: String,
    #[serde(default)]
    pub id: Option<i64>,
    #[serde(default)]
    pub task_id: Option<i64>,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub quadrant: Option<i64>,
    #[serde(default)]
    pub priority: Option<f64>,
    #[serde(default)]
    pub importance_score: Option<f64>,
    #[serde(default)]
    pub urgency_score: Option<f64>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pub due_at: Option<Option<i64>>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pub recurrence: Option<Option<String>>,
    #[serde(default)]
    pub done: Option<bool>,
    #[serde(default)]
    pub tags: Option<Vec<String>>,
    #[serde(flatten)]
    pub links: TaskLinkPatch,
    #[serde(flatten)]
    pub workspace: WorkspacePatch,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AgentBatchResult {
    pub ok: bool,
    pub applied: usize,
    pub created_ids: Vec<i64>,
    pub updated_ids: Vec<i64>,
    pub deleted_ids: Vec<i64>,
    pub restored_ids: Vec<i64>,
    pub spawned_tasks: Vec<Task>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub created_group_ids: Vec<String>,
}

fn deserialize_double_option<'de, T, D>(deserializer: D) -> Result<Option<Option<T>>, D::Error>
where
    T: Deserialize<'de>,
    D: serde::Deserializer<'de>,
{
    Option::<T>::deserialize(deserializer).map(Some)
}

/// A proposed mutation suggested by an Agent from conversation context.
/// Users can inspect, tweak, toggle, and apply proposals in the mini popup window.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AgentProposal {
    #[serde(default)]
    pub id: String,
    /// Validated against the shared agent/proposal-actions.json action names.
    #[serde(default = "default_proposal_action")]
    pub action: String,
    #[serde(default)]
    pub task_id: Option<i64>,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub quadrant: Option<i64>,
    #[serde(default)]
    pub priority: Option<f64>,
    #[serde(default)]
    pub importance_score: Option<f64>,
    #[serde(default)]
    pub urgency_score: Option<f64>,
    #[serde(default, deserialize_with = "deserialize_double_option", skip_serializing_if = "Option::is_none")]
    pub due_at: Option<Option<i64>>,
    #[serde(default, deserialize_with = "deserialize_double_option", skip_serializing_if = "Option::is_none")]
    pub recurrence: Option<Option<String>>,
    #[serde(default)]
    pub done: Option<bool>,
    #[serde(default)]
    pub reason: String,
    #[serde(flatten)]
    pub links: TaskLinkPatch,
    #[serde(flatten)]
    pub workspace: WorkspacePatch,
}

fn default_proposal_action() -> String {
    "create".into()
}

/// Payload pushed into the `agent-popup` mini window.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AgentPopupPayload {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub access: Option<serde_json::Value>,
    #[serde(default)]
    pub session_id: String,
    /// "board" | "focus" | "review" | "pick"
    #[serde(default = "default_popup_mode")]
    pub mode: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub message: String,
    #[serde(default)]
    pub quadrant: Option<i64>,
    #[serde(default)]
    pub task_ids: Vec<i64>,
    /// Session-only explanations supplied by the Agent, keyed by local task ID.
    #[serde(default)]
    pub task_notes: std::collections::HashMap<String, String>,
    #[serde(default)]
    pub include_done: bool,
    #[serde(default)]
    pub proposals: Vec<AgentProposal>,
    #[serde(default)]
    pub always_on_top: Option<bool>,
    #[serde(default)]
    pub waiting: bool,
    #[serde(default)]
    pub created_at: i64,
}

fn default_popup_mode() -> String {
    "board".into()
}

impl Default for AgentPopupPayload {
    fn default() -> Self {
        Self {
            access: None,
            session_id: String::new(),
            mode: default_popup_mode(),
            title: "四象限 · Agent 迷你窗".into(),
            message: String::new(),
            quadrant: None,
            task_ids: Vec::new(),
            task_notes: Default::default(),
            include_done: false,
            proposals: Vec::new(),
            always_on_top: Some(true),
            waiting: false,
            created_at: 0,
        }
    }
}

/// Submitted from the `agent-popup` frontend back to Rust & waiting Agent callers.
#[derive(Debug, Clone, Deserialize)]
pub struct AgentPopupSubmitInput {
    pub preconditions: Option<crate::batch_guard::Preconditions>,
    pub idempotency_key: Option<String>,
    #[serde(default)]
    pub session_id: String,
    /// "submitted" | "cancelled" | "message"
    #[serde(default = "default_submit_action")]
    pub action: String,
    #[serde(default)]
    pub note: String,
    #[serde(default)]
    pub selected_task_ids: Vec<i64>,
    #[serde(default)]
    pub accepted_proposals: Vec<AgentProposal>,
    #[serde(default)]
    pub rejected_count: usize,
    #[serde(default)]
    pub close_after: bool,
}

fn default_submit_action() -> String {
    "submitted".into()
}

/// Result delivered back to the Agent after user interaction in the popup.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AgentPopupSubmission {
    pub session_id: String,
    pub action: String,
    pub note: String,
    pub selected_task_ids: Vec<i64>,
    pub selected_tasks: Vec<Task>,
    pub applied_tasks: Vec<Task>,
    #[serde(default)]
    pub applied_task_ids: Vec<i64>,
    #[serde(default)]
    pub outcome: String,
    #[serde(default)]
    pub failed_indices: Vec<usize>,
    #[serde(default)]
    pub applied_count: usize,
    #[serde(default)]
    pub created_group_ids: Vec<String>,
    #[serde(default)]
    pub deleted_ids: Vec<i64>,
    pub rejected_count: usize,
    pub errors: Vec<String>,
    pub submitted_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AgentEvent {
    pub seq: u64,
    pub kind: String,
    pub timestamp: i64,
    pub payload: serde_json::Value,
}

#[derive(Debug, Serialize)]
pub struct AgentQuadrantBucket {
    pub quadrant: i64,
    pub name: String,
    pub pending_count: usize,
    pub done_count: usize,
    pub tasks: Vec<Task>,
}

#[derive(Debug, Serialize)]
pub struct AgentContextSnapshot {
    pub generated_at: i64,
    pub stats: StatsSummary,
    pub overdue: Vec<Task>,
    pub quadrants: Vec<AgentQuadrantBucket>,
    pub recent_events: Vec<AgentEvent>,
    pub learning: AgentLearningSummary,
}

// ---- Auto-update ----

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UpdateInfo {
    pub current_version: String,
    pub latest_version: String,
    pub has_update: bool,
    pub release_url: String,
    pub download_url: String,
    #[serde(default)]
    pub asset_name: String,
    #[serde(default)]
    pub notes: String,
    #[serde(default)]
    pub published_at: String,
    pub checked_at: i64,
    #[serde(default)]
    pub source_url: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct UpdateStatus {
    pub current_version: String,
    pub release_page_url: String,
    pub release_api_url: String,
    pub auto_check: bool,
    pub dismissed_version: String,
    pub pending: Option<UpdateInfo>,
}

// ---- MCP & Skill binding ----

#[derive(Debug, Clone, Serialize)]
pub struct AgentBindingItem {
    pub id: String,
    pub kind: String,
    pub label: String,
    pub path: String,
    pub detected: bool,
    pub bound: bool,
    pub detail: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct AgentBindingsOverview {
    pub mcp_script: String,
    pub skill_source: String,
    pub app_bin: String,
    pub targets: Vec<AgentBindingItem>,
}

pub const IMPORTANCE_LABELS: [&str; 5] = [
    "无关紧要，没有实际影响",
    "影响较小，锦上添花",
    "中等影响，支撑部分目标",
    "重大影响，直接支撑关键目标",
    "至关重要，决定长期成功",
];

pub const URGENCY_LABELS: [&str; 5] = [
    "没有截止时间，随时可做",
    "宽松截止，可等待数周",
    "合理截止，近几天内",
    "紧迫截止，24-48 小时内",
    "必须立刻，已经逾期",
];

pub fn label_for(score: f64, labels: &[&str; 5]) -> String {
    let idx = score.round().clamp(0.0, 4.0) as usize;
    labels[idx].to_string()
}

/// The same defaults and weighting apply to individual, batch and reviewed creates.
pub fn agent_task_scores(
    quadrant: Option<i64>,
    priority: Option<f64>,
    importance_score: Option<f64>,
    urgency_score: Option<f64>,
) -> (i64, f64, f64, f64) {
    let imp = importance_score.unwrap_or(2.5).clamp(0.0, 4.0);
    let urg = urgency_score.unwrap_or(2.5).clamp(0.0, 4.0);
    let scored = importance_score.is_some() && urgency_score.is_some();
    let q = quadrant.filter(|q| (1..=4).contains(q)).unwrap_or_else(|| {
        if scored { scores_to_quadrant(imp, urg) } else { 2 }
    });
    let default_priority = if scored {
        compute_priority(imp, urg)
    } else {
        match q {
            1 => 70.0,
            2 => 60.0,
            3 => 40.0,
            _ => 20.0,
        }
    };
    (q, imp, urg, priority.unwrap_or(default_priority).clamp(0.0, 100.0))
}

/// Map importance (0-4) and urgency (0-4) scores to quadrant (1-4).
/// Threshold is 2.5.
pub fn scores_to_quadrant(importance: f64, urgency: f64) -> i64 {
    let important = importance >= 2.5;
    let urgent = urgency >= 2.5;
    match (important, urgent) {
        (true, true) => 1,
        (true, false) => 2,
        (false, true) => 3,
        (false, false) => 4,
    }
}

/// Compute combined priority 0-100 within a quadrant.
/// Importance weight 0.6, urgency weight 0.4.
pub fn compute_priority(importance: f64, urgency: f64) -> f64 {
    (importance / 4.0 * 0.6 + urgency / 4.0 * 0.4) * 100.0
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn quadrant_threshold_is_inclusive() {
        assert_eq!(scores_to_quadrant(2.5, 2.5), 1);
        assert_eq!(scores_to_quadrant(2.5, 2.49), 2);
        assert_eq!(scores_to_quadrant(2.49, 2.5), 3);
        assert_eq!(scores_to_quadrant(0.0, 0.0), 4);
    }

    #[test]
    fn priority_spans_zero_to_hundred() {
        assert!(compute_priority(0.0, 0.0).abs() < 1e-9);
        assert!((compute_priority(4.0, 4.0) - 100.0).abs() < 1e-9);
        assert!(compute_priority(4.0, 0.0) > compute_priority(0.0, 4.0));
    }

    #[test]
    fn labels_clamp_out_of_range_scores() {
        assert_eq!(label_for(-1.0, &IMPORTANCE_LABELS), IMPORTANCE_LABELS[0]);
        assert_eq!(label_for(9.0, &URGENCY_LABELS), URGENCY_LABELS[4]);
    }
}

impl Task {
    pub fn actionable(&self) -> bool {
        matches!(self.status.as_str(), "pending" | "in_progress")
            && self.archived_at.is_none() && self.group_archived_at.is_none()
            && self.plan.as_ref().is_none_or(|p| p.blocked_by_ids.is_empty() && !p.blocked_outside_scope)
    }
}

/// A missing field preserves the current value. Explicit null removes membership.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct WorkspacePatch {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<String>,
    #[serde(default, deserialize_with = "deserialize_double_option", skip_serializing_if = "Option::is_none")]
    pub group_id: Option<Option<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub archived: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<NoteInput>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expected_updated_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub origin_id: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub origin_updated_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_id: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_updated_at: Option<i64>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct StoredWorkspace {
    pub status: Option<String>,
    pub group_uid: Option<String>,
    pub archived_at: Option<i64>,
    pub origin_uid: Option<String>,
    /// Preferred suffix under the current parent. Never used to identify a task.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub child_slot: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct NoteInput {
    pub body: String,
    #[serde(default)]
    pub kind: Option<String>,
    #[serde(default)]
    pub reusable: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TaskComment {
    pub uid: String,
    pub task_uid: String,
    pub body: String,
    pub kind: String,
    pub author: String,
    pub reusable: bool,
    pub created_at: i64,
    pub updated_at: i64,
    pub updated_by: String,
    pub deleted_at: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TaskGroup {
    pub uid: String,
    pub name: String,
    pub goal: String,
    pub archived_at: Option<i64>,
    pub updated_at: i64,
    pub updated_by: String,
}

#[derive(Debug, Default, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct WorkspaceData {
    pub comments: Vec<TaskComment>,
    pub groups: Vec<TaskGroup>,
}
