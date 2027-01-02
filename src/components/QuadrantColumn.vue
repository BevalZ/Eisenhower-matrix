<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, onUpdated, ref, TransitionGroup } from "vue";
import type { TaskTreeRow } from "../taskTree";
import type { ColumnGeometry } from "../composables/useBoardDrag";
import TaskCard from "./TaskCard.vue";
import { QUADRANT_META, type Quadrant, type Task } from "../types";
import {
  CARD_GAP, DEFAULT_HEIGHT, DEFAULT_HEIGHT_WITH_DESCRIPTION, LIST_PADDING, WINDOW_FROM,
  anchoredScrollTop, rowHeights, rowOffsets, rowWindow, slotIndexAt, type HeightAverages,
} from "../virtualRows";

/** What the board needs from a column to run drag and keyboard moves. */
export interface ColumnHandle extends ColumnGeometry {
  body: HTMLElement;
  /** Scroll a card into view before focusing it (windowed columns only). */
  ensureVisible: (id: number) => Promise<void>;
}

const props = defineProps<{
  quadrant: Quadrant;
  /** Visible preorder, excluding the moving branch. */
  rows: TaskTreeRow[];
  slotDepth: number;
  /** Index of the drop placeholder inside this column, or null. */
  slotIndex: number | null;
  ghostHeight: number;
  /** Minute clock for the deadline badges; undefined when nothing here has a deadline. */
  now?: number;
  selectedIds?: Set<number>;
}>();

const emit = defineEmits<{
  toggle: [id: number];
  "toggle-children": [task: Task];
  "add-child": [task: Task];
  navigate: [task: Task, key: string];
  remove: [id: number];
  select: [id: number];
  "pointer-down": [e: PointerEvent, task: Task];
  "move-to": [task: Task, quadrant: Quadrant];
  nudge: [task: Task, delta: -1 | 1];
  edit: [task: Task];
  "body-click": [e: MouseEvent];
  ready: [quadrant: Quadrant, handle: ColumnHandle | null];
}>();

const body = ref<HTMLElement | null>(null);
// A column only pays for windowing past WINDOW_FROM cards; smaller ones render in full, where
// the drop slot is measured from the real DOM and nothing about the layout changes.
const windowed = computed(() => props.rows.length > WINDOW_FROM);

const heights = new Map<number, number>();
/** Bumped whenever a measured height changed, so the offsets recompute. */
const version = ref(0);
const scrollTop = ref(0);
const viewport = ref(0);
const scrolled = ref(false);
let averages: HeightAverages = {
  plain: DEFAULT_HEIGHT,
  described: DEFAULT_HEIGHT_WITH_DESCRIPTION,
};

const offsets = computed(() => {
  // `version` is the invalidation signal: measured heights live in a plain Map.
  void version.value;
  return rowOffsets(rowHeights(props.rows, heights, averages));
});

// Windowed columns render a slice of the list around the viewport; the rest is two spacers.
const viewWindow = computed(() => (windowed.value
  ? rowWindow(offsets.value, scrollTop.value, viewport.value)
  : { start: 0, end: props.rows.length, topPad: 0, bottomPad: 0 }));

const windowStart = computed(() => viewWindow.value.start);
const windowEnd = computed(() => viewWindow.value.end);
const topPad = computed(() => viewWindow.value.topPad);
const bottomPad = computed(() => viewWindow.value.bottomPad);
/** Rows arriving because the list scrolled must not replay the entrance animation. */
const enter = computed(() => !windowed.value || !scrolled.value);

type Row = { key: string; slot: true } | { key: string; slot: false; tree: TaskTreeRow };

/** The mounted slice of the list, with the drop placeholder at its current slot. */
const items = computed<Row[]>(() => {
  const start = windowStart.value;
  const end = windowEnd.value;
  const slot = props.slotIndex;
  const out: Row[] = [];
  for (let i = start; i < end; i++) {
    if (slot === i) out.push({ key: "drop-slot", slot: true });
    const tree = props.rows[i];
    out.push({ key: `t${tree.task.id}`, slot: false, tree });
  }
  if (slot === end) out.push({ key: "drop-slot", slot: true });
  return out;
});

let scrollFrame = 0;
function onScroll() {
  if (scrollFrame) return;
  scrollFrame = requestAnimationFrame(() => {
    scrollFrame = 0;
    scrollTop.value = body.value?.scrollTop ?? 0;
    if (scrollTop.value > 0) scrolled.value = true;
  });
}

