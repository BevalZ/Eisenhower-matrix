import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import proposalActions from "../agent/proposal-actions.json";
import { compareTasks } from "./ordering";
import { matchesTaskTerm, numberOf, parentNumber, taskNumber } from "./taskNumber";
import {
  DEFAULT_PRIORITY,
  QUADRANT_META,
  quadrantFromScores,
  UNSCORED,
  type AgentPopupPayload,
  type AgentPopupSubmission,
  type AgentPopupSubmitInput,
  type AgentProposal,
  type PreviewResult,
  type Quadrant,
  type Task,
} from "./types";

export interface PopupFilterOptions {
  quadrant: Quadrant | "all" | "overdue";
  includeDone: boolean;
  taskIds?: number[];
  query?: string;
  now?: number;
}

export interface AgentPopupTransport {
  readonly isTauri: boolean;
  getTasks(ids?: number[]): Promise<Task[]>;
  getPopupState(): Promise<AgentPopupPayload>;
  createQuickTask(title: string, quadrant: Quadrant, description?: string, dueAt?: number | null): Promise<Task>;
  toggleTaskDone(id: number): Promise<void>;
  moveTaskQuadrant(task: Task, quadrant: Quadrant): Promise<void>;
  deleteTask(id: number): Promise<void>;
  previewPopup(proposals: AgentProposal[], cursor?: string): Promise<PreviewResult>;
  submitPopup(input: AgentPopupSubmitInput): Promise<AgentPopupSubmission>;
  closePopup(): Promise<void>;
  expandToMain(): Promise<void>;
  setAlwaysOnTop(enabled: boolean): Promise<void>;
  subscribe(handlers: {
    onTasksChanged: () => void;
    onPayload: (payload: AgentPopupPayload) => void;
  }): () => void;
}

