<script setup lang="ts">
import { duplicateIndex } from "../../agent/insights.mjs";
import { numberOf, parentNumber, taskNumber } from "../taskNumber";
import { computed, onMounted, onUnmounted, reactive, ref, watch } from "vue";
import BatchPreview from "./BatchPreview.vue";
import { appendPreview } from "../previewPages";
import {
  filterPopupTasks,
  formatTasksForAgent,
  normalizePopupPayload,
  orderPopupTasks,
  missingProposalRef,
  resolvePopupTransport,
  type AgentPopupTransport,
} from "../agentBridge";
import { confirmCompletion, statusNames } from "../taskWorkspace";
import { dueLabel, dueState } from "../due";
import { recurrenceLabel } from "../recurrence";
import { createRefreshQueue } from "../refreshQueue";
import { reconcileTasks } from "../taskSnapshot";
import {
  QUADRANT_META,
  type AgentPopupMode,
  type AgentPopupPayload,
  type AgentProposal,
  type PreviewResult,
  type Quadrant,
  type Task,
} from "../types";

interface EditableProposal extends AgentProposal {
  accepted: boolean;
}

const transport: AgentPopupTransport = resolvePopupTransport();

const tasks = ref<Task[]>([]);
const loading = ref(true);
const clockNow = ref(Date.now());
const payload = ref<AgentPopupPayload>(normalizePopupPayload(null));
const activeTab = ref<"review" | "board" | "pick">("board");
const boardLayout = ref<"list" | "grid">("list");
const quadrantFilter = ref<Quadrant | "all" | "overdue">("all");
const showDone = ref(false);
const searchQuery = ref("");
const alwaysOnTop = ref(true);

const proposals = ref<EditableProposal[]>([]);
const selectedIds = ref<Set<number>>(new Set());
const agentNote = ref("");
const submitting = ref(false);
const statusMsg = ref("");
const errorMsg = ref("");

const quickAdd = reactive<{ open: boolean; title: string; quadrant: Quadrant; busy: boolean }>({
  open: false,
  title: "",
  quadrant: 1,
  busy: false,
});

const QUADRANTS: Quadrant[] = [1, 2, 3, 4];

const ACTION_LABELS: Record<AgentProposal["action"], string> = {
  create: "新增",
  set_status: "改状态",
  add_note: "添加备注",
  create_group: "创建任务组",
  archive_group: "归档或恢复组",
  move_to_group: "移组",
  update: "更新",
  move: "移动",
  complete: "完成",
  delete: "删除",
};

const canEditBoard = computed(() => {
  const access = payload.value.access;
  return !access || (access.mode === "direct" && access.group_ids === null);
});
const accessLabel = computed(() => {
  const access = payload.value.access;
  if (!access) return "";
  const mode = { read_only: "只读与选择", propose: "仅提案，确认后写入", direct: "按授权直接写入" }[access.mode];
  const scope = access.group_ids === null ? "全部任务组及未分组" :
    access.groups?.map(g => g.name).join("、") || "没有可用任务组";
  return mode + " · " + scope;
});
const focus = computed(() => payload.value.mode === "focus");
const sortedTasks = computed(() => orderPopupTasks(tasks.value.filter(t => t.status !== "canceled"), payload.value));

const filteredTasks = computed(() =>
  filterPopupTasks(sortedTasks.value, {
    quadrant: quadrantFilter.value,
    includeDone: showDone.value,
    now: clockNow.value,
    query: searchQuery.value,
  }),
);

const groupedByQuadrant = computed<Record<Quadrant, Task[]>>(() => {
  const map: Record<Quadrant, Task[]> = { 1: [], 2: [], 3: [], 4: [] };
  for (const task of filteredTasks.value) {
    map[task.quadrant].push(task);
  }
  return map;
});

const counts = computed(() => {
  const now = clockNow.value;
  let pending = 0;
  let overdue = 0;
  const byQ: Record<Quadrant, number> = { 1: 0, 2: 0, 3: 0, 4: 0 };
  for (const t of sortedTasks.value) {
    if (t.done) continue;
    pending++;
    byQ[t.quadrant]++;
    if (t.due_at !== null && t.due_at < now) overdue++;
  }
  return { pending, overdue, byQ };
});

const acceptedProposals = computed(() => proposals.value.filter((p) => p.accepted));
// A focused list can reference children that are outside the popup. Resolve
// their numbers without adding these rows to the user's selection or export.
const references = ref<Task[]>([]);
const taskIndex = computed(() => new Map([...tasks.value, ...references.value].map((t) => [t.id, t])));
const number = (id: number) => numberOf(taskIndex.value, id);
const candidates = computed(() => duplicateIndex(tasks.value));
const matching = computed(() => new Map(proposals.value
  .filter(p => p.action === "create" && p.group_id !== "@new")
  .map(p => [p.id, candidates.value(p)] as const)));
