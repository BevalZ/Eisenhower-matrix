import { ref, computed } from "vue";
import { invoke } from "@tauri-apps/api/core";
import { createRefreshQueue } from "../refreshQueue";
import { applyTaskDelta, type TaskCursor, type TaskDelta } from "../taskDelta";
import type { Task, Settings, Quadrant } from "../types";
import { compareTasks, type TaskMove } from "../ordering";
import { useToast } from "./useToast";

import { confirmCompletion, onBoard } from "../taskWorkspace";

const toast = useToast();

const tasks = ref<Task[]>([]);
const loading = ref(true);
const tasksLoaded = ref(false);
const settings = ref<Settings>({ api_key_configured: false, theme: "light", webdav_configured: false });
const taskIndex = computed(() => {
  const index = new Map<number, Task>();
  for (const task of tasks.value) index.set(task.id, task);
  return index;
});

// Incremental reads: the board asks for what changed since the last answer instead of the
// whole table. Refreshes after a bulk command drop the cursor and take a full snapshot again,
// and every so often one is taken anyway, so a missed delta can never stick.
const FULL_RESYNC_EVERY = 20;
let cursor: TaskCursor | null = null;
let deltasSinceFull = 0;

function invalidateTaskCache() {
  cursor = null;
  deltasSinceFull = 0;
}

function applyTasks(delta: TaskDelta) {
  const needsIndex = !delta.full && (delta.tasks.length || delta.removed.length);
  tasks.value = applyTaskDelta(tasks.value, delta, needsIndex ? taskIndex.value : undefined);
  cursor = { generation: delta.generation, watermark: delta.watermark };
  deltasSinceFull = delta.full ? 0 : deltasSinceFull + 1;
  tasksLoaded.value = true;
}

const refresh = createRefreshQueue(
  () => {
    const resume = deltasSinceFull >= FULL_RESYNC_EVERY ? null : cursor;
    return invoke<TaskDelta>("get_tasks_delta", {
      generation: resume?.generation ?? null,
      watermark: resume?.watermark ?? null,
    });
  },
  applyTasks,
);
let loadingRequests = 0;

async function loadTasks(options?: { quiet?: boolean }) {
  const quiet = options?.quiet ?? false;
  if (!quiet) { loadingRequests++; loading.value = true; }
  try {
    await refresh.request();
  } finally {
    if (!quiet) loading.value = --loadingRequests > 0;
  }
}

// Reads started before a write must not overwrite its optimistic update.
let pendingWrite: Promise<unknown> = Promise.resolve();
/** Bulk commands rewrite rows a delta cannot describe, so take a full snapshot instead. */
async function reloadTasksFully() {
  invalidateTaskCache();
  await loadTasks();
}

async function writeTasks<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  const release = refresh.pause();
  // Native commands run on worker threads; preserve the user's write order.
  const result = pendingWrite.then(() => invoke<T>(command, args));
  pendingWrite = result.catch(() => {});
  try {
    return await result;
  } finally {
    release();
  }
}

async function loadSettings() {
  settings.value = await invoke<Settings>("get_settings");
}

/** Completion and removal affect the direct neighbors on other cards. */
async function refreshPlans() {
  await loadTasks({ quiet: true }).catch((err) => toast.showError("刷新任务关系失败", err));
}

async function toggleTaskDone(id: number) {
  const task = taskIndex.value.get(id);
  if (!task) return;
  if (!task.done && !confirmCompletion(task)) return;
  const previousStatus = task.status;
  const prevDone = task.done;
  const prevCompleted = task.completed_at;
  task.done = !task.done;
  task.status = task.done ? "done" : "pending";
  task.completed_at = task.done ? Date.now() : null;
  try {
    const nextTask = await writeTasks<Task | null | undefined>("toggle_task_done", { id });
    if (nextTask && !taskIndex.value.has(nextTask.id)) {
      tasks.value = [...tasks.value, nextTask];
      toast.show(`已生成下一次「${shortTitle(nextTask.title)}」`);
    }
    if (task.plan || task.updated_at != null) await refreshPlans();
  } catch (err) {
    task.done = prevDone;
    task.status = previousStatus;
    task.completed_at = prevCompleted;
    toast.showError("更新任务失败", err);
  }
}

