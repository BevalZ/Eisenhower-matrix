import type proposalActions from "../agent/proposal-actions.json";

export type Quadrant = 1 | 2 | 3 | 4;

export interface TaskLinks<T = number> {
  parent_id?: T | null;
  depends_on_ids?: T[];
  related_ids?: T[];
}

export interface TaskPlan extends Required<TaskLinks> {
  child_ids: number[];
  dependent_ids: number[];
  blocked_by_ids: number[];
  blocked_outside_scope?: boolean;
  canceled_dependency_ids?: number[];
}

export type TaskStatus = "pending" | "in_progress" | "waiting" | "in_review" | "done" | "canceled";

export interface Task {
  status?: TaskStatus;
  note_count?: number;
  group_id?: string | null;
  archived_at?: number | null;
  group_archived_at?: number | null;
  updated_at?: number;
  origin_id?: number | null;
  has_origin?: boolean;
  plan?: TaskPlan | null;
  id: number;
  /** Local hierarchy for display and lookup. Never use it as a numeric key. */
  display_id?: string;
  title: string;
  description: string;
  quadrant: Quadrant;
  priority: number; // 0-100, higher = more important within quadrant
  importance_score: number; // 0-4 from JevAI
  urgency_score: number; // 0-4 from JevAI
  done: boolean;
  created_at: number; // unix timestamp (ms)
  completed_at: number | null;
  due_at: number | null; // deadline, unix ms
  recurrence?: string | null; // "daily" | "weekly" | "monthly" | "every:N"
}

export interface TaskInput extends TaskLinks {
  group_id?: string | null;
  status?: TaskStatus;
  title: string;
  description: string;
  quadrant: Quadrant;
  priority: number;
  importance_score: number;
  urgency_score: number;
  due_at?: number | null;
  recurrence?: string | null;
}

export interface TaskUpdate extends TaskLinks {
  status?: TaskStatus;
  group_id?: string | null;
  expected_updated_at?: number;
  archived?: boolean;
  id: number;
  title: string;
  description: string;
  quadrant: Quadrant;
  priority: number;
  due_at: number | null;
  recurrence?: string | null;
}


export interface ClassificationResult {
  quadrant: Quadrant;
  priority: number;
  importance_score: number;
  urgency_score: number;
  importance_label: string;
  urgency_label: string;
}

export type AiProvider = "openai" | "anthropic" | "jevai";

export interface AiProviderProfile {
  base_url: string;
  model: string;
}

export interface Settings {
  api_key_configured: boolean;
  theme: string;
  webdav_configured: boolean;
  webdav_status?: "synced" | "pending" | "conflict" | "failed" | null;
  webdav_auto_sync?: WebdavSchedule;
  webdav_last_success_at?: number | null;
  ai_provider?: AiProvider;
  ai_base_url?: string;
  ai_model?: string;
  ai_capabilities?: string;
  ai_profiles?: Partial<Record<AiProvider, AiProviderProfile>>;
  jevai_key_configured?: boolean;
  openai_key_configured?: boolean;
  anthropic_key_configured?: boolean;
  /** The OS credential store was unavailable, so secrets sit in the local database. */
  secrets_stored_in_plaintext?: boolean;
  /** Whether the AI config (including the API key) travels with WebDAV / peer sync. */
  sync_ai_key?: boolean;
  /** Whether to show a gentle daily triage prompt on the first open of the day. */
  daily_triage_prompt?: boolean;
  /** Whether to send native desktop notifications for near-due/overdue tasks in the background. */
  desktop_notifications?: boolean;
}

export interface BallSummary {
  q1_pending: number;
  overdue: number;
  total_pending: number;
  top_tasks: Task[];
}

export interface AutoBackupInfo {
  dir: string;
  count: number;
  latest: string | null;
}

export interface AiConfig {
  provider: AiProvider;
  base_url: string;
  model: string;
  capabilities?: string;
  api_key: string;
  clear_api_key?: boolean;
}


export interface WebdavSchedule {
  enabled: boolean;
  interval_minutes: number;
  on_startup: boolean;
  on_change: boolean;
}

export interface WebdavConfig {
  url: string;
  username: string;
  password: string;
}