const mergeTargets = reactive(new Map<string, Task>());
const differenceNames: Record<string, string> = { title: "标题", quadrant: "象限", priority: "优先级", due_at: "截止时间" };
function chooseExisting(item: EditableProposal, target?: Task) {
  if (target) mergeTargets.set(item.id, { ...target });
  else mergeTargets.delete(item.id);
  item.accepted = true;
}
const selectedChanges = computed(() => acceptedProposals.value.map(({ accepted: _keep, ...rest }): AgentProposal => {
  const target = mergeTargets.get(rest.id);
  if (!target) return rest;
  // Converting a suggestion never copies estimates, dates, notes or links
  // over a live task. Preserve the version the user saw when selecting it.
  return { id: rest.id, action: "update", task_id: target.id, title: rest.title, reason: rest.reason,
    expected_updated_at: target.updated_at };
}));
const missingRef = computed(() => missingProposalRef(selectedChanges.value));
const preview = ref<PreviewResult>();
const truncated = computed(() => !!preview.value && preview.value.affected_count > preview.value.changes.length);
let commitKey = "";
watch(selectedChanges, () => {
  preview.value = undefined;
  commitKey = "";
}, { deep: true, flush: "sync" });
function proposedTarget(id: number | string) {
  if (id === "@new" && proposals.value.some(p=>p.action==="create_group")) return "本次新建的任务组";
  const title = typeof id === "number" ? taskIndex.value.get(id)?.title
    : proposals.value.find((p) => p.ref && "@" + p.ref === id)?.title;
  const label = typeof id === "number" ? "#" + number(id) : id;
  return title ? `${label} ${title}` : label;
}
function describeLinks(p: AgentProposal) {
  const result = [];
  if (p.parent_id !== undefined) result.push(p.parent_id === null ? "解除父任务" : "父任务 " + proposedTarget(p.parent_id));
  if (p.depends_on_ids) result.push(p.depends_on_ids.length ? "前置 " + p.depends_on_ids.map(proposedTarget).join("、") : "清空前置");
  if (p.related_ids) result.push(p.related_ids.length ? "关联 " + p.related_ids.map(proposedTarget).join("、") : "清空关联");
  return result;
}
const selectedTasks = computed(() =>
  sortedTasks.value.filter((t) => selectedIds.value.has(t.id) && (!t.done || showDone.value)),
);

function flashStatus(msg: string) {
  errorMsg.value = "";
  statusMsg.value = msg;
  window.setTimeout(() => {
    if (statusMsg.value === msg) statusMsg.value = "";
  }, 3200);
}

function applyPayload(next: AgentPopupPayload) {
  if (next.session_id !== payload.value.session_id) {
    agentNote.value = searchQuery.value = errorMsg.value = statusMsg.value = "";
    quickAdd.open = false;
    boardLayout.value = "list";
  }
  mergeTargets.clear();
  payload.value = next;
  alwaysOnTop.value = next.always_on_top ?? true;
  showDone.value = next.include_done;
  quadrantFilter.value = next.quadrant ?? "all";
  proposals.value = next.proposals.map((p) => ({ ...p, accepted: true }));
  if (next.mode === "review" || next.proposals.length > 0) {
    activeTab.value = "review";
  } else if (next.mode === "pick") {
    activeTab.value = "pick";
  } else {
    activeTab.value = "board";
  }
  selectedIds.value = new Set(next.mode === "pick" ? next.task_ids : []);
  document.title = next.title || "四象限 · Agent 迷你窗";
}

const taskRefresh = createRefreshQueue(
  async () => {
    const ids = focus.value && payload.value.task_ids.length ? payload.value.task_ids : undefined;
    const incoming = await transport.getTasks(ids);
    const missing = new Set<number>();
    if (ids) {
      for (const { plan } of incoming) {
        if (!plan) continue;
        for (const id of [...plan.child_ids, ...plan.depends_on_ids, ...plan.dependent_ids, ...plan.related_ids]) {
          missing.add(id);
        }
      }
      for (const t of incoming) missing.delete(t.id);
    }
    return { incoming, linked: missing.size ? await transport.getTasks([...missing]) : [] };
  },
  ({ incoming, linked }) => {
    references.value = linked;
    tasks.value = reconcileTasks(tasks.value, incoming);
    const valid = new Set(incoming.filter((t) => !t.done || showDone.value).map((t) => t.id));
    for (const id of selectedIds.value) if (!valid.has(id)) selectedIds.value.delete(id);
  },
);

async function refreshTasks() {
  try {
    await taskRefresh.request();
  } catch (err) {
    errorMsg.value = `加载任务失败：${err instanceof Error ? err.message : String(err)}`;
  } finally {
    loading.value = false;
  }
}

async function toggleDone(task: Task) {
  if (!task.done && !confirmCompletion(task)) return;
  const prev = task.done;
  task.done = !prev;
  try {
    await transport.toggleTaskDone(task.id);
    await refreshTasks();
  } catch (err) {
    task.done = prev;
    errorMsg.value = `切换失败：${err instanceof Error ? err.message : String(err)}`;
  }
}

async function moveQuadrant(task: Task, target: Quadrant) {
  if (task.quadrant === target) return;
  const prev = task.quadrant;
  task.quadrant = target;
  try {
    await transport.moveTaskQuadrant(task, target);
  } catch (err) {
    task.quadrant = prev;
    errorMsg.value = `移动失败：${err instanceof Error ? err.message : String(err)}`;
  }
}

async function submitQuickAdd() {
  const title = quickAdd.title.trim();
  if (!title || quickAdd.busy) return;
  quickAdd.busy = true;
  errorMsg.value = "";
  try {
    const created = await transport.createQuickTask(title, quickAdd.quadrant);
    quickAdd.title = "";
    quickAdd.open = false;
    tasks.value = [created, ...tasks.value];
    flashStatus(`已添加至 Q${created.quadrant}`);
  } catch (err) {
    errorMsg.value = `创建失败：${err instanceof Error ? err.message : String(err)}`;
  } finally {
    quickAdd.busy = false;
  }
}

function toggleSelect(id: number) {
  const next = new Set(selectedIds.value);
  if (next.has(id)) next.delete(id);
  else next.add(id);
  selectedIds.value = next;
}

function selectPreset(preset: "visible" | "q1" | "overdue" | "clear") {
  if (preset === "clear") {
    selectedIds.value = new Set();
    return;
  }
  const now = Date.now();
  const list =
    preset === "visible"
      ? filteredTasks.value
      : preset === "q1"
        ? sortedTasks.value.filter((t) => !t.done && t.quadrant === 1)
        : sortedTasks.value.filter((t) => !t.done && t.due_at !== null && t.due_at < now);
  selectedIds.value = new Set(list.map((t) => t.id));
}

function toggleAllProposals(accepted: boolean) {
  for (const item of proposals.value) item.accepted = accepted;
}

