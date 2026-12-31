<script setup lang="ts">
import { ref, onMounted, onUnmounted, computed, defineAsyncComponent } from "vue";
import { invoke } from "@tauri-apps/api/core";
import QuadrantBoard from "./components/QuadrantBoard.vue";
const TaskWizard = defineAsyncComponent(() => import("./components/TaskWizard.vue"));
const GroupPanel = defineAsyncComponent(() => import("./components/GroupPanel.vue"));
const StatsPanel = defineAsyncComponent(() => import("./components/StatsPanel.vue"));
const SettingsDialog = defineAsyncComponent(() => import("./components/SettingsDialog.vue"));
const UpdateNoticeModal = defineAsyncComponent(() => import("./components/UpdateNoticeModal.vue"));
const BoardFilterBar = defineAsyncComponent(() => import("./components/BoardFilterBar.vue"));
const DailyTriageModal = defineAsyncComponent(() => import("./components/DailyTriageModal.vue"));
const QuickCaptureModal = defineAsyncComponent(() => import("./components/QuickCaptureModal.vue"));
const BatchActionBar = defineAsyncComponent(() => import("./components/BatchActionBar.vue"));
const ToastHost = defineAsyncComponent(() => import("./components/ToastHost.vue"));
import { useTasks } from "./composables/useTasks";
import { useToast } from "./composables/useToast";
import { usePlatform } from "./composables/usePlatform";
import { useAppEvent } from "./composables/useAppEvent";
import type { Quadrant, Task, UpdateInfo } from "./types";
import type { TaskGroup } from "./taskWorkspace";

const { tasks, loadTasks, loadSettings, loading, applyTheme, settings } = useTasks();
const { toasts, show, showError } = useToast();
const toastMounted = ref(false);
let remoteRefreshPending = false;
function refreshRemoteTasks() {
  remoteRefreshPending = true;
  if (document.hidden) return;
  remoteRefreshPending = false;
  void loadTasks({ quiet: true }).catch((err) => showError("读取任务失败", err));
}
function onVisibilityChange() {
  if (!document.hidden && remoteRefreshPending) refreshRemoteTasks();
}
useAppEvent("tasks-changed", refreshRemoteTasks);
useAppEvent("webdav-status-changed", () => {
  void loadSettings().catch((err) => showError("读取同步状态失败", err));
});
useAppEvent("open-quick-capture", () => {
  showQuickCapture.value = true;
});
// The floating ball is a desktop window arrangement; phones have no second window.
const { isMobile } = usePlatform();

const view = ref<"board" | "stats" | "groups">("board");
const showWizard = ref(false);
const showQuickCapture = ref(false);
const showSettings = ref(false);
const showTriage = ref(false);
const showFilter = ref(false);
const boardGroup = ref<TaskGroup>();
const creationGroup = computed(() => view.value === "board" && showFilter.value ? boardGroup.value : undefined);
const filterFn = ref<((task: Task) => boolean) | null>(null);
const filterBar = ref<{ focusInput: () => void } | null>(null);
const boardRef = ref<{ openInlineAdd: (q: Quadrant) => void } | null>(null);
const selectedIds = ref<Set<number>>(new Set());
const pendingUpdate = ref<UpdateInfo | null>(null);
// Only the very first load shows the skeleton; later reloads keep the board on screen.
const showSkeleton = computed(() => loading.value && !tasks.value.length);
// Only surface the Daily Triage pill when overdue or <=48h due items actually exist.
const urgentCount = computed(() => {
  const cutoff = Date.now() + 48 * 3_600_000;
  let n = 0;
  for (const t of tasks.value) {
    if (!t.done && t.status !== "canceled" && t.due_at != null && t.due_at <= cutoff) n++;
  }
  return n;
});

function toggleSelect(id: number) {
  const next = new Set(selectedIds.value);
  if (next.has(id)) next.delete(id);
  else next.add(id);
  selectedIds.value = next;
}

function selectMatched(ids: number[]) {
  selectedIds.value = new Set(ids);
}

function clearSelection() {
  if (selectedIds.value.size) selectedIds.value = new Set();
}

function openSettingsFromWizard() {
  showWizard.value = false;
  showSettings.value = true;
}

function showGroupBoard(group: TaskGroup) {
  clearSelection();
  boardGroup.value = group;
  filterFn.value = t => t.group_id === group.uid;
  showFilter.value = true;
  view.value = "board";
}

