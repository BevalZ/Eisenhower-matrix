<script setup lang="ts">
import { computed, defineAsyncComponent, nextTick, reactive, ref, watch } from "vue";
import TaskCard from "./TaskCard.vue";
import QuadrantColumn, { type ColumnHandle } from "./QuadrantColumn.vue";
const TaskEditDialog = defineAsyncComponent(() => import("./TaskEditDialog.vue"));
const InlineQuickAdd = defineAsyncComponent(() => import("./InlineQuickAdd.vue"));
const DoneDrawer = defineAsyncComponent(() => import("./DoneDrawer.vue"));
import type { Task, Quadrant } from "../types";
import { QUADRANT_META } from "../types";
import { useTasks } from "../composables/useTasks";
import { useBoardDrag } from "../composables/useBoardDrag";
import { useDueReminders } from "../composables/useDueReminders";
import { planDrop, type TaskMove } from "../ordering";
import { taskTreeRows, type TaskTreeRow } from "../taskTree";
import { treeDropTarget } from "../treeOrdering";

import { onBoard, type TaskGroup } from "../taskWorkspace";
const props = defineProps<{ filterFn?: ((task: Task) => boolean) | null; selectedIds?: Set<number>; group?: TaskGroup }>();
const emit = defineEmits<{ "new-task": []; "toggle-select": [id: number] }>();

const { tasks, taskIndex, tasksLoaded, settings, toggleTaskDone, deleteTask, reorderTasks, holdRemoteRefresh, tasksByQuadrant } = useTasks();

const quadrants: Quadrant[] = [1, 2, 3, 4];
const layout: Record<Quadrant, { row: number; col: number }> = {
  1: { row: 0, col: 1 },
  2: { row: 0, col: 0 },
  3: { row: 1, col: 1 },
  4: { row: 1, col: 0 },
};

/** Geometry of each mounted column, used for the drop slot and for focusing a moved card. */
const columns: Record<Quadrant, ColumnHandle | null> = { 1: null, 2: null, 3: null, 4: null };

function registerColumn(q: Quadrant, handle: ColumnHandle | null) {
  columns[q] = handle;
  setBody(q, handle?.body ?? null);
}

const byStatus = computed(() => {
  const pending = {} as Record<Quadrant, Task[]>;
  const done = {} as Record<Quadrant, Task[]>;
  const total = {} as Record<Quadrant, number>;
  const hasDue = {} as Record<Quadrant, boolean>;
  const fn = props.filterFn;
  for (const q of quadrants) {
    const p: Task[] = [];
    const d: Task[] = [];
    let due = false;
    total[q] = 0;
    for (const t of tasksByQuadrant(q)) {
      if (t.done) {
        if (!fn || fn(t)) d.push(t);
      } else {
        total[q]++;
        if (fn && !fn(t)) continue;
        p.push(t);
        if (t.due_at != null) due = true;
      }
    }
    pending[q] = p;
    done[q] = d;
    hasDue[q] = due;
  }
  return { pending, done, hasDue, total };
});

// A new search should show every match and leave the unfiltered board untouched.
const boardFolds = reactive(new Set<number>());
const filterFolds = reactive(new Set<number>());
watch(() => props.filterFn, () => filterFolds.clear());
const collapsed = computed(() => props.filterFn ? filterFolds : boardFolds);
const visible = computed(() => {
  const out = {} as Record<Quadrant, TaskTreeRow[]>;
  for (const q of quadrants) out[q] = taskTreeRows(byStatus.value.pending[q], collapsed.value);
  return out;
});

// Reveal only the path that exists in this view. Leave independent branches folded.
function reveal(task: Task, q = task.quadrant, folds = collapsed.value) {
  const seen = new Set<number>();
  let id = task.plan?.parent_id;
  while (folds.size && id != null && !seen.has(id)) {
    const parent = taskIndex.value.get(id);
    if (!parent || parent.quadrant !== q || parent.done || !onBoard(parent) || (props.filterFn && !props.filterFn(parent))) break;
    seen.add(id);
    folds.delete(id);
    id = parent.plan?.parent_id;
  }
}