async function sendToAgent(action: "submitted" | "cancelled" | "message") {
  if (submitting.value) return;
  submitting.value = true;
  errorMsg.value = "";
  try {
    const isReviewSubmit = action === "submitted" && activeTab.value === "review" && proposals.value.length > 0;
    if (isReviewSubmit && missingRef.value) return;
    const accepted = isReviewSubmit ? selectedChanges.value : [];
    const rejectedCount = isReviewSubmit ? proposals.value.length - accepted.length : 0;
    if (accepted.length && (!preview.value || truncated.value)) {
      const prior = preview.value;
      try {
        const result = await transport.previewPopup(accepted, prior?.next_cursor ?? undefined);
        if (accepted !== selectedChanges.value || prior !== preview.value) return;
        preview.value = appendPreview(prior, result);
        commitKey ||= crypto.randomUUID();
      } catch (err) {
        if (accepted !== selectedChanges.value) return;
        preview.value = undefined;
        throw err;
      }
      return;
    }

    const submission = await transport.submitPopup({
      ...(accepted.length ? { preconditions: preview.value?.preconditions, idempotency_key: commitKey } : {}),
      session_id: payload.value.session_id,
      action,
      note: agentNote.value.trim(),
      selected_task_ids: action === "cancelled" ? [] : selectedTasks.value.map((t) => t.id),
      accepted_proposals: accepted,
      rejected_count: rejectedCount,
      close_after: false,
    });

    if (submission.session_id !== payload.value.session_id) return;
    const count = submission.applied_count ?? submission.applied_tasks.length;
    if (count > 0 || (action !== "message" && !submission.errors.length)) {
      if (accepted.length) await refreshTasks();
      proposals.value = [];
      if (activeTab.value === "review") activeTab.value = "board";
    }
    payload.value = { ...payload.value, waiting: false };
    agentNote.value = "";

    if (submission.errors.length > 0) {
      preview.value = undefined;
      errorMsg.value = `执行失败：${submission.errors.join("；")}`;
    } else if (action === "cancelled") {
      flashStatus("已取消并通知 Agent");
    } else if (count > 0) {
      flashStatus(`已应用 ${count} 项变更并回复 Agent`);
    } else {
      flashStatus(
        submission.selected_tasks.length > 0
          ? `已将 ${submission.selected_tasks.length} 条任务和说明发送给 Agent`
          : "已将回复发送给 Agent",
      );
    }
  } catch (err) {
    errorMsg.value = err instanceof Error ? err.message : String(err);
  } finally {
    submitting.value = false;
  }
}

async function copyContextForAgent() {
  const source = selectedTasks.value.length > 0 ? selectedTasks.value : filteredTasks.value;
  const markdown = formatTasksForAgent(source, agentNote.value, taskIndex.value);
  try {
    await navigator.clipboard.writeText(markdown);
    flashStatus(`已复制 ${source.length} 条任务上下文，可直接粘贴给 Agent`);
  } catch {
    errorMsg.value = "无法访问剪贴板";
  }
}

async function toggleAlwaysOnTop() {
  const next = !alwaysOnTop.value;
  alwaysOnTop.value = next;
  try {
    await transport.setAlwaysOnTop(next);
  } catch {
    alwaysOnTop.value = !next;
  }
}

async function expandToMain() {
  try {
    await transport.expandToMain();
  } catch (err) {
    errorMsg.value = `无法展开主窗口：${err instanceof Error ? err.message : String(err)}`;
  }
}

async function closeWindow() {
  try {
    await transport.closePopup();
  } catch {
    /* ignore */
  }
}

function onNoteKeydown(e: KeyboardEvent) {
  if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
    e.preventDefault();
    const mode: AgentPopupMode = payload.value.mode;
    const action =
      activeTab.value === "review" || payload.value.waiting || mode === "pick"
        ? "submitted"
        : "message";
    void sendToAgent(action);
  }
}

let unsubscribe: (() => void) | null = null;
let clockTimer: ReturnType<typeof setInterval> | undefined;
let deferredHiddenRefresh = false;

function onVisibilityChange() {
  if (document.hidden) {
    clearInterval(clockTimer);
    clockTimer = undefined;
    return;
  }
  clockNow.value = Date.now();
  if (!clockTimer) {
    clockTimer = setInterval(() => { clockNow.value = Date.now(); }, 60_000);
  }
  if (deferredHiddenRefresh) {
    deferredHiddenRefresh = false;
    void refreshTasks();
  }
}

onMounted(async () => {
  document.addEventListener("visibilitychange", onVisibilityChange);
  onVisibilityChange();
  try {
    applyPayload(await transport.getPopupState());
  } catch (err) {
    errorMsg.value = `加载小窗失败：${err instanceof Error ? err.message : String(err)}`;
  }
  unsubscribe = transport.subscribe({
    onTasksChanged: () => {
      if (document.hidden) {
        deferredHiddenRefresh = true;
        return;
      }
      void refreshTasks();
    },
    onPayload: (next) => {
      applyPayload(next);
      deferredHiddenRefresh = false;
      void refreshTasks();
    },
  });
  await refreshTasks();
});

onUnmounted(() => {
  document.removeEventListener("visibilitychange", onVisibilityChange);
  clearInterval(clockTimer);
  unsubscribe?.();
});
</script>