function shortTitle(title: string) {
  return title.length > 16 ? `${title.slice(0, 16)}…` : title;
}

async function deleteTask(id: number) {
  // Optimistic: remove locally, offer undo (deletion is a tombstone, so it can be restored)
  const idx = tasks.value.findIndex((t) => t.id === id);
  if (idx < 0) return;
  const [removed] = tasks.value.splice(idx, 1);
  try {
    await writeTasks("delete_task", { id });
    if (removed.plan || removed.done) await refreshPlans();
  } catch (err) {
    tasks.value.splice(Math.min(idx, tasks.value.length), 0, removed);
    toast.showError("删除失败", err);
    return;
  }
  toast.show(`已删除「${shortTitle(removed.title)}」`, {
    action: { label: "撤销", run: () => restoreTasks([id]) },
  });
}

async function restoreTasks(ids: number[]) {
  try {
    await writeTasks<number>("restore_tasks", { ids });
    invalidateTaskCache();
    await loadTasks({ quiet: true });
  } catch (err) {
    toast.showError("撤销失败", err);
  }
}

/**
 * Apply a drag/keyboard move. The local update happens synchronously so the board
 * re-renders in the same tick; all rows are saved in one transaction.
 */
async function reorderTasks(moves: TaskMove[]) {
  const changes = moves.flatMap((move) => {
    const task = taskIndex.value.get(move.id);
    return task ? [{ task, move, prevQuadrant: task.quadrant, prevPriority: task.priority }] : [];
  });
  if (!changes.length) return;
  for (const { task, move } of changes) {
    task.quadrant = move.quadrant;
    task.priority = move.priority;
  }
  try {
    await writeTasks("reorder_tasks", { moves: changes.map((c) => c.move) });
    // Drag release waits for this write. A queued refresh must wait for release.
    void refreshPlans();
  } catch (err) {
    for (const { task, prevQuadrant, prevPriority } of changes) {
      task.quadrant = prevQuadrant;
      task.priority = prevPriority;
    }
    toast.showError("移动失败，已恢复原位置", err);
    return;
  }
  const movedAcross = changes.filter((c) => c.prevQuadrant !== c.move.quadrant);
  if (movedAcross.length) {
    void import("./useTaskMutations").then(({ learnFromMove }) => {
      for (const { task, move, prevQuadrant } of movedAcross) learnFromMove(task, prevQuadrant, move.quadrant);
    });
  }
}

// Remote sync refreshes are deferred while a card is being dragged,
// otherwise a reload could swap the list out from under the pointer.
const holdRemoteRefresh = refresh.pause;

function applyTheme(theme: string) {
  document.documentElement.setAttribute("data-theme", theme);
  // main.ts reads this before mounting, so dark-theme users don't see a light flash on start.
  try {
    localStorage.setItem("theme", theme);
  } catch {
    /* storage unavailable */
  }
}

function sameListRef(a: Task[] | undefined, b: Task[]): boolean {
  if (!a || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/** Board order, bucketed per quadrant and sorted independently; unchanged quadrants retain their array identity. */
const byQuadrant = computed<Record<Quadrant, Task[]>>((prev) => {
  const buckets: Record<Quadrant, Task[]> = { 1: [], 2: [], 3: [], 4: [] };
  for (const task of tasks.value) if (onBoard(task)) buckets[task.quadrant].push(task);
  for (const q of [1, 2, 3, 4] as Quadrant[]) {
    buckets[q].sort(compareTasks);
    if (prev && sameListRef(prev[q], buckets[q])) buckets[q] = prev[q];
  }
  return buckets;
});

/** Read-only view of one quadrant in board order; never mutate the returned array. */
function tasksByQuadrant(q: Quadrant): Task[] {
  return byQuadrant.value[q];
}

export function useTasks() {
  return {
    tasks,
    taskIndex,
    tasksLoaded,
    loading,
    settings,
    loadTasks,
    reloadTasksFully,
    refreshPlans,
    loadSettings,
    toggleTaskDone,
    deleteTask,
    writeTasks,
    restoreTasks,
    reorderTasks,
    holdRemoteRefresh,
    invalidateTaskCache,
    applyTheme,
    tasksByQuadrant,
  };
}