export interface WebdavInfo {
  url: string;
  username: string;
  has_password: boolean;
}

export interface SyncResult {
  success: boolean;
  message: string;
  task_count: number;
}

export interface TailscalePeer {
  hostname: string;
  ip: string;
  online: boolean;
  os: string;
}

export interface TailscaleStatus {
  running: boolean;
  hostname: string;
  ip: string;
  peers: TailscalePeer[];
  message: string;
}

export interface PeerSyncStatus {
  listening: boolean;
  address: string;
  port: number;
  /** The shared secret is not sent with the status; ask for it explicitly to read it. */
  secret_set: boolean;
  device_id: string;
  last_error: string;
}

export interface StatsSummary {
  total: number;
  done: number;
  pending: number;
  completion_rate: number;
  by_quadrant: Record<Quadrant, { total: number; done: number }>;
  recent_completed: { date: string; count: number }[];
  week_by_quadrant: Record<Quadrant, number>;
  overdue: number;
}


export interface FeedbackRecord {
  id: number;
  task_title: string;
  ai_importance: number;
  ai_urgency: number;
  ai_quadrant: number;
  user_importance: number;
  user_urgency: number;
  user_quadrant: number;
  created_at: number;
}

export interface LearningStats {
  total_corrections: number;
  importance_bias: number;
  urgency_bias: number;
  accuracy_rate: number;
  recent_corrections: FeedbackRecord[];
}

// ---- Agent integration ----

export type AgentPopupMode = "board" | "focus" | "review" | "pick";

export type AgentProposalAction = keyof typeof proposalActions;

export interface AgentBridgeStatus {
  running: boolean;
  enabled: boolean;
  url: string;
  port: number;
  token: string;
  discovery_path: string;
  last_error: string;
}

export interface AgentProposal extends TaskLinks<number | string> {
  status?: TaskStatus;
  group_id?: string | null;
  archived?: boolean;
  note?: { body: string; kind?: string; reusable?: boolean };
  expected_updated_at?: number;
  origin_id?: number;
  origin_updated_at?: number;
  target_id?: number;
  target_updated_at?: number;
  ref?: string;
  id: string;
  action: AgentProposalAction;
  task_id?: number | null;
  title: string;
  description?: string | null;
  quadrant?: Quadrant | null;
  priority?: number | null;
  importance_score?: number | null;
  urgency_score?: number | null;
  due_at?: number | null;
  recurrence?: string | null;
  done?: boolean | null;
  reason: string;
}

export interface AgentAccess {
  mode: "read_only" | "propose" | "direct";
  group_ids: string[] | null;
  groups: { uid: string; name: string }[] | null;
}

export interface AgentPopupPayload {
  access?: AgentAccess;
  session_id: string;
  mode: AgentPopupMode;
  title: string;
  message: string;
  quadrant?: Quadrant | null;
  task_ids: number[];
  task_notes: Record<string, string>;
  include_done: boolean;
  proposals: AgentProposal[];
  always_on_top?: boolean | null;
  waiting: boolean;
  created_at: number;
}

export interface BatchPreconditions {
  request: string;
  versions: Record<string, string>;
}

export interface PreviewState {
  display_id?: string;
  origin_id?: number | null;
  actionable: boolean;
  state: "ready" | "blocked" | "done" | "canceled";
  status: TaskStatus;
  note_count: number;
  quadrant: Quadrant;
  priority: number;
  archived: boolean;
  due_at: number | null;
  plan: TaskPlan | null;
}

export interface PreviewResult {
  preconditions: BatchPreconditions;
  provisional_ids: number[];
  affected_count: number;
  direct_count?: number;
  unlocked_count?: number;
  next_cursor?: string | null;
  offset?: number;
  changes: { id: number; title: string; before: PreviewState | null; after: PreviewState | null }[];
}

export interface AgentPopupSubmitInput {
  preconditions?: BatchPreconditions;
  idempotency_key?: string;
  session_id: string;
  action: "submitted" | "cancelled" | "message";
  note: string;
  selected_task_ids: number[];
  accepted_proposals: AgentProposal[];
  rejected_count: number;
  close_after: boolean;
}