export function isTauriRuntime(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

export function clampQuadrant(q: unknown, fallback: Quadrant = 2): Quadrant {
  if (q === 1 || q === 2 || q === 3 || q === 4) return q;
  const n = Number(q);
  if (n === 1 || n === 2 || n === 3 || n === 4) return n;
  return fallback;
}

export function normalizeProposal(raw: Partial<AgentProposal>, index: number): AgentProposal {
  const { action = "create" } = raw;
  if (typeof action !== "string" || !Object.prototype.hasOwnProperty.call(proposalActions, action)) {
    throw new Error("不支持的提案操作，请核对 action 或升级小窗。");
  }
  if (action === "restore" && (!Number.isSafeInteger(raw.task_id) || (raw.task_id ?? 0) < 1)) {
    throw new Error("恢复提案需要原任务的整数 task_id。");
  }
  if (action === "create" && raw.task_id != null) throw new Error("新增提案不能指定 task_id，请核对操作。");
  const imp = raw.importance_score;
  const urg = raw.urgency_score;
  const scored = imp != null && urg != null;
  const quadrant = clampQuadrant(raw.quadrant, scored ? quadrantFromScores(imp, urg) : 2);
  const priority = scored ? 15 * Math.min(4, Math.max(0, imp)) + 10 * Math.min(4, Math.max(0, urg)) : DEFAULT_PRIORITY[quadrant];
  return {
    id: raw.id?.trim() || `p-${index + 1}`,
    action,
    task_id: raw.task_id ?? null,
    title: raw.title ?? "",
    description: raw.description ?? (action === "create" ? "" : null),
    quadrant: action === "create" || raw.quadrant != null ? quadrant : null,
    priority: raw.priority ?? (action === "create" ? priority : null),
    status: raw.status,
    group_id: raw.group_id,
    archived: raw.archived,
    note: raw.note,
    expected_updated_at: raw.expected_updated_at,
    origin_id: raw.origin_id,
    origin_updated_at: raw.origin_updated_at,
    target_id: raw.target_id,
    target_updated_at: raw.target_updated_at,
    ref: raw.ref,
    parent_id: raw.parent_id,
    depends_on_ids: raw.depends_on_ids,
    related_ids: raw.related_ids,
    importance_score: raw.importance_score ?? null,
    urgency_score: raw.urgency_score ?? null,
    due_at: raw.due_at,
    recurrence: raw.recurrence,
    done: raw.done ?? null,
    reason: raw.reason ?? "",
  };
}

/** Deselecting a new task must not leave an accepted proposal pointing to it. */
export function missingProposalRef(accepted: AgentProposal[]): string | null {
  const created = new Set<string>();
  const future = new Set(accepted.every(p => p.action === "create" || p.action === "create_group")
    ? accepted.filter(p => p.action === "create" && p.ref).map(p => "@" + p.ref)
    : []);
  let newGroup = false;
  for (const p of accepted) {
    if (p.action === "create_group") newGroup = true;
    if (p.group_id === "@new" && !newGroup) return "@new";
    if (typeof p.parent_id === "string" && !created.has(p.parent_id)) return p.parent_id;
    for (const target of p.depends_on_ids ?? []) {
      if (typeof target === "string" && !created.has(target) &&
          !(p.origin_id != null && p.action === "create" && future.has(target))) return target;
    }
    for (const target of p.related_ids ?? []) {
      if (typeof target === "string" && !created.has(target)) return target;
    }
    if (p.action === "create" && p.ref) created.add(`@${p.ref}`);
  }
  return null;
}

export function normalizePopupPayload(raw?: Partial<AgentPopupPayload> | null): AgentPopupPayload {
  const proposals = (raw?.proposals ?? []).map((p, i) => normalizeProposal(p, i));
  const keys = new Set<string>();
  for (const proposal of proposals) {
    while (keys.has(proposal.id)) proposal.id += "-";
    keys.add(proposal.id);
  }
  const mode = raw?.mode ?? (proposals.length > 0 ? "review" : "board");
  return {
    access: raw?.access,
    session_id: raw?.session_id ?? "",
    mode,
    title: raw?.title?.trim() || (mode === "review" ? "确认 Agent 提议" : "四象限 · Agent 迷你窗"),
    message: raw?.message ?? "",
    quadrant: raw?.quadrant ? clampQuadrant(raw.quadrant) : null,
    task_ids: Array.isArray(raw?.task_ids) ? [...new Set(raw.task_ids.filter((id) => Number.isSafeInteger(id) && id > 0))] : [],
    task_notes: raw?.task_notes ?? {},
    include_done: Boolean(raw?.include_done),
    proposals,
    always_on_top: raw?.always_on_top ?? true,
    waiting: Boolean(raw?.waiting),
    created_at: raw?.created_at ?? 0,
  };
}

/** Focus is a shortlist. Pick puts the Agent's preselection before the remaining board. */
export function orderPopupTasks(tasks: Task[], { mode, task_ids }: AgentPopupPayload): Task[] {
  if (!task_ids.length || (mode !== "focus" && mode !== "pick")) return [...tasks].sort(compareTasks);
  const remaining = new Map(tasks.map((task) => [task.id, task]));
  const ordered: Task[] = [];
  for (const id of task_ids) {
    const task = remaining.get(id);
    if (task) ordered.push(task);
    remaining.delete(id);
  }
  return mode === "pick" ? ordered.concat([...remaining.values()].sort(compareTasks)) : ordered;
}

export function filterPopupTasks(tasks: Task[], options: PopupFilterOptions): Task[] {
  const now = options.now ?? Date.now();
  const idSet = options.taskIds && options.taskIds.length > 0 ? new Set(options.taskIds) : null;
  const kw = options.query?.trim().toLowerCase() || "";

  return tasks.filter((task) => {
    if (idSet && !idSet.has(task.id)) return false;
    if (task.status === "canceled") return false;
    if (!options.includeDone && task.done) return false;
    if (options.quadrant === "overdue") {
      if (task.done || task.due_at === null || task.due_at >= now) return false;
    } else if (options.quadrant !== "all") {
      if (task.quadrant !== options.quadrant) return false;
    }
    if (kw) {
      const hay = `${task.title} ${task.description}`.toLowerCase();
      if (!matchesTaskTerm(task, kw, hay)) return false;
    }
    return true;
  });
}

export function formatTasksForAgent(tasks: Task[], note = "", index = new Map(tasks.map(t => [t.id, t]))): string {
  const lines: string[] = ["## 四象限任务上下文（来自 Eisenhower Matrix）"];
  if (note.trim()) {
    lines.push("", `**用户附言**：${note.trim()}`);
  }
  if (!tasks.length) {
    lines.push("", "_当前未选中或没有匹配的待办任务。_");
  } else {
    lines.push("", `共 ${tasks.length} 条任务：`);
    for (const task of tasks) {
      const meta = QUADRANT_META[task.quadrant];
      const state = task.done ? "x" : " ";
      const due = task.due_at ? ` · 截止 ${new Date(task.due_at).toLocaleString("zh-CN")}` : "";
      const plan = task.plan;
      const relations = plan ? [
        plan.blocked_outside_scope && "范围外有阻塞",
        plan.parent_id && `父任务 #${parentNumber(task)}`,
        ...([["子任务", plan.child_ids], ["前置", plan.depends_on_ids], ["后续", plan.dependent_ids],
          ["关联", plan.related_ids], ["等待", plan.blocked_by_ids]] as const)
          .filter(([, ids]) => ids.length).map(([label, ids]) => `${label} #${ids.map(id => numberOf(index, id)).join("、#")}`),
      ].filter(Boolean).join(" · ") : "";
      const desc = task.description.trim() ? ` — ${task.description.trim()}` : "";
      lines.push(
        `- [${state}] #${taskNumber(task)} [Q${task.quadrant} ${meta.name}] ${task.title}（优先级 ${Math.round(task.priority)}${due}）${relations}${desc}`,
      );
    }
  }
  return lines.join("\n");
}

export function buildMcpConfigSnippet(serverPath = "agent/mcp-server.mjs"): string {
  return JSON.stringify(
    {
      mcpServers: {
        "eisenhower-matrix": {
          command: "node",
          args: [serverPath],
        },
      },
    },
    null,
    2,
  );
}

/** HTTP transport used when the popup opens in a standalone browser window (no Tauri WebView). */
export function createHttpTransport(baseUrl: string, token: string): AgentPopupTransport {
  const cleanBase = baseUrl.replace(/\/+$/, "");

  // Seed the poller from the actual initial read. A second Agent request
  // can replace the session before the first scheduled refresh.
  const sessionKey = (state: AgentPopupPayload) => `${state.session_id}:${state.created_at}:${state.waiting}`;
  let lastSessionKey = "";

  async function request<T>(path: string, init?: RequestInit): Promise<T> {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    };
    const res = await fetch(`${cleanBase}${path}`, {
      ...init,
      headers: { ...headers, ...(init?.headers as Record<string, string> | undefined) },
    });
    const text = await res.text();
    const data = text ? JSON.parse(text) : {};
    if (!res.ok) {
      throw new Error(typeof data.error === "string" ? data.error : `HTTP ${res.status}`);
    }
    return data as T;
  }

  return {
    isTauri: false,
    async getTasks(ids) {
      const filter = ids?.length ? "&ids=" + ids.join(",") : "";
      const res = await request<{ tasks: Task[] }>("/v1/tasks?include_done=true" + filter);
      return res.tasks ?? [];
    },
    async getPopupState() {
      const state = normalizePopupPayload(await request<Partial<AgentPopupPayload>>("/v1/popup/state"));
      lastSessionKey = sessionKey(state);
      return state;
    },
    async createQuickTask(title, quadrant, description = "", dueAt = null) {
      const res = await request<{ task: Task }>("/v1/tasks", {
        method: "POST",
        body: JSON.stringify({
          title,
          description,
          quadrant,
          priority: DEFAULT_PRIORITY[quadrant],
          importance_score: UNSCORED,
          urgency_score: UNSCORED,
          due_at: dueAt,
        }),
      });
      return res.task;
    },
    async toggleTaskDone(id) {
      await request(`/v1/tasks/${id}/toggle`, { method: "POST" });
    },
    async moveTaskQuadrant(task, quadrant) {
      await request(`/v1/tasks/${task.id}`, {
        method: "PATCH",
        body: JSON.stringify({ quadrant }),
      });
    },
    async deleteTask(id) {
      await request(`/v1/tasks/${id}`, { method: "DELETE" });
    },
    async previewPopup(proposals, cursor) {
      return request<PreviewResult>("/v1/popup/preview", {
        method: "POST",
        body: JSON.stringify({ accepted_proposals: proposals, cursor }),
      });
    },
    async submitPopup(input) {
      return await request<AgentPopupSubmission>("/v1/popup/submit", {
        method: "POST",
        body: JSON.stringify(input),
      });
    },
    async closePopup() {
      await request("/v1/popup/close", { method: "POST" });
      if (typeof window !== "undefined") window.close();
    },
    async expandToMain() {
      if (typeof window !== "undefined") {
        window.open(cleanBase, "_blank");
      }
    },
    async setAlwaysOnTop() {
      /* Browsers cannot toggle OS always-on-top; no-op. */
    },
    subscribe({ onTasksChanged, onPayload }) {
      let stopped = false;
      let timer = 0;
      const schedule = (delay = 2500) => {
        if (stopped) return;
        window.clearTimeout(timer);
        timer = window.setTimeout(() => void poll(), delay);
      };
      const poll = async () => {
        if (stopped) return;
        if (typeof document !== "undefined" && document.hidden) {
          schedule(2500);
          return;
        }
        try {
          const state = await request<Partial<AgentPopupPayload>>("/v1/popup/state");
          if (stopped) return;
          const normalized = normalizePopupPayload(state);
          const key = sessionKey(normalized);
          if (key === lastSessionKey) onTasksChanged();
          else {
            lastSessionKey = key;
            onPayload(normalized);
          }
        } catch {
          /* bridge restarting */
        }
        schedule(2500);
      };
      const onVis = () => {
        if (typeof document !== "undefined" && !document.hidden) schedule(50);
      };
      if (typeof document !== "undefined") {
        document.addEventListener("visibilitychange", onVis);
      }
      schedule(2500);
      return () => {
        stopped = true;
        window.clearTimeout(timer);
        if (typeof document !== "undefined") {
          document.removeEventListener("visibilitychange", onVis);
        }
      };
    },
  };
}