const { dragging, preview, slot, outside, settling, ghostSize, ghostEl, setZone, setBody, onPointerDown } =
  useBoardDrag({
    list(q, task) {
      if (q === task.quadrant) return visible.value[q];
      // The destination may already contain the card's parent or its children.
      // A preview must not change the real expansion state if the drag is canceled.
      const folds = new Set(collapsed.value);
      reveal(task, q, folds);
      return taskTreeRows([...byStatus.value.pending[q], task], folds);
    },
    commit(moves, task) {
      const saved = reorderTasks(moves);
      reveal(task);
      return saved;
    },
    lock: holdRemoteRefresh,
    geometry: (q) => columns[q],
  });

const inlineQ = ref<Quadrant | null>(null);
const inlineParent = ref<Task>();
const drafts = reactive<Record<string, string>>({});
const draftKey = computed(() => inlineParent.value?.id ?? `q${inlineQ.value}`);
let inlineInst: { focusInput?: () => void } | null = null;
function setInlineRef(el: unknown) {
  if (el && typeof el === "object" && "focusInput" in el) {
    inlineInst = el as { focusInput?: () => void };
  }
}

function openInlineAdd(q: Quadrant, parent?: Task) {
  if (inlineQ.value === q && inlineParent.value?.id === parent?.id) {
    inlineInst?.focusInput?.();
    return;
  }
  inlineQ.value = q;
  inlineParent.value = parent;
}

function closeInlineAdd(child?: Task) {
  const target = child ?? inlineParent.value;
  delete drafts[draftKey.value];
  inlineQ.value = null;
  inlineParent.value = undefined;
  if (child) reveal(child);
  if (target) void focusTask(target.id, target.quadrant);
}

defineExpose({ openInlineAdd });

const liveMessage = ref("");
const editing = ref<Task | null>(null);

// 触屏上拖拽结束后，浏览器可能补发一次 click；别让它顺手打开「新建任务」向导
let suppressClickUntil = 0;
watch(dragging, (now, prev) => {
  if (prev && !now) suppressClickUntil = Date.now() + 400;
});

function onBodyClick(q: Quadrant, e: MouseEvent) {
  if (Date.now() < suppressClickUntil) return;
  const target = e.target as HTMLElement | null;
  if (!target) return;
  if (target.closest("[data-task-id]") || target.closest("button") || target.closest("input")) return;
  void openInlineAdd(q);
}

/** Bring a card into view (a windowed column may not have it mounted) and focus it. */
async function focusTask(id: number, q: Quadrant, disclosure = false) {
  await nextTick();
  await columns[q]?.ensureVisible(id);
  const card = columns[q]?.body.querySelector<HTMLElement>(`[data-task-id="${id}"]`);
  (disclosure ? card?.querySelector<HTMLButtonElement>(".tree-toggle") : card)?.focus();
}

function closeEditor() {
  const edited = editing.value;
  editing.value = null;
  if (edited) {
    reveal(edited);
    void focusTask(edited.id, edited.quadrant);
  }
}

function toggleChildren(task: Task) {
  if (dragging.value) return;
  if (!collapsed.value.delete(task.id)) collapsed.value.add(task.id);
  // Crossing the virtualization threshold can remount the entire list.
  void focusTask(task.id, task.quadrant, document.activeElement?.matches(".tree-toggle"));
}

function navigate(task: Task, key: string) {
  const rows = visible.value[task.quadrant];
  const i = rows.findIndex(row => row.task.id === task.id);
  const row = rows[i];
  if (!row) return;
  if (key === "ArrowLeft") {
    if (row.hasChildren && !row.collapsed) toggleChildren(task);
    else if (row.depth && task.plan?.parent_id != null) void focusTask(task.plan.parent_id, task.quadrant);
    return;
  }
  if (key === "ArrowRight") {
    if (!row.hasChildren) return;
    if (row.collapsed) return toggleChildren(task);
  }
  const next = rows[i + (key === "ArrowUp" ? -1 : 1)];
  if (next) void focusTask(next.task.id, task.quadrant);
}

function applyKeyboardMoves(task: Task, moves: TaskMove[]) {
  if (!moves.length || dragging.value) return;
  void reorderTasks(moves);
  reveal(task);
  const q = task.quadrant;
  const position = visible.value[q].findIndex(row => row.task.id === task.id);
  liveMessage.value = `已移到「${QUADRANT_META[q].name}」` + (position < 0 ? "" : `第 ${position + 1} 位`);
  void focusTask(task.id, q);
}