function closeFilter() {
  showFilter.value = false;
  filterFn.value = null;
  boardGroup.value = undefined;
}

function toggleFilter() {
  if (view.value === "board" && showFilter.value) {
    closeFilter();
  } else {
    view.value = "board";
    showFilter.value = true;
  }
}

function isTypingOrCard(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return Boolean(target.closest("input, textarea, select, [contenteditable='true'], [data-task-id]"));
}

function onGlobalKeyDown(e: KeyboardEvent) {
  if (e.isComposing) return;
  const key = e.key.toLowerCase();
  const anyModal = showWizard.value || showQuickCapture.value || showSettings.value || showTriage.value || !!pendingUpdate.value;
  if (e.key === "Escape" && (anyModal || selectedIds.value.size)) {
    e.preventDefault();
    showWizard.value = false;
    showQuickCapture.value = false;
    showSettings.value = false;
    showTriage.value = false;
    pendingUpdate.value = null;
    clearSelection();
  } else if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.code === "Space" || (e.altKey && !e.ctrlKey && !e.metaKey && key === "q")) {
    e.preventDefault();
    if (!showSettings.value) showQuickCapture.value = true;
  } else if ((e.ctrlKey || e.metaKey) && !e.altKey && key === "n") {
    e.preventDefault();
    if (!showSettings.value) showWizard.value = true;
  } else if ((e.ctrlKey || e.metaKey) && !e.altKey && key === "k") {
    e.preventDefault();
    if (view.value !== "board") view.value = "board";
    if (showFilter.value) filterBar.value?.focusInput();
    else showFilter.value = true;
  } else if (!e.ctrlKey && !e.metaKey && !e.altKey && !anyModal && view.value === "board" && !isTypingOrCard(e.target)) {
    if (key === "1" || key === "2" || key === "3" || key === "4") {
      e.preventDefault();
      boardRef.value?.openInlineAdd(Number(key) as Quadrant);
    } else if (key === "/") {
      e.preventDefault();
      if (showFilter.value) filterBar.value?.focusInput();
      else showFilter.value = true;
    }
  }
}

onUnmounted(() => {
  window.removeEventListener("keydown", onGlobalKeyDown);
  document.removeEventListener("visibilitychange", onVisibilityChange);
});

async function invokeUi(cmd: string, errTitle: string, args?: Record<string, unknown>) {
  try {
    await invoke(cmd, args);
  } catch (err) {
    showError(errTitle, err);
  }
}

async function retryIfStateStarting<T>(fn: () => Promise<T>): Promise<T> {
  for (let i = 0; ; i++) {
    try {
      return await fn();
    } catch (err) {
      if (i >= 8 || !String(err).toLowerCase().includes("state not managed")) throw err;
      await new Promise((r) => setTimeout(r, 80));
    }
  }
}

onMounted(async () => {
  window.addEventListener("keydown", onGlobalKeyDown);
  document.addEventListener("visibilitychange", onVisibilityChange);
  // Both loads are independent: one failing still applies the theme and reports its own reason.
  const [tasksResult, settingsResult] = await Promise.allSettled([
    retryIfStateStarting(() => loadTasks()),
    retryIfStateStarting(() => loadSettings()),
  ]);
  if (settingsResult.status === "fulfilled") applyTheme(settings.value.theme || "light");
  if (tasksResult.status === "rejected") showError("读取任务失败", tasksResult.reason);
  if (settingsResult.status === "rejected") showError("读取设置失败", settingsResult.reason);
  // Read cached update check from previous run (no network blocking on startup).
  void invoke<UpdateInfo | null>("get_pending_update")
    .then((info) => {
      if (info && info.has_update) pendingUpdate.value = info;
    })
    .catch(() => {});
  // Gentle daily triage prompt on first open of the day (lazy-loaded).
  if (tasksResult.status === "fulfilled" && settings.value.daily_triage_prompt !== false) {
    void import("./triage").then(({ shouldPromptDailyTriage, markDailyTriagePrompted }) => {
      const b = shouldPromptDailyTriage(tasks.value, true);
      if (!b) return;
      markDailyTriagePrompted();
      show(`今日有 ${b.totalActionable} 项临近截止或逾期任务`, {
        action: { label: "今日聚焦", run: () => { showTriage.value = true; } },
      });
    }).catch(() => {});
  }
});
</script>