<template>
  <div class="popup-shell">
    <!-- Top bar -->
    <header class="popup-header">
      <div class="popup-brand">
        <div class="mini-logo" aria-hidden="true">
          <svg width="16" height="16" viewBox="0 0 20 20" fill="none">
            <rect x="1" y="1" width="8" height="8" rx="1.5" fill="var(--q1)" />
            <rect x="11" y="1" width="8" height="8" rx="1.5" fill="var(--q2)" />
            <rect x="1" y="11" width="8" height="8" rx="1.5" fill="var(--q3)" />
            <rect x="11" y="11" width="8" height="8" rx="1.5" fill="var(--q4)" />
          </svg>
        </div>
        <div class="title-wrap">
          <h1 class="popup-title">{{ payload.title }}</h1>
          <span v-if="payload.waiting" class="waiting-pill">Agent 等待回复</span>
          <span v-else class="stat-pill">待办 {{ counts.pending }}<template v-if="counts.overdue"> · 逾期 {{ counts.overdue }}</template></span>
        </div>
      </div>

      <div class="header-actions">
        <button
          v-if="transport.isTauri"
          type="button"
          class="mini-icon-btn"
          :class="{ active: alwaysOnTop }"
          :title="alwaysOnTop ? '取消置顶' : '窗口置顶'"
          @click="toggleAlwaysOnTop"
        >
          置顶
        </button>
        <button
          type="button"
          class="mini-icon-btn"
          title="展开完整主窗口"
          @click="expandToMain"
        >
          主窗
        </button>
        <button
          type="button"
          class="mini-icon-btn close-btn"
          title="隐藏迷你窗"
          @click="closeWindow"
        >
          ✕
        </button>
      </div>
    </header>

    <p v-if="accessLabel" class="access-info" :title="accessLabel">接入权限 · {{ accessLabel }}</p>
    <!-- Agent context banner -->
    <section v-if="payload.message" class="agent-banner">
      <span class="agent-badge">Agent</span>
      <p class="agent-msg">{{ payload.message }}</p>
    </section>

    <!-- Mode tabs -->
    <div class="mode-bar">
      <div class="tab-group" role="tablist">
        <button
          v-if="proposals.length > 0"
          type="button"
          class="tab-btn"
          :class="{ active: activeTab === 'review' }"
          @click="activeTab = 'review'"
        >
          审核提案
          <span class="badge">{{ acceptedProposals.length }}/{{ proposals.length }}</span>
        </button>
        <button
          type="button"
          class="tab-btn"
          :class="{ active: activeTab === 'board' }"
          @click="activeTab = 'board'"
        >
          {{ focus ? '焦点' : '四象限' }}
        </button>
        <button
          type="button"
          class="tab-btn"
          :class="{ active: activeTab === 'pick' }"
          @click="activeTab = 'pick'"
        >
          选择回传
          <span v-if="selectedTasks.length" class="badge">{{ selectedTasks.length }}</span>
        </button>
      </div>

      <div v-if="activeTab === 'board' && !focus" class="bar-right">
        <button
          type="button"
          class="tiny-btn"
          :class="{ active: boardLayout === 'grid' }"
          @click="boardLayout = boardLayout === 'list' ? 'grid' : 'list'"
        >
          {{ boardLayout === "list" ? "2×2 网格" : "列表" }}
        </button>
        <button
          type="button"
          v-if="canEditBoard" class="tiny-btn primary"
          @click="quickAdd.open = !quickAdd.open"
        >
          + 速记
        </button>
      </div>
    </div>

    <!-- Quick add bar -->
    <form v-if="canEditBoard && quickAdd.open && activeTab === 'board'" class="quick-add" @submit.prevent="submitQuickAdd">
      <input
        v-model="quickAdd.title"
        type="text"
        class="quick-input"
        placeholder="输入任务标题，回车直接加入..."
        autofocus
      />
      <div class="quick-row">
        <div class="q-picker">
          <button
            v-for="q in QUADRANTS"
            :key="q"
            type="button"
            class="q-chip"
            :class="[`q${q}`, { active: quickAdd.quadrant === q }]"
            @click="quickAdd.quadrant = q"
          >
            Q{{ q }}
          </button>
        </div>
        <button type="submit" class="btn btn-primary btn-sm" :disabled="quickAdd.busy || !quickAdd.title.trim()">
          添加
        </button>
      </div>
    </form>

    <!-- Main scrollable body -->
    <main class="popup-body">
      <!-- Review mode: Agent proposals -->
      <fieldset v-if="activeTab === 'review'" class="review-panel" :disabled="submitting">
        <div class="review-toolbar">
          <span class="hint">勾选提案，可调整标题、象限和优先级</span>
          <div class="inline-actions">
            <button type="button" class="link-btn" @click="toggleAllProposals(true)">全选</button>
            <button type="button" class="link-btn" @click="toggleAllProposals(false)">全不选</button>
          </div>
        </div>

        <p v-if="missingRef" role="alert" class="missing-ref">
          请先勾选 {{ proposedTarget(missingRef) }}，或取消引用它的提案。
        </p>
        <div v-if="!proposals.length" class="empty-state">暂无待审核的 Agent 提案</div>

        <article
          v-for="item in proposals"
          :key="item.id"
          class="proposal-card"
          :class="{ muted: !item.accepted }"
        >
          <div class="proposal-top">
            <label class="check-wrap">
              <input v-model="item.accepted" type="checkbox" />
              <span class="action-tag" :class="`act-${item.action}`">{{ mergeTargets.has(item.id) ? '仅更新标题' : ACTION_LABELS[item.action] }}</span>
              <span v-if="item.task_id">#{{ number(item.task_id) }}</span>
              <span v-if="item.ref" class="ref-label">@{{ item.ref }}</span>
            </label>
            <div v-if="!mergeTargets.has(item.id) && ['create','update','move'].includes(item.action)" class="q-picker">
              <button
                v-for="q in QUADRANTS"
                :key="q"
                type="button"
                class="q-chip"
                :class="[`q${q}`, { active: (item.quadrant ?? taskIndex.get(item.task_id ?? 0)?.quadrant) === q }]"
                @click="item.quadrant = q"
              >
                Q{{ q }}
              </button>
            </div>
          </div>
          <input
            v-if="['create','update','move','create_group','complete','delete'].includes(item.action)"
            v-model="item.title"
            type="text"
            class="proposal-title-input"
            :disabled="!item.accepted || item.action === 'delete'"
            :placeholder="taskIndex.get(item.task_id ?? 0)?.title || '任务标题'"
          />
          <div v-if="mergeTargets.has(item.id)" class="similar">
            <strong>仅更新 #{{ number(mergeTargets.get(item.id)!.id) }} 的标题</strong>
            <p>原名 · {{ mergeTargets.get(item.id)?.title }}。保留该任务的其他字段。</p>
            <button type="button" class="link-btn" @click="chooseExisting(item)">改回新增</button>
          </div>
          <details v-else-if="matching.get(item.id)?.length" class="similar" open>
            <summary>同组有相似待办 · 当前{{ item.accepted ? '仍将新增' : '已跳过' }}</summary>
            <div v-for="hit in matching.get(item.id)" :key="hit.task.id">
              <p>#{{ taskNumber(hit.task) }} {{ hit.task.title }} · {{ hit.reason }}</p>
              <p>Q{{ hit.task.quadrant }} · 优先级 {{ hit.task.priority }} · {{ hit.task.due_at ? new Date(hit.task.due_at).toLocaleString() : '无截止时间' }}
                <template v-if="hit.task.origin_id"> · 来源 #{{ number(hit.task.origin_id) }}</template>
              </p>
              <p v-if="hit.differences.length">不同字段 · {{ hit.differences.map(k => differenceNames[k]).join('、') }}</p>
              <button v-if="!item.ref && !item.origin_id && hit.task.title !== item.title && hit.task.updated_at != null"
                type="button" class="link-btn" @click="chooseExisting(item, hit.task)">只更新这条的标题</button>
            </div>
            <button type="button" class="link-btn" @click="item.accepted = !item.accepted">{{ item.accepted ? '跳过本条' : '仍然新增' }}</button>
          </details>
          <template v-if="!mergeTargets.has(item.id)">
          <p v-if="item.task_id && !item.title" class="proposal-links">{{ taskIndex.get(item.task_id)?.title }}</p>
          <p v-if="item.note" class="proposal-desc">{{ item.note.body }}{{ item.note.reusable ? ' · 供复用参考' : '' }}</p>
          <p v-if="item.status" class="proposal-links">状态 · {{ statusNames[item.status] }}</p>
          <p v-if="item.origin_id" class="proposal-links">历史来源 #{{ number(item.origin_id) }}</p>
          <p v-if="item.group_id !== undefined" class="proposal-links">
            任务组 · {{ item.group_id === '@new' ? '本次新建' : item.group_id ?? '移出' }}
          </p>
          <p v-if="item.archived != null || item.action==='archive_group'" class="proposal-links">{{ item.archived !== false ? '归档' : '恢复归档' }}</p>
          <div v-if="['create','update','move'].includes(item.action)" class="proposal-meta">
            <label>优先级
              <input class="proposal-priority" type="number" min="0" max="100" step="any"
                :value="item.priority" :disabled="!item.accepted"
                :placeholder="String(taskIndex.get(item.task_id ?? 0)?.priority ?? '默认')"
                @input="item.priority = ($event.target as HTMLInputElement).value === '' ? null : ($event.target as HTMLInputElement).valueAsNumber" />
            </label>
            <span v-if="item.due_at !== undefined">{{ item.due_at ? '截止 ' + new Date(item.due_at).toLocaleString('zh-CN') : '清除截止时间' }}</span>
            <span v-if="item.recurrence" class="rec-tag">↻ {{ recurrenceLabel(item.recurrence) }}</span>
          </div>
          <p v-for="line in describeLinks(item)" :key="line" class="proposal-links">{{ line }}</p>
          <p v-if="item.description" class="proposal-desc">{{ item.description }}</p>
          </template>
          <p v-if="item.reason" class="task-note"><strong>Agent</strong> {{ item.reason }}</p>
        </article>
        <BatchPreview v-if="preview" :preview="preview" :tasks="taskIndex" :busy="submitting" @more="sendToAgent('submitted')" />
      </fieldset>

      <!-- Board & Pick modes -->
      <template v-else>
        <!-- Filter bar -->
        <div class="filter-bar">
          <div class="filter-pills">
            <button
              type="button"
              class="pill"
              :class="{ active: quadrantFilter === 'all' }"
              @click="quadrantFilter = 'all'"
            >
              全部 {{ counts.pending }}
            </button>
            <button
              v-for="q in QUADRANTS"
              :key="q"
              type="button"
              class="pill"
              :class="[`q${q}`, { active: quadrantFilter === q }]"
              @click="quadrantFilter = q"
            >
              Q{{ q }} {{ counts.byQ[q] }}
            </button>
            <button
              v-if="counts.overdue > 0"
              type="button"
              class="pill overdue"
              :class="{ active: quadrantFilter === 'overdue' }"
              @click="quadrantFilter = 'overdue'"
            >
              逾期 {{ counts.overdue }}
            </button>
          </div>
          <div class="search-row">
            <input
              v-model="searchQuery"
              type="search"
              class="search-input"
              placeholder="搜索任务或 #编号…"
            />
            <label class="done-toggle">
              <input v-model="showDone" type="checkbox" />
              <span>已完成</span>
            </label>
          </div>
          <div v-if="activeTab === 'pick'" class="pick-helpers">
            <button type="button" class="link-btn" @click="selectPreset('visible')">选当前全部</button>
            <button type="button" class="link-btn" @click="selectPreset('q1')">只选 Q1</button>
            <button type="button" class="link-btn" @click="selectPreset('overdue')">只选逾期</button>
            <button type="button" class="link-btn" @click="selectPreset('clear')">清空选择</button>
          </div>
        </div>

        <div v-if="loading" class="empty-state">加载中...</div>

        <!-- 2x2 compact grid layout -->
        <div v-else-if="activeTab === 'board' && boardLayout === 'grid'" class="mini-grid">
          <section v-for="q in QUADRANTS" :key="q" class="mini-quad" :class="`q${q}`">
            <header class="mini-quad-head">
              <span class="q-dot" :style="{ background: QUADRANT_META[q].color }"></span>
              <span class="q-label">Q{{ q }} {{ QUADRANT_META[q].subtitle }}</span>
              <span class="q-num">{{ groupedByQuadrant[q].length }}</span>
            </header>
            <div class="mini-quad-list">
              <div v-if="!groupedByQuadrant[q].length" class="mini-empty">无待办</div>
              <div
                v-for="task in groupedByQuadrant[q]"
                :key="task.id"
                class="mini-grid-item"
                :class="{ done: task.done }"
              >
                <input
                  type="checkbox"
                  :disabled="!canEditBoard"
                  :checked="task.done"
                  @change="toggleDone(task)"
                />
                <span class="mini-grid-title" :title="task.description || task.title">#{{ taskNumber(task) }} {{ task.title }}</span>
              </div>
            </div>
          </section>
        </div>

        <!-- Compact list layout (board or pick) -->
        <div v-else class="task-list">
          <div v-if="!filteredTasks.length" class="empty-state">当前筛选下没有任务</div>
          <article
            v-for="(task, index) in filteredTasks"
            :key="task.id"
            class="mini-card"
            :class="{
              done: task.done,
              selected: activeTab === 'pick' && selectedIds.has(task.id),
            }"
            @click="activeTab === 'pick' ? toggleSelect(task.id) : undefined"
          >
            <div class="card-left">
              <input
                v-if="activeTab === 'pick'"
                type="checkbox"
                :checked="selectedIds.has(task.id)"
                @click.stop
                @change="toggleSelect(task.id)"
              />
              <input
                v-else-if="!focus && canEditBoard"
                type="checkbox"
                :checked="task.done"
                title="切换完成状态"
                @change="toggleDone(task)"
              />
              <span v-else class="rank">{{ index + 1 }}</span>
            </div>

            <div class="card-main">
              <div class="card-title-row">
                <span class="q-tag" :class="`q${task.quadrant}`">Q{{ task.quadrant }}</span>
                <span class="card-title">{{ task.title }}</span>
              </div>
              <p v-if="payload.task_notes[task.id]" class="task-note"><strong>Agent</strong> {{ payload.task_notes[task.id] }}</p>
              <details v-if="task.description && payload.task_notes[task.id]">
                <summary>任务原文</summary>
                <p class="card-desc">{{ task.description }}</p>
              </details>
              <p v-else-if="task.description" class="card-desc">{{ task.description }}</p>
              <div class="card-meta">
                <span>#{{ taskNumber(task) }}</span>
                <span>优先级 {{ Math.round(task.priority) }}</span>
                <span v-if="task.plan?.parent_id">父任务 #{{ parentNumber(task) }}</span>
                <span v-if="task.plan?.blocked_outside_scope" class="waiting">范围外有阻塞</span>
                <span v-if="task.plan?.blocked_by_ids.length" class="waiting">等待 #{{ task.plan.blocked_by_ids.map(number).join('、#') }}</span>
                <span
                  v-if="task.due_at !== null"
                  class="due-tag"
                  :class="task.done ? 'later' : dueState(task.due_at, clockNow)"
                >
                  {{ dueLabel(task.due_at, clockNow) }}
                </span>
                <span v-if="task.recurrence" class="rec-tag" :title="`重复：${recurrenceLabel(task.recurrence)}`">
                  ↻ {{ recurrenceLabel(task.recurrence) }}
                </span>
              </div>
            </div>

            <div v-if="canEditBoard && activeTab === 'board' && !focus" class="card-q-switch" @click.stop>
              <button
                v-for="q in QUADRANTS"
                :key="q"
                type="button"
                class="q-dot-btn"
                :class="[`q${q}`, { active: task.quadrant === q }]"
                :title="`移至 Q${q}（${QUADRANT_META[q].name}）`"
                @click="moveQuadrant(task, q)"
              >
                {{ q }}
              </button>
            </div>
          </article>
        </div>
      </template>
    </main>

    <!-- Feedback banners -->
    <div v-if="errorMsg" class="feedback error">{{ errorMsg }}</div>
    <div v-else-if="statusMsg" class="feedback ok">{{ statusMsg }}</div>

    <!-- Bottom Agent interaction dock -->
    <footer class="agent-dock">
      <textarea
        v-model="agentNote"
        rows="2"
        class="note-input"
        :placeholder="
          activeTab === 'review'
            ? '给 Agent 的补充说明（可选）'
            : '输入给 Agent 的指令或反馈（Ctrl+Enter 发送）'
        "
        @keydown="onNoteKeydown"
      />
      <div class="dock-actions">
        <button
          type="button"
          class="btn btn-ghost btn-sm"
          title="将当前/选中任务复制为 Markdown 上下文"
          @click="copyContextForAgent"
        >
          复制给 Agent
        </button>

        <div class="dock-right">
          <button
            v-if="payload.waiting || activeTab === 'review'"
            type="button"
            class="btn btn-ghost btn-sm"
            :disabled="submitting"
            @click="sendToAgent('cancelled')"
          >
            取消
          </button>
          <button
            v-if="activeTab === 'review' && proposals.length > 0"
            type="button"
            class="btn btn-primary btn-sm"
            :disabled="submitting || !!missingRef || truncated"
            @click="sendToAgent('submitted')"
          >
            {{ !acceptedProposals.length ? '全部跳过并回复' : truncated ? '请先查看剩余影响' : preview ? '确认应用 (' + acceptedProposals.length + ') 并回复' : '预演变更 (' + acceptedProposals.length + ')' }}
          </button>
          <button
            v-else
            type="button"
            class="btn btn-primary btn-sm"
            :disabled="submitting"
            @click="sendToAgent(payload.waiting || activeTab === 'pick' ? 'submitted' : 'message')"
          >
            {{ selectedTasks.length ? `发送给 Agent (${selectedTasks.length})` : "回复 Agent" }}
          </button>
        </div>
      </div>
    </footer>
  </div>