export function createTauriTransport(): AgentPopupTransport {
  return {
    isTauri: true,
    async getTasks(ids) {
      return await invoke<Task[]>("get_agent_popup_tasks", { ids });
    },
    async getPopupState() {
      const raw = await invoke<Partial<AgentPopupPayload>>("get_agent_popup_state");
      return normalizePopupPayload(raw);
    },
    async createQuickTask(title, quadrant, description = "", dueAt = null) {
      return await invoke<Task>("create_task", {
        input: {
          title,
          description,
          quadrant,
          priority: DEFAULT_PRIORITY[quadrant],
          importance_score: UNSCORED,
          urgency_score: UNSCORED,
          due_at: dueAt,
        },
      });
    },
    async toggleTaskDone(id) {
      await invoke("toggle_task_done", { id });
    },
    async moveTaskQuadrant(task, quadrant) {
      await invoke("update_task", {
        input: {
          id: task.id,
          title: task.title,
          description: task.description,
          quadrant,
          priority: task.priority,
          due_at: task.due_at,
          recurrence: task.recurrence,
        },
      });
    },
    async deleteTask(id) {
      await invoke("delete_task", { id });
    },
    async previewPopup(proposals, cursor) {
      return invoke<PreviewResult>("preview_agent_popup_result", { proposals, cursor });
    },
    async submitPopup(input) {
      return await invoke<AgentPopupSubmission>("submit_agent_popup_result", { input });
    },
    async closePopup() {
      await invoke("close_agent_popup");
    },
    async expandToMain() {
      await invoke("expand_from_agent_popup");
    },
    async setAlwaysOnTop(enabled) {
      await invoke("set_agent_popup_always_on_top", { enabled });
    },
    subscribe({ onTasksChanged, onPayload }) {
      let active = true;
      const cleanups: (() => void)[] = [];
      void listen("tasks-changed", () => {
        if (active) onTasksChanged();
      }).then((unlisten) => {
        if (active) cleanups.push(unlisten);
        else unlisten();
      });
      void listen<Partial<AgentPopupPayload>>("agent-popup-payload", (ev) => {
        if (active) onPayload(normalizePopupPayload(ev.payload));
      }).then((unlisten) => {
        if (active) cleanups.push(unlisten);
        else unlisten();
      });
      return () => {
        active = false;
        for (const fn of cleanups) fn();
      };
    },
  };
}

export function resolvePopupTransport(): AgentPopupTransport {
  if (isTauriRuntime()) {
    return createTauriTransport();
  }
  const params = new URLSearchParams(window.location.search);
  const bridge = params.get("bridge") || window.location.origin;
  const token = params.get("token") || "";
  return createHttpTransport(bridge, token);
}