function moveToQuadrant(task: Task, q: Quadrant) {
  if (task.quadrant === q) return;
  // Keep the task's priority. The destination tree determines its natural position.
  applyKeyboardMoves(task, [{ id: task.id, quadrant: q, priority: task.priority }]);
}

// Deadlines: minute clock for the badges, one reminder when a deadline gets close.
const desktopNotify = computed(() => settings.value.desktop_notifications !== false);
const { now } = useDueReminders(tasks, (task, q) => {
  const current = tasks.value.find((t) => t.id === task.id);
  if (current) moveToQuadrant(current, q);
}, tasksLoaded, desktopNotify);

function nudge(task: Task, delta: -1 | 1) {
  const target = treeDropTarget(visible.value[task.quadrant], task.id);
  if (!target) return;
  const to = target.slots.indexOf(target.origin) + delta;
  if (to < 0 || to > target.siblings.length) return;
  applyKeyboardMoves(task, planDrop(task, task.quadrant, target.siblings, to));
}
</script>

<template>
  <div class="board" :class="{ dragging: !!dragging }">
    <div class="axis-axis">
      <span class="axis-label axis-y">↑ 重要</span>
      <div class="grid">
        <section
          v-for="q in quadrants"
          :key="q"
          :ref="(el) => setZone(q, el)"
          class="quadrant"
          :class="{ 'drop-target': !!dragging && !outside && slot?.q === q }"
          :style="{
            gridRow: layout[q].row + 1,
            gridColumn: layout[q].col + 1,
            '--q-color': QUADRANT_META[q].color,
            '--q-light': QUADRANT_META[q].bg,
          }"
          :aria-label="`${QUADRANT_META[q].name}，${tasksByQuadrant(q).length} 个任务`"
        >
          <div class="q-header">
            <span class="q-bar"></span>
            <div class="q-title-wrap">
              <span class="q-title">{{ QUADRANT_META[q].name }}</span>
              <span class="q-sub">{{ QUADRANT_META[q].subtitle }}</span>
            </div>
            <button
              class="q-add-btn"
              :title="`在「${QUADRANT_META[q].name}」直接添加（按 ${q}）`"
              :aria-label="`在${QUADRANT_META[q].name}添加任务`"
              @click="openInlineAdd(q)"
            >+</button>
            <span class="q-count">{{ filterFn ? `${byStatus.pending[q].length}/${byStatus.total[q]}` : byStatus.total[q] }}</span>
          </div>
          <InlineQuickAdd
            v-if="inlineQ === q"
            :key="draftKey"
            v-model="drafts[draftKey]"
            :ref="setInlineRef"
            :parent="inlineParent"
            :quadrant="q"
            :group="group"
            @close="closeInlineAdd"
            @open-wizard="closeInlineAdd(); emit('new-task')"
          />
          <QuadrantColumn
            :quadrant="q"
            :rows="preview(q)?.rows ?? visible[q]"
            :slot-depth="preview(q)?.depth ?? 0"
            :slot-index="dragging && slot?.q === q ? slot.index : null"
            :ghost-height="ghostSize.height"
            :now="byStatus.hasDue[q] ? now : undefined"
            :selected-ids="selectedIds"
            @ready="registerColumn"
            @toggle="toggleTaskDone"
            @remove="deleteTask"
            @select="emit('toggle-select', $event)"
            @toggle-children="toggleChildren"
            @add-child="openInlineAdd(q, $event)"
            @navigate="navigate"
            @pointer-down="onPointerDown"
            @move-to="moveToQuadrant"
            @nudge="nudge"
            @edit="editing = $event"
            @body-click="(e) => onBodyClick(q, e)"
          />
          <DoneDrawer v-if="byStatus.done[q].length" :rows="byStatus.done[q]" :force-open="!!filterFn" @edit="editing = $event" />
        </section>
      </div>
      <span class="axis-label axis-x">← 不紧急 &nbsp;&nbsp;|&nbsp;&nbsp; 紧急 →</span>
    </div>

    <!-- Drag ghost: a copy of the card that follows the pointer -->
    <Teleport to="body">
      <div
        v-if="dragging"
        ref="ghostEl"
        class="drag-ghost"
        :class="{ settling, outside }"
        :style="{ width: ghostSize.width + 'px', height: ghostSize.height + 'px' }"
      >
        <TaskCard :task="dragging" :now="now" ghost />
      </div>
    </Teleport>

    <TaskEditDialog v-if="editing" :task="editing" @close="closeEditor" />

    <p id="board-keyboard-help" class="sr-only">
      上下键浏览，左右键折叠或展开子任务，按数字键 1 到 4 移到对应象限，Alt 加上下方向键调整同级顺序，Enter 编辑，空格切换完成，Delete 删除。
    </p>
    <div class="sr-only" aria-live="polite">{{ liveMessage }}</div>
  </div>