let measureFrame = 0;
// An in-place title, description or plan patch can resize a mounted card
// without updating its column. Coalesce card and column hooks into one read.
function scheduleMeasure() {
  if (!windowed.value || measureFrame) return;
  measureFrame = requestAnimationFrame(() => {
    measureFrame = 0;
    measure();
  });
}

/** Read back the height of every mounted card; the two spacers stand in for the rest. */
function measure() {
  const el = body.value;
  if (!el || !windowed.value) return;
  const hasDescById = new Map<number, boolean>();
  for (let i = windowStart.value; i < windowEnd.value; i++) {
    const task = props.rows[i].task;
    hasDescById.set(task.id, Boolean(task.description));
  }
  let plain = 0;
  let plainCount = 0;
  let described = 0;
  let describedCount = 0;
  let changed = false;
  for (const node of el.querySelectorAll<HTMLElement>("[data-task-id]")) {
    const height = node.offsetHeight + CARD_GAP;
    const id = Number(node.dataset.taskId);
    if (heights.get(id) !== height) {
      heights.set(id, height);
      changed = true;
    }
    if (hasDescById.get(id)) {
      described += height;
      describedCount++;
    } else {
      plain += height;
      plainCount++;
    }
  }
  // Cards that left the board should not keep their measurement forever.
  if (heights.size > props.rows.length * 2 + 32) heights.clear();
  if (plainCount) {
    const next = plain / plainCount;
    if (Math.abs(next - averages.plain) > 0.5) {
      averages = { ...averages, plain: next };
      changed = true;
    }
  }
  if (describedCount) {
    const next = described / describedCount;
    if (Math.abs(next - averages.described) > 0.5) {
      averages = { ...averages, described: next };
      changed = true;
    }
  }
  if (changed) refreshOffsets(el);
}

// A deep branch can be taller than the cards first measured at the top. Correct the
// virtual window and its physical scroll position together, before the next paint.
function refreshOffsets(el: HTMLElement) {
  const before = offsets.value;
  version.value++;
  const top = anchoredScrollTop(before, offsets.value, el.scrollTop, el.clientHeight);
  scrollTop.value = top;
  if (Math.abs(top - el.scrollTop) > 0.5) void nextTick(() => { el.scrollTop = top; });
}

function forwardPointerDown(e: PointerEvent, task: Task) {
  emit("pointer-down", e, task);
}
function forwardMoveTo(task: Task, quadrant: Quadrant) {
  emit("move-to", task, quadrant);
}
function forwardNudge(task: Task, delta: -1 | 1) {
  emit("nudge", task, delta);
}

function handle(): ColumnHandle | null {
  const el = body.value;
  return el ? { body: el, indexAtPointer, ensureVisible, restorePosition } : null;
}

function restorePosition(id: number, top: number) {
  const el = body.value;
  if (!el) return;
  const start = windowed.value
    ? offsets.value[props.rows.findIndex(row => row.task.id === id)]
    : el.querySelector<HTMLElement>(`[data-task-id="${id}"]`)?.offsetTop;
  if (start == null) return;
  el.scrollTop = start - top;
  scrollTop.value = el.scrollTop;
}

/** Pointer y (viewport coords) to a slot index; null while the column renders every card. */
function indexAtPointer(clientY: number): number | null {
  const el = body.value;
  if (!el || !windowed.value) return null;
  const origin = el.getBoundingClientRect().top + el.clientTop - el.scrollTop;
  const placeholder = props.slotIndex == null
    ? undefined
    : { index: props.slotIndex, height: props.ghostHeight + CARD_GAP };
  return slotIndexAt(offsets.value, clientY - origin, placeholder);
}

async function ensureVisible(id: number) {
  const el = body.value;
  if (!el || !windowed.value) return;
  const index = props.rows.findIndex(row => row.task.id === id);
  if (index < 0) return;
  const start = offsets.value[index] - LIST_PADDING;
  const end = offsets.value[index + 1] - LIST_PADDING;
  if (start < el.scrollTop || end > el.scrollTop + el.clientHeight) {
    el.scrollTop = Math.max(0, start - CARD_GAP);
    scrollTop.value = el.scrollTop;
    if (scrollTop.value > 0) scrolled.value = true;
    await nextTick();
  }
}