<template>
  <!-- Main window -->
  <div class="app">
    <!-- Title bar -->
    <header class="titlebar">
      <div class="brand">
        <div class="logo-box">
          <svg width="20" height="20" viewBox="0 0 20 20" fill="none">
            <rect x="1" y="1" width="8" height="8" rx="1.5" fill="var(--q1)" opacity="0.9"/>
            <rect x="11" y="1" width="8" height="8" rx="1.5" fill="var(--q2)" opacity="0.9"/>
            <rect x="1" y="11" width="8" height="8" rx="1.5" fill="var(--q3)" opacity="0.9"/>
            <rect x="11" y="11" width="8" height="8" rx="1.5" fill="var(--q4)" opacity="0.9"/>
          </svg>
        </div>
        <span class="brand-name">四象限任务管理器</span>
      </div>
      <nav class="nav">
        <button
          class="nav-btn"
          :class="{ active: view === 'board' }"
          @click="view = 'board'"
        >
          看板
        </button>
        <button class="nav-btn" :class="{ active: view === 'groups' }" @click="view = 'groups'">任务组</button>
        <button
          class="nav-btn"
          :class="{ active: view === 'stats' }"
          @click="view = 'stats'"
        >
          统计
        </button>
      </nav>
      <div class="actions">
        <button
          v-if="urgentCount > 0"
          class="triage-pill"
          title="查看逾期或 48 小时内临期任务"
          @click="showTriage = true"
        >
          <span class="triage-dot"></span>聚焦 {{ urgentCount }}
        </button>
        <button class="icon-btn" :class="{ active: showFilter }" @click="toggleFilter" title="搜索与过滤（/ 或 Ctrl+K）">
          <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round">
            <circle cx="7" cy="7" r="4.8"/>
            <path d="M10.8 10.8L14 14"/>
          </svg>
        </button>
        <button v-if="!isMobile" class="icon-btn" @click="invokeUi('open_agent_popup', '无法打开 Agent 迷你窗', { payload: null })" title="打开 Agent 迷你窗">
          <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5">
            <rect x="2" y="2.5" width="12" height="11" rx="2"/>
            <path d="M5.5 6.5h5M5.5 9.5h3"/>
          </svg>
        </button>
        <button v-if="!isMobile" class="icon-btn" @click="invokeUi('minimize_to_ball', '无法切换到悬浮球')" title="转为悬浮球">
          <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5">
            <circle cx="8" cy="8" r="6"/>
            <circle cx="8" cy="8" r="2.5"/>
          </svg>
        </button>
        <button class="icon-btn" @click="showSettings = true" title="设置">
          <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5">
            <circle cx="8" cy="8" r="2.5"/>
            <path d="M8 1v2M8 13v2M1 8h2M13 8h2M2.8 2.8l1.4 1.4M11.8 11.8l1.4 1.4M2.8 13.2l1.4-1.4M11.8 4.2l1.4-1.4"/>
          </svg>
        </button>
        <button class="btn btn-primary btn-sm" title="AI 辅助建卡（Ctrl+N）· 也可直接点象限或按 1–4 速记" @click="showWizard = true">
          <span class="plus">+</span> 新建
        </button>
      </div>
    </header>

    <!-- Quick search & filter bar -->
    <BoardFilterBar
      v-if="showFilter && view === 'board'"
      ref="filterBar"
      v-model:group="boardGroup"
      @change="filterFn = $event"
      @select-matched="selectMatched"
      @close="closeFilter"
    />

    <!-- Content -->
    <main class="content">
      <!-- Loading skeleton -->
      <div v-if="showSkeleton" class="loading-wrap">
        <div v-for="i in 4" :key="i" class="skeleton-col">
          <div class="skeleton" style="height: 28px; margin-bottom: 12px;"></div>
          <div v-for="j in 3" :key="j" class="skeleton" style="height: 60px; margin-bottom: 8px;"></div>
        </div>
      </div>

      <transition v-else name="view-fade" mode="out-in">
        <QuadrantBoard
          v-if="view === 'board'"
          ref="boardRef"
          key="board"
          :filter-fn="filterFn"
          :group="creationGroup"
          :selected-ids="selectedIds"
          @new-task="showWizard = true"
          @toggle-select="toggleSelect"
        />
        <GroupPanel v-else-if="view === 'groups'" key="groups" :initial-group="boardGroup" @board="showGroupBoard" />
        <StatsPanel v-else key="stats" />
      </transition>
    </main>

    <!-- Modals -->
    <BatchActionBar v-if="selectedIds.size > 0 && view === 'board'" :selected-ids="[...selectedIds]" @clear="clearSelection" />
    <QuickCaptureModal
      v-if="showQuickCapture"
      :group="creationGroup"
      @close="showQuickCapture = false"
      @open-wizard="showQuickCapture = false; showWizard = true"
    />
    <TaskWizard v-if="showWizard" :group="creationGroup" @close="showWizard = false" @open-settings="openSettingsFromWizard" />
    <SettingsDialog v-if="showSettings" @close="showSettings = false" />
    <DailyTriageModal v-if="showTriage" @close="showTriage = false" />
    <UpdateNoticeModal v-if="pendingUpdate" :update="pendingUpdate" @close="pendingUpdate = null" />
    <ToastHost v-if="toastMounted || toasts.length" @vue:mounted="toastMounted = true" />
  </div>