</template>

<style scoped>
.board {
  flex: 1;
  display: flex;
  flex-direction: column;
  padding: 16px;
  overflow: hidden;
  position: relative;
}
.axis-axis {
  flex: 1;
  display: flex;
  flex-direction: column;
  position: relative;
  min-height: 0;
}
.axis-label {
  font-size: 11px;
  color: var(--text-muted);
  text-align: center;
  padding: 0 4px;
  letter-spacing: 0.5px;
}
.axis-y {
  position: absolute;
  left: -2px;
  top: 50%;
  transform: translateY(-50%) rotate(-90deg);
  transform-origin: left center;
  white-space: nowrap;
}
.axis-x { margin-top: 8px; }
.grid {
  flex: 1;
  min-height: 0;
  display: grid;
  grid-template-columns: 1fr 1fr;
  grid-template-rows: repeat(2, minmax(0, 1fr));
  gap: 12px;
  padding-left: 16px;
}
.quadrant {
  background: var(--surface);
  border: 1px solid var(--border-light);
  border-radius: var(--radius);
  display: flex;
  flex-direction: column;
  overflow: hidden;
  transition: border-color var(--dur-fast) var(--ease),
    box-shadow var(--dur-fast) var(--ease),
    background-color var(--dur-fast) var(--ease);
  box-shadow: var(--shadow-xs);
}
.quadrant.drop-target {
  border-color: var(--q-color);
  box-shadow: 0 0 0 3px var(--q-light), var(--shadow-xs);
}
.q-header {
  display: flex;
  flex-shrink: 0;
  align-items: center;
  gap: 10px;
  padding: 10px 12px;
  border-bottom: 1px solid var(--border-light);
  background: var(--surface-2);
}
.q-bar { width: 4px; height: 20px; border-radius: 2px; flex-shrink: 0; background: var(--q-color); }
.q-title-wrap { display: flex; flex-direction: column; gap: 1px; }
.q-title { font-weight: 600; font-size: 13px; line-height: 1.2; color: var(--q-color); }
.q-sub { font-size: 11px; color: var(--text-muted); }
.q-add-btn {
  margin-left: auto;
  width: 24px;
  height: 24px;
  border-radius: 6px;
  color: var(--text-muted);
  font-size: 16px;
  line-height: 1;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  opacity: 0.45;
  transition: opacity var(--dur-fast) var(--ease), background var(--dur-fast) var(--ease), color var(--dur-fast) var(--ease);
}
.quadrant:hover .q-add-btn,
.q-add-btn:focus-visible { opacity: 1; }
.q-add-btn:hover { background: var(--q-light); color: var(--q-color); }
.q-count {
  font-size: 11px;
  font-weight: 600;
  background: var(--surface);
  border: 1px solid var(--border-light);
  padding: 2px 9px;
  border-radius: 10px;
  color: var(--text-secondary);
  font-variant-numeric: tabular-nums;
}

.drag-ghost {
  position: fixed;
  left: 0;
  top: 0;
  z-index: 150;
  pointer-events: none;
  will-change: transform;
  transition: opacity var(--dur-fast) var(--ease);
}
.drag-ghost > .task-card {
  height: 100%;
}
@media (max-width: 720px) {
  .board { padding: 6px 7px 8px; }
  .grid { gap: 7px; padding-left: 0; }
  .q-header { padding: 5px 6px; gap: 4px; }
  .q-bar { width: 3px; height: 16px; }
  .q-title { font-size: 12px; }
  .q-count { padding: 2px 4px; font-size: 10px; overflow-wrap: anywhere; }
  .q-add-btn { flex: 0 0 26px; height: 26px; opacity: 1; }
}
.drag-ghost.outside {
  opacity: 0.55;
}
.drag-ghost.settling {
  transition: transform 0.18s cubic-bezier(0.2, 0.8, 0.2, 1), opacity var(--dur-fast) var(--ease);
}
</style>