let observer: ResizeObserver | undefined;
onMounted(() => {
  const el = body.value;
  if (!el) return;
  viewport.value = el.clientHeight;
  let width = el.clientWidth;
  observer = new ResizeObserver(() => {
    const next = el.clientHeight;
    if (next === viewport.value && width === el.clientWidth) return;
    width = el.clientWidth;
    viewport.value = next;
    if (!windowed.value) return;
    // A width change reflows every card, so the measured heights have to be refreshed.
    heights.clear();
    refreshOffsets(el);
    scheduleMeasure();
  });
  observer.observe(el);
  scheduleMeasure();
  emit("ready", props.quadrant, handle());
});
onUpdated(scheduleMeasure);
onBeforeUnmount(() => {
  observer?.disconnect();
  if (scrollFrame) cancelAnimationFrame(scrollFrame);
  if (measureFrame) cancelAnimationFrame(measureFrame);
  emit("ready", props.quadrant, null);
});
</script>

<template>
  <div
    ref="body"
    class="q-body"
    :title="`点击空白处新建任务（${QUADRANT_META[quadrant].name}）`"
    @click="emit('body-click', $event)"
    @scroll="onScroll"
  >
    <component
      :is="windowed ? 'div' : TransitionGroup"
      v-bind="windowed ? undefined : { tag: 'div', name: 'card', css: false }"
      class="q-list"
      :style="windowed ? { minHeight: offsets[rows.length] - LIST_PADDING + 'px' } : undefined"
      role="list"
    >
      <div v-if="topPad" key="top-pad" class="v-pad" :style="{ height: topPad + 'px' }" aria-hidden="true"></div>
      <template v-for="row in items" :key="row.key">
        <div
          v-if="row.slot"
          class="drop-slot"
          :style="{ height: ghostHeight + 'px', '--depth': slotDepth }"
          aria-hidden="true"
        ></div>
        <TaskCard
          v-else
          :task="row.tree.task"
          :depth="row.tree.depth"
          :has-children="row.tree.hasChildren"
          :collapsed="row.tree.collapsed"
          :enter="enter"
          :now="row.tree.task.due_at == null ? undefined : now"
          :selected="selectedIds?.has(row.tree.task.id)"
          @vue:updated="scheduleMeasure"
          @toggle="emit('toggle', $event)"
          @toggle-children="emit('toggle-children', $event)"
          @add-child="emit('add-child', $event)"
          @navigate="(task, key) => emit('navigate', task, key)"
          @remove="emit('remove', $event)"
          @select="emit('select', $event)"
          @pointer-down="forwardPointerDown"
          @move-to="forwardMoveTo"
          @nudge="forwardNudge"
          @edit="emit('edit', $event)"
        />
      </template>
      <div
        v-if="bottomPad"
        key="bottom-pad"
        class="v-pad"
        :style="{ height: bottomPad + 'px' }"
        aria-hidden="true"
      ></div>
    </component>
    <div v-if="!rows.length" class="empty">
      <span>点此或按 {{ quadrant }} 添加</span>
    </div>
  </div>
</template>

<style scoped>
/* Positioned so card offsetTop is measured from here (see useBoardDrag.slotIndex); the list
   inside must stay unpositioned, or it would become the offsetParent and drop that padding. */
.q-body {
  position: relative;
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  overflow-anchor: none;
  padding: 10px;
}
/* WebKit can clamp scrollTop as the old slice unmounts. Keep the full height
   throughout the patch and avoid even one frame of height interpolation. */
.q-list, .v-pad { transition-property: none; }
.v-pad { width: 100%; }
.empty {
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--text-muted);
  font-size: 12px;
  padding: 22px 0;
  opacity: 0.55;
  border-radius: var(--radius);
  cursor: text;
  transition: background var(--dur-fast) var(--ease), opacity var(--dur-fast) var(--ease), color var(--dur-fast) var(--ease);
}
.empty:hover {
  background: var(--q-light);
  opacity: 1;
  color: var(--q-color);
}

/* Siblings glide out of the way (FLIP via TransitionGroup move class). */
.q-list > .card-move {
  transition: transform 0.2s var(--ease);
}
/* Keep increasing the inset on deep branches without squeezing out the controls. */
.q-list > .task-card, .drop-slot {
  margin-inline-start: min(calc(16px * var(--depth)), calc(var(--inset, 42%) * var(--depth) / (var(--depth) + 5)));
}
@media (max-width: 720px) {
  .q-list { --inset: 26%; }
}
.drop-slot {
  box-sizing: border-box;
  margin-bottom: 8px;
  border: 1.5px dashed var(--q-color);
  border-radius: var(--radius);
  background: var(--q-light);
}
</style>