</template>

<style scoped>
.access-info { margin: 0; padding: 6px 14px; color: var(--text-secondary); max-height: 56px; overflow: auto; font-size: 12px; overflow-wrap: anywhere; flex-shrink: 0; }
.similar { margin-top:8px; padding:10px; background:var(--surface-2); border-radius:8px; font-size:12px; overflow-wrap:anywhere; }
.similar summary { color:var(--primary); cursor:pointer; }
.similar > div { padding:6px 0; border-bottom:1px solid var(--border); }
.similar p { margin:4px 0; }
.similar .link-btn { padding:6px 0; }
fieldset.review-panel { border: 0; min-width: 0; padding: 0; margin: 0; }
.popup-shell {
  height: 100%;
  display: flex;
  flex-direction: column;
  background: var(--bg);
  color: var(--text);
  font-size: 13px;
}

.popup-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 10px 12px;
  background: var(--surface);
  border-bottom: 1px solid var(--border-light);
}

.popup-brand {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.mini-logo {
  width: 26px;
  height: 26px;
  border-radius: 7px;
  background: var(--surface-2);
  display: flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
}

.title-wrap {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.popup-title {
  font-size: 13.5px;
  font-weight: 600;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.stat-pill {
  font-size: 11px;
  color: var(--text-muted);
}

.waiting-pill {
  display: inline-block;
  width: fit-content;
  font-size: 10.5px;
  font-weight: 600;
  color: var(--primary);
  background: var(--primary-light);
  padding: 1px 6px;
  border-radius: 999px;
}

.header-actions {
  display: flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
}

.mini-icon-btn {
  padding: 4px 8px;
  border-radius: 6px;
  font-size: 11.5px;
  color: var(--text-secondary);
  background: var(--surface-2);
}

.mini-icon-btn:hover {
  color: var(--text);
  background: var(--border-light);
}

.mini-icon-btn.active {
  color: var(--primary);
  background: var(--primary-light);
  font-weight: 600;
}

.mini-icon-btn.close-btn {
  padding: 4px 7px;
}

.agent-banner {
  max-height: 24vh;
  overflow: auto;
  flex-shrink: 0;
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 8px 12px;
  background: var(--primary-light);
  border-bottom: 1px solid var(--border-light);
}

.agent-badge {
  font-size: 10.5px;
  font-weight: 700;
  color: #fff;
  background: var(--primary);
  padding: 1px 6px;
  border-radius: 999px;
  flex-shrink: 0;
  margin-top: 1px;
}

.agent-msg {
  font-size: 12.5px;
  line-height: 1.45;
  color: var(--text);
  white-space: pre-wrap;
  word-break: break-word;
}

.mode-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 8px 12px;
  background: var(--surface);
  border-bottom: 1px solid var(--border-light);
}

.tab-group {
  display: flex;
  gap: 4px;
  background: var(--surface-2);
  padding: 2px;
  border-radius: 8px;
}

.tab-btn {
  padding: 4px 10px;
  border-radius: 6px;
  font-size: 12px;
  color: var(--text-secondary);
  display: inline-flex;
  align-items: center;
  gap: 5px;
}

.tab-btn.active {
  background: var(--surface);
  color: var(--primary);
  font-weight: 600;
  box-shadow: var(--shadow-xs);
}

.badge {
  font-size: 10.5px;
  padding: 0 5px;
  border-radius: 999px;
  background: var(--primary-light);
  color: var(--primary);
}

.bar-right {
  display: flex;
  gap: 4px;
}

.tiny-btn {
  padding: 4px 8px;
  border-radius: 6px;
  font-size: 11.5px;
  background: var(--surface-2);
  color: var(--text-secondary);
}

.tiny-btn.active,
.tiny-btn.primary {
  background: var(--primary-light);
  color: var(--primary);
  font-weight: 600;
}

.quick-add {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 8px 12px;
  background: var(--surface);
  border-bottom: 1px solid var(--border-light);
}

.quick-input,
.search-input,
.proposal-title-input,
.note-input {
  width: 100%;
  border: 1px solid var(--border);
  border-radius: 7px;
  background: var(--surface-2);
  color: var(--text);
  padding: 6px 9px;
  font-size: 12.5px;
  font-family: inherit;
}

.quick-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.q-picker {
  display: flex;
  gap: 4px;
}

.q-chip {
  padding: 2px 7px;
  border-radius: 6px;
  font-size: 11px;
  font-weight: 600;
  border: 1px solid var(--border);
  color: var(--text-secondary);
  background: var(--surface);
}

.q-chip.q1.active { border-color: var(--q1); color: var(--q1); background: var(--q1-light); }
.q-chip.q2.active { border-color: var(--q2); color: var(--q2); background: var(--q2-light); }
.q-chip.q3.active { border-color: var(--q3); color: var(--q3); background: var(--q3-light); }
.q-chip.q4.active { border-color: var(--q4); color: var(--q4); background: var(--q4-light); }

.popup-body {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 10px 12px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.filter-bar {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.filter-pills {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
}

.pill {
  padding: 3px 8px;
  border-radius: 999px;
  font-size: 11.5px;
  background: var(--surface);
  border: 1px solid var(--border);
  color: var(--text-secondary);
}

.pill.active {
  background: var(--primary-light);
  border-color: var(--primary);
  color: var(--primary);
  font-weight: 600;
}

.pill.overdue {
  color: var(--danger);
  border-color: var(--q1-border);
}

.pill.overdue.active {
  background: var(--danger-light);
  border-color: var(--danger);
  color: var(--danger);
}

.search-row {
  display: flex;
  align-items: center;
  gap: 8px;
}

.done-toggle {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 11.5px;
  color: var(--text-secondary);
  white-space: nowrap;
}

.pick-helpers {
  display: flex;
  gap: 10px;
  flex-wrap: wrap;
}

.link-btn {
  font-size: 11.5px;
  color: var(--primary);
  background: transparent;
  padding: 0;
}

.link-btn:hover {
  text-decoration: underline;
}

.task-list,
.review-panel {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.review-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.hint {
  font-size: 11.5px;
  color: var(--text-muted);
}

.inline-actions {
  display: flex;
  gap: 8px;
}

.proposal-card {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 9px;
  padding: 8px 10px;
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.proposal-card.muted {
  opacity: 0.55;
}

.proposal-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}

.check-wrap {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}

.action-tag {
  font-size: 11px;
  font-weight: 600;
  padding: 1px 6px;
  border-radius: 5px;
  background: var(--primary-light);
  color: var(--primary);
}

.action-tag.act-complete { background: var(--success-light); color: var(--success); }
.action-tag.act-delete { background: var(--danger-light); color: var(--danger); }
.action-tag.act-move { background: var(--warning-light); color: var(--warning); }

.proposal-desc,
.task-note {
  font-size: 12px;
  line-height: 1.55;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  color: var(--text-secondary);
}

.task-note strong,
.rank {
  color: var(--primary);
  font-size: 11px;
}

.rank {
  font-variant-numeric: tabular-nums;
  font-weight: 600;
}

.card-main summary {
  color: var(--text-muted);
  font-size: 11.5px;
  cursor: pointer;
}

.mini-card {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 8px 10px;
  border-radius: 9px;
  background: var(--surface);
  border: 1px solid var(--border-light);
  transition: border-color var(--dur-fast) var(--ease);
}

.mini-card.selected {
  border-color: var(--primary);
  background: var(--primary-light);
}

.mini-card.done .card-title {
  text-decoration: line-through;
  color: var(--text-muted);
}

.card-left {
  padding-top: 2px;
}

.card-main {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 3px;
}

.card-title-row {
  display: flex;
  align-items: center;
  gap: 6px;
}

.q-tag {
  font-size: 10.5px;
  font-weight: 700;
  padding: 0 5px;
  border-radius: 4px;
  flex-shrink: 0;
}

.q-tag.q1 { background: var(--q1-light); color: var(--q1); }
.q-tag.q2 { background: var(--q2-light); color: var(--q2); }
.q-tag.q3 { background: var(--q3-light); color: var(--q3); }
.q-tag.q4 { background: var(--q4-light); color: var(--q4); }

.card-title {
  font-size: 13px;
  font-weight: 500;
  word-break: break-word;
}

.card-desc {
  font-size: 11.5px;
  color: var(--text-secondary);
  line-height: 1.35;
  word-break: break-word;
}

.card-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  font-size: 11px;
  color: var(--text-muted);
}

.due-tag.overdue { color: var(--danger); font-weight: 600; }
.due-tag.soon { color: var(--warning); font-weight: 600; }
.rec-tag { color: var(--primary); font-weight: 500; }
.proposal-meta { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; font-size: 11.5px; color: var(--text-secondary); }
.proposal-priority { padding: 2px 4px; width: 65px; font-size: 12px; }
.proposal-links, .missing-ref { font-size: 12px; color: var(--primary); overflow-wrap: anywhere; }
.missing-ref, .waiting { color: var(--warning); }
.ref-label { font-size: 11px; color: var(--text-secondary); overflow-wrap: anywhere; }
.check-wrap { min-width: 0; }

.card-q-switch {
  display: flex;
  gap: 2px;
  flex-shrink: 0;
}

.q-dot-btn {
  width: 20px;
  height: 20px;
  border-radius: 5px;
  font-size: 10.5px;
  font-weight: 600;
  background: var(--surface-2);
  color: var(--text-muted);
}

.q-dot-btn.q1.active { background: var(--q1); color: #fff; }
.q-dot-btn.q2.active { background: var(--q2); color: #fff; }
.q-dot-btn.q3.active { background: var(--q3); color: #fff; }
.q-dot-btn.q4.active { background: var(--q4); color: #fff; }

.mini-grid {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 8px;
  flex: 1;
  min-height: 0;
}

.mini-quad {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 9px;
  display: flex;
  flex-direction: column;
  min-height: 140px;
  overflow: hidden;
}

.mini-quad-head {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 6px 8px;
  background: var(--surface-2);
  border-bottom: 1px solid var(--border-light);
  font-size: 11.5px;
  font-weight: 600;
}

.q-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
}

.q-num {
  margin-left: auto;
  color: var(--text-muted);
  font-size: 11px;
}

.mini-quad-list {
  padding: 6px 8px;
  display: flex;
  flex-direction: column;
  gap: 5px;
  overflow-y: auto;
}

.mini-grid-item {
  display: flex;
  align-items: flex-start;
  gap: 5px;
  font-size: 12px;
  line-height: 1.3;
}

.mini-grid-item.done .mini-grid-title {
  text-decoration: line-through;
  color: var(--text-muted);
}

.mini-empty,
.empty-state {
  text-align: center;
  color: var(--text-muted);
  padding: 20px 8px;
  font-size: 12px;
}

.feedback {
  padding: 6px 12px;
  font-size: 12px;
}

.feedback.ok {
  background: var(--success-light);
  color: var(--success);
}

.feedback.error {
  background: var(--danger-light);
  color: var(--danger);
}

.agent-dock {
  padding: 8px 12px 10px;
  background: var(--surface);
  border-top: 1px solid var(--border-light);
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.note-input {
  resize: none;
  line-height: 1.4;
}

.dock-actions {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.dock-right {
  display: flex;
  align-items: center;
  gap: 6px;
}
</style>
