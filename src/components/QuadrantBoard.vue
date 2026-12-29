<script setup lang="ts">
import { computed, defineAsyncComponent, nextTick, ref, watch } from "vue";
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
import { clampIndex, naturalIndex, planDrop, type TaskMove } from "../ordering";

import type { TaskGroup } from "../taskWorkspace";
const props = defineProps<{ filterFn?: ((task: Task) => boolean) | null; selectedIds?: Set<number>; group?: TaskGroup }>();
const emit = defineEmits<{ "new-task": []; "toggle-select": [id: number] }>();

const { tasks, tasksLoaded, settings, toggleTaskDone, deleteTask, reorderTasks, holdRemoteRefresh, tasksByQuadrant } = useTasks();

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
  const hasDue = {} as Record<Quadrant, boolean>;
  const fn = props.filterFn;
  for (const q of quadrants) {
    const p: Task[] = [];
    const d: Task[] = [];
    let due = false;
    for (const t of tasksByQuadrant(q)) {
      if (t.due_at != null) due = true;
      if (t.done) {
        if (!fn || fn(t)) d.push(t);
      } else {
        p.push(t);
      }
    }
    pending[q] = p;
    done[q] = d;
    hasDue[q] = due;
  }
  return { pending, done, hasDue };
});

const { dragging, slot, outside, settling, ghostSize, ghostEl, setZone, setBody, onPointerDown } =
  useBoardDrag({
    list: (q) => byStatus.value.pending[q],
    commit: reorderTasks,
    lock: holdRemoteRefresh,
    geometry: (q) => columns[q],
  });

// Cards per quadrant; while dragging, only the source quadrant filters out the dragged card.
const rows = computed(() => {
  const drag = dragging.value;
  const fn = props.filterFn;
  const out = {} as Record<Quadrant, Task[]>;
  for (const q of quadrants) {
    let list = byStatus.value.pending[q];
    if (fn) list = list.filter(fn);
    out[q] = drag && drag.quadrant === q ? list.filter((t) => t.id !== drag.id) : list;
  }
  return out;
});

const inlineQ = ref<Quadrant | null>(null);
let inlineInst: { focusInput?: () => void } | null = null;
function setInlineRef(el: unknown) {
  if (el && typeof el === "object" && "focusInput" in el) {
    inlineInst = el as { focusInput?: () => void };
  }
}

function openInlineAdd(q: Quadrant) {
  if (inlineQ.value === q) {
    inlineInst?.focusInput?.();
    return;
  }
  inlineQ.value = q;
}

defineExpose({ openInlineAdd });

function onCardPointerDown(e: PointerEvent, task: Task) {
  if (!props.filterFn) onPointerDown(e, task);
}

// ---- Keyboard moves (1-4 = quadrant, Alt+↑/↓ = order) ----

const liveMessage = ref("");
const editing = ref<Task | null>(null);

/** 点击象限空白处 = 新建任务（一律走 AI 向导，象限由 AI 判断，仍可在向导里微调）。 */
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
async function focusTask(id: number, q: Quadrant) {
  await columns[q]?.ensureVisible(id);
  await nextTick();
  document.querySelector<HTMLElement>(`[data-task-id="${id}"]`)?.focus();
}

function closeEditor() {
  const edited = editing.value;
  editing.value = null;
  // Return focus to the card that was edited.
  if (edited) void nextTick(() => void focusTask(edited.id, edited.quadrant));
}

function applyKeyboardMoves(task: Task, moves: TaskMove[], message: string) {
  if (!moves.length) return;
  void reorderTasks(moves);
  liveMessage.value = message;
  // The card is re-mounted (other quadrant) or re-inserted (new order); keep keyboard focus on it.
  void nextTick(() => void focusTask(task.id, task.quadrant));
}

function moveToQuadrant(task: Task, q: Quadrant) {
  if (task.quadrant === q) return;
  const list = tasksByQuadrant(q);
  const index = clampIndex(list, task.done, naturalIndex(list, task));
  applyKeyboardMoves(task, planDrop(task, q, list, index), `已移到「${QUADRANT_META[q].name}」第 ${index + 1} 位`);
}

// Deadlines: minute clock for the badges, one reminder when a deadline gets close.
const desktopNotify = computed(() => settings.value.desktop_notifications !== false);
const { now } = useDueReminders(tasks, (task, q) => {
  const current = tasks.value.find((t) => t.id === task.id);
  if (current) moveToQuadrant(current, q);
}, tasksLoaded, desktopNotify);

function nudge(task: Task, delta: -1 | 1) {
  const full = tasksByQuadrant(task.quadrant);
  const from = full.findIndex((t) => t.id === task.id);
  const list = full.filter((t) => t.id !== task.id);
  const to = clampIndex(list, task.done, from + delta);
  if (from < 0 || to === from) return;
  applyKeyboardMoves(task, planDrop(task, task.quadrant, list, to), `已移到第 ${to + 1} 位`);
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
            <span class="q-count">{{ filterFn ? `${rows[q].length}/${byStatus.pending[q].length}` : byStatus.pending[q].length }}</span>
          </div>
          <InlineQuickAdd
            v-if="inlineQ === q"
            :ref="setInlineRef"
            :quadrant="q"
            :group="group"
            @close="inlineQ = null"
            @open-wizard="inlineQ = null; emit('new-task')"
          />
          <QuadrantColumn
            :quadrant="q"
            :rows="rows[q]"
            :slot-index="dragging && slot?.q === q ? slot.index : null"
            :ghost-height="ghostSize.height"
            :now="byStatus.hasDue[q] ? now : undefined"
            :selected-ids="selectedIds"
            @ready="registerColumn"
            @toggle="toggleTaskDone"
            @remove="deleteTask"
            @select="emit('toggle-select', $event)"
            @pointer-down="onCardPointerDown"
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
        <TaskCard :task="dragging" ghost />
      </div>
    </Teleport>

    <TaskEditDialog v-if="editing" :task="editing" @close="closeEditor" />

    <p id="board-keyboard-help" class="sr-only">
      按数字键 1 到 4 移到对应象限，Alt 加上下方向键调整顺序，Enter 编辑，空格切换完成，Delete 删除。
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