export interface AgentPopupSubmission {
  session_id: string;
  action: string;
  note: string;
  selected_task_ids: number[];
  selected_tasks: Task[];
  applied_tasks: Task[];
  applied_task_ids?: number[];
  outcome?: "applied" | "partial" | "failed" | "skipped" | "feedback" | "cancelled" | "message";
  failed_indices?: number[];
  applied_count?: number;
  created_group_ids?: string[];
  deleted_ids?: number[];
  rejected_count: number;
  errors: string[];
  submitted_at: number;
}

// ---- Auto-update ----

export interface UpdateInfo {
  current_version: string;
  latest_version: string;
  has_update: boolean;
  release_url: string;
  download_url: string;
  asset_name: string;
  notes: string;
  published_at: string;
  checked_at: number;
  source_url: string;
}

export interface UpdateStatus {
  current_version: string;
  release_page_url: string;
  release_api_url: string;
  auto_check: boolean;
  dismissed_version: string;
  pending: UpdateInfo | null;
}

// ---- MCP & Skill binding ----

export interface AgentBindingItem {
  id: string;
  kind: "mcp" | "skill" | string;
  label: string;
  path: string;
  detected: boolean;
  bound: boolean;
  detail: string;
}

export interface AgentBindingsOverview {
  mcp_script: string;
  skill_source: string;
  app_bin: string;
  targets: AgentBindingItem[];
}

/** Colors are CSS variables so the dark theme in style.css applies. */
export const QUADRANT_META: Record<
  Quadrant,
  { name: string; subtitle: string; color: string; bg: string; border: string }
> = {
  1: {
    name: "重要且紧急",
    subtitle: "立即做",
    color: "var(--q1)",
    bg: "var(--q1-light)",
    border: "var(--q1-border)",
  },
  2: {
    name: "重要不紧急",
    subtitle: "计划做",
    color: "var(--q2)",
    bg: "var(--q2-light)",
    border: "var(--q2-border)",
  },
  3: {
    name: "紧急不重要",
    subtitle: "委托或快做",
    color: "var(--q3)",
    bg: "var(--q3-light)",
    border: "var(--q3-border)",
  },
  4: {
    name: "不重要不紧急",
    subtitle: "删除或少做",
    color: "var(--q4)",
    bg: "var(--q4-light)",
    border: "var(--q4-border)",
  },
};

const SCORE_THRESHOLD = 2.5;

/**
 * Scores given to tasks the AI never rated (quick add, AI unavailable).
 * Moving such a task must not be learned as a correction of the AI.
 */
export const UNSCORED = 2.5;

export function isUnscored(t: { importance_score: number; urgency_score: number }): boolean {
  return t.importance_score === UNSCORED && t.urgency_score === UNSCORED;
}

/** Starting priority for tasks added without AI. */
export const DEFAULT_PRIORITY: Record<Quadrant, number> = { 1: 70, 2: 60, 3: 40, 4: 20 };

export function quadrantFromScores(importance: number, urgency: number): Quadrant {
  const important = importance >= SCORE_THRESHOLD;
  const urgent = urgency >= SCORE_THRESHOLD;
  if (important && urgent) return 1;
  if (important) return 2;
  if (urgent) return 3;
  return 4;
}

/** Nudge scores across the 2.5 threshold without discarding the original magnitude. */
export function scoresForQuadrant(
  importance: number,
  urgency: number,
  quadrant: Quadrant,
): { importance: number; urgency: number } {
  let nextImportance = importance;
  let nextUrgency = urgency;
  const wantImportant = quadrant <= 2;
  const wantUrgent = quadrant === 1 || quadrant === 3;
  if (wantImportant && nextImportance < SCORE_THRESHOLD) nextImportance = SCORE_THRESHOLD;
  if (!wantImportant && nextImportance >= SCORE_THRESHOLD) nextImportance = SCORE_THRESHOLD - 0.01;
  if (wantUrgent && nextUrgency < SCORE_THRESHOLD) nextUrgency = SCORE_THRESHOLD;
  if (!wantUrgent && nextUrgency >= SCORE_THRESHOLD) nextUrgency = SCORE_THRESHOLD - 0.01;
  return {
    importance: Math.min(4, Math.max(0, nextImportance)),
    urgency: Math.min(4, Math.max(0, nextUrgency)),
  };
}