</template>

<style scoped>
.app {
  height: 100%;
  display: flex;
  flex-direction: column;
}.titlebar {
  display: flex;
  align-items: center;
  gap: 16px;
  padding: 0 16px;
  height: 54px;
  background: var(--surface);
  border-bottom: 1px solid var(--border-light);
  z-index: 10;
  position: relative;
}
.brand {
  display: flex;
  align-items: center;
  gap: 10px;
}
.logo-box {
  width: 28px;
  height: 28px;
  display: flex;
  align-items: center;
  justify-content: center;
  background: var(--surface-2);
  border-radius: 8px;
}
.brand-name {
  font-weight: 600;
  font-size: 14.5px;
  letter-spacing: 0.2px;
}
.nav {
  display: flex;
  gap: 2px;
  margin-left: 8px;
  background: var(--surface-2);
  padding: 3px;
  border-radius: 8px;
}
.nav-btn {
  padding: 5px 16px;
  border-radius: 6px;
  font-size: 13px;
  color: var(--text-muted);
  transition: all var(--dur-fast) var(--ease);
}
.nav-btn:hover {
  color: var(--text);
}
.nav-btn.active {
  background: var(--surface);
  color: var(--primary);
  font-weight: 600;
  box-shadow: var(--shadow-xs);
}
.actions {
  margin-left: auto;
  display: flex;
  align-items: center;
  gap: 6px;
}
.triage-pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 4px 10px;
  border-radius: 999px;
  font-size: 12px;
  font-weight: 600;
  color: var(--q1);
  background: var(--q1-light);
}
.triage-pill:hover { filter: brightness(0.96); }
.triage-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--q1);
}
.icon-btn {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 32px;
  height: 32px;
  border-radius: var(--radius-sm);
  color: var(--text-muted);
}
.icon-btn:hover {
  background: var(--surface-2);
  color: var(--text);
}
.icon-btn.active {
  background: var(--primary-light);
  color: var(--primary);
}
.plus {
  font-size: 16px;
  line-height: 1;
  margin-top: -1px;
}
.content {
  flex: 1;
  overflow: hidden;
  display: flex;
  flex-direction: column;
  position: relative;
}

/* View transition */
.view-fade-enter-active,
.view-fade-leave-active {
  transition: opacity var(--dur) var(--ease), transform var(--dur) var(--ease);
}
.view-fade-enter-from {
  opacity: 0;
  transform: translateY(8px);
}
.view-fade-leave-to {
  opacity: 0;
  transform: translateY(-8px);
}

/* Loading */
.loading-wrap {
  flex: 1;
  display: grid;
  grid-template-columns: 1fr 1fr;
  grid-template-rows: 1fr 1fr;
  gap: 12px;
  padding: 16px;
}
.skeleton-col {
  padding: 12px;
}
@media (max-width: 830px) {
  .titlebar { padding: 0 8px; gap: 6px; }
  .brand-name { display: none; }
  .nav { margin: 0; }
  .nav-btn { padding: 5px 9px; white-space: nowrap; }
}
@media (max-width: 600px) {
  .titlebar { flex-wrap: wrap; height: auto; padding: 6px 8px; }
  .actions { gap: 2px; }
  .brand { display: none; }
  .nav-btn { padding: 5px 7px; }
}
</style>
