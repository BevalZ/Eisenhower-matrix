<script setup lang="ts">
import { computed, onBeforeUnmount, ref } from "vue";
import type { Quadrant, Task } from "../types";
import { QUADRANT_META } from "../types";
import { dueLabel, dueState, urgentTarget } from "../due";

import { statusNames, stage } from "../taskWorkspace";
import { parentNumber, taskNumber } from "../taskNumber";

const dateTimeFmt = new Intl.DateTimeFormat(undefined, { dateStyle: "short", timeStyle: "medium" });

const props = defineProps<{
  task: Task;
  depth?: number;
  hasChildren?: boolean;
  collapsed?: boolean;
  ghost?: boolean;
  now?: number;
  enter?: boolean;
  selected?: boolean;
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
}>();

// Let a double click reach the same DOM node before a fold can switch list modes.
// The disclosure button and keyboard toggle immediately.
let clickTimer: ReturnType<typeof setTimeout> | undefined;
onBeforeUnmount(() => clearTimeout(clickTimer));

function onClick(e: MouseEvent) {
  if (!props.hasChildren || e.ctrlKey || e.metaKey || (e.target as Element).closest("button")) return;
  clearTimeout(clickTimer);
  clickTimer = setTimeout(() => emit("toggle-children", props.task), 250);
}

function onDblClick(e: MouseEvent) {
  if (e.ctrlKey || e.metaKey || (e.target as Element).closest("button")) return;
  clearTimeout(clickTimer);
  emit("edit", props.task);
}

const meta = computed(() => QUADRANT_META[props.task.quadrant]);
const REC_LABELS: Record<string, string> = { daily: "每天", weekly: "每周", monthly: "每月" };
const recText = computed(() => {
  const r = props.task.recurrence;
  return !r ? "" : REC_LABELS[r] ?? (r.startsWith("every:") ? `每${r.slice(6)}天` : "");
});
const relationLabel = computed(() => {
  const plan = props.task.plan;
  if (!plan) return "";
  if (plan.canceled_dependency_ids?.length) return "前置已取消，需处理";
  if (plan.blocked_by_ids.length) return `等待 ${plan.blocked_by_ids.length} 项`;
  if (plan.parent_id) return `父任务 #${parentNumber(props.task)}`;
  if (plan.child_ids.length) return `${plan.child_ids.length} 个子任务`;
  if (plan.dependent_ids.length) return `${plan.dependent_ids.length} 项后续`;
  return "任务关联";
});
const dueTitle = computed(() =>
  props.task.due_at == null ? "" : dateTimeFmt.format(props.task.due_at),
);
const due = computed(() => {
  const at = props.task.due_at;
  if (at == null || props.now == null) return null;
  return {
    state: props.task.done ? "later" : dueState(at, props.now),
    label: dueLabel(at, props.now),
    target: urgentTarget(props.task, props.now),
  };
});

// Entrance animation only on mount: re-inserting a node during reorder would replay a
// class-based animation and make every sibling flicker. A card mounted by a scrolled
// virtual list is not arriving anywhere, so it skips the animation too.
const entering = ref(!props.ghost && props.enter !== false);
function onAnimationEnd(e: AnimationEvent) {
  if (e.target === e.currentTarget) entering.value = false;
}
const label = computed(
  () =>
    `#${taskNumber(props.task)} ${props.task.title}，第 ${(props.depth ?? 0) + 1} 层，${meta.value.name}，优先级 ${Math.round(props.task.priority)}${props.task.done ? "，已完成" : ""}`,
);

function onPointerDown(e: PointerEvent) {
  clearTimeout(clickTimer);
  if ((e.target as HTMLElement).closest("button")) return;
  if (e.ctrlKey || e.metaKey) {
    e.preventDefault();
    emit("select", props.task.id);
    return;
  }
  emit("pointer-down", e, props.task);
}

function onKeyDown(e: KeyboardEvent) {
  clearTimeout(clickTimer);
  if (e.target !== e.currentTarget || e.ctrlKey || e.metaKey) return;
  if (!e.altKey && ["1", "2", "3", "4"].includes(e.key)) {
    e.preventDefault();
    emit("move-to", props.task, Number(e.key) as Quadrant);
  } else if (e.altKey && (e.key === "ArrowUp" || e.key === "ArrowDown")) {
    e.preventDefault();
    emit("nudge", props.task, e.key === "ArrowUp" ? -1 : 1);
  } else if (!e.altKey && ["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"].includes(e.key)) {
    e.preventDefault();
    emit("navigate", props.task, e.key);
  } else if (!e.altKey && e.key === "Enter") {
    e.preventDefault();
    emit("edit", props.task);
  } else if (!e.altKey && e.key === " ") {
    e.preventDefault();
    emit("toggle", props.task.id);
  } else if (!e.altKey && (e.key === "Delete" || e.key === "Backspace")) {
    e.preventDefault();
    emit("remove", props.task.id);
  }
}
</script>

<template>
  <div
    class="task-card"
    :data-task-id="ghost ? undefined : task.id"
    :data-depth="depth"
    :class="{ done: task.done, entering, selected, ghost }"
    :style="{ '--q-color': meta.color, '--q-light': meta.bg, '--depth': depth }"
    role="listitem"
    :inert="ghost"
    :aria-hidden="ghost || undefined"
    :tabindex="ghost ? undefined : 0"
    :aria-label="label"
    aria-describedby="board-keyboard-help"
    @pointerdown="onPointerDown"
    @keydown="onKeyDown"
    @click="onClick"
    @dblclick="onDblClick"
    @animationend="onAnimationEnd"
  >
    <div class="accent"></div>
    <div class="card-body">
      <div class="card-top">
        <button
          class="check"
          :class="{ checked: task.done }"
          :aria-label="task.done ? '标记为未完成' : '标记为已完成'"
          :aria-pressed="task.done"
          @click="emit('toggle', task.id)"
        >
          <svg v-if="task.done" width="10" height="10" viewBox="0 0 10 10" fill="none">
            <path d="M1.5 5.5L4 8L8.5 2.5" stroke="white" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>
          </svg>
        </button>
        <span class="task-number" :title="'#' + taskNumber(task)">#{{ taskNumber(task) }}</span>
        <span class="title" :title="task.title">{{ task.title }}</span>
        <button
          v-if="hasChildren"
          class="tree-toggle"
          :aria-expanded="!collapsed"
          :aria-label="collapsed ? '展开子任务' : '折叠子任务'"
          :title="collapsed ? '展开子任务（→）' : '折叠子任务（←）'"
          @click.stop="emit('toggle-children', task)"
        >
          <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <path d="M6 3.5 10.5 8 6 12.5" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>
          </svg>
        </button>
        <button class="card-action add-child" aria-label="添加子任务" title="添加子任务" @click="emit('add-child', task)">
          <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <path d="M8 3v10M3 8h10" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>
          </svg>
        </button>
        <button class="card-action edit" aria-label="编辑任务" title="编辑（Enter / 双击）" @click="emit('edit', task)">
          <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round">
            <path d="M8.2 1.8l2 2L4 10H2V8z"/>
          </svg>
        </button>
        <button class="card-action del" aria-label="删除任务" @click="emit('remove', task.id)">
          <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round">
            <path d="M3 3l6 6M9 3l-6 6"/>
          </svg>
        </button>
      </div>
      <p v-if="task.description" class="desc">{{ task.description }}</p>
      <div v-if="due || recText || relationLabel || task.note_count || stage(task) !== 'pending'" class="meta-row">
        <span v-if="stage(task) !== 'pending'" class="stage" :data-status="task.status">{{ statusNames[stage(task)] }}</span>
        <button v-if="task.note_count" class="link-status" title="查看备注" @click="emit('edit', task)">备注 {{ task.note_count }}</button>
        <button v-if="relationLabel" class="link-status" :class="{ waiting: task.plan?.blocked_by_ids.length }"
          title="查看或编辑任务关系" @click="emit('edit', task)">{{ relationLabel }}</button>
        <span v-if="due" class="due" :class="due.state" :title="dueTitle">{{ due.label }}</span>
        <span v-if="recText" class="rec" :title="`重复：${recText}`">↻ {{ recText }}</span>
        <button
          v-if="due?.target"
          class="due-move"
          :title="`截止临近，移到「${QUADRANT_META[due.target].name}」`"
          @click="emit('move-to', task, due.target)"
        >→ {{ QUADRANT_META[due.target].subtitle }}</button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.task-card {
  position: relative;
  container-type: inline-size;
  background: var(--surface);
  border: 1px solid var(--border-light);
  border-radius: var(--radius);
  margin-bottom: 8px;
  cursor: grab;
  transition: box-shadow var(--dur-fast) var(--ease),
    opacity var(--dur) var(--ease),
    transform var(--dur-fast) var(--ease);
  overflow: hidden;
  touch-action: none;
  user-select: none;
  -webkit-user-select: none;
  outline: none;
}
.task-card:hover {
  box-shadow: var(--shadow-md);
  transform: translateY(-1px);
}
.task-card:focus-visible {
  border-color: var(--q-color);
  box-shadow: 0 0 0 3px var(--q-light), var(--shadow-sm);
}
.task-card:active { cursor: grabbing; }
.task-card.done { opacity: 0.5; }
.task-card.done .title {
  text-decoration: line-through;
  color: var(--text-muted);
}
.task-card.selected {
  border-color: var(--primary);
  box-shadow: 0 0 0 2px var(--primary-light);
}
.task-card.ghost {
  margin: 0;
  cursor: grabbing;
  box-shadow: var(--shadow-lg);
  border-color: var(--q-color);
}
.task-card.ghost.done { opacity: 0.75; }
.accent {
  position: absolute;
  left: 0; top: 0; bottom: 0;
  width: 3px;
  background: var(--q-color);
  opacity: 0.7;
}
.task-card.entering { animation: cardIn 0.16s var(--ease-spring); }
@keyframes cardIn {
  from { opacity: 0.6; transform: scale(0.96); }
  to { opacity: 1; transform: scale(1); }
}
.card-body { padding: 9px 11px 9px 13px; }
.card-top { display: flex; align-items: center; gap: 6px; min-height: 22px; }
.task-number {
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  color: var(--text-secondary);
  max-width: 28%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.title {
  flex: 1;
  font-weight: 500;
  font-size: 13.5px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.check {
  width: 18px; height: 18px;
  border-radius: 50%;
  border: 1.5px solid var(--border);
  display: flex; align-items: center; justify-content: center;
  flex-shrink: 0;
  transition: all var(--dur-fast) var(--ease-spring);
  background: var(--surface);
}
.check:hover { border-color: var(--success); }
.check.checked { background: var(--success); border-color: var(--success); transform: scale(1.05); }
.check:focus-visible,
.tree-toggle:focus-visible,
.card-action:focus-visible {
  outline: 2px solid var(--primary);
  outline-offset: 1px;
}
.tree-toggle, .card-action {
  display: flex; align-items: center; justify-content: center;
  flex-shrink: 0;
  width: 22px; height: 22px;
  border-radius: var(--radius-sm);
}
.tree-toggle { color: var(--text-secondary); }
.tree-toggle[aria-expanded="true"] svg { transform: rotate(90deg); }
.tree-toggle:hover { color: var(--q-color); background: var(--q-light); }
.card-action {
  color: var(--text-muted);
  opacity: 0;
  transition: opacity var(--dur-fast) var(--ease), background var(--dur-fast) var(--ease), color var(--dur-fast) var(--ease);
}
.task-card:hover .card-action,
.task-card:focus-within .card-action { opacity: 1; }
.card-action:hover { background: var(--danger-light); color: var(--danger); }
.card-action.edit:hover, .card-action.add-child:hover { background: var(--primary-light); color: var(--primary); }
.desc {
  font-size: 12px; color: var(--text-secondary);
  margin: 6px 0 0 26px; line-height: 1.5;
  display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden;
}
.stage { font-size: 11px; font-weight: 600; color: var(--primary); }
.stage[data-status="waiting"] { color: var(--warning); }
.stage[data-status="in_review"] { color: var(--success); }
.meta-row { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; margin-top: 5px; margin-left: 26px; }
.due { font-size: 11px; color: var(--text-muted); white-space: nowrap; }
.link-status { font-size: 11px; color: var(--primary); max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.link-status.waiting { color: var(--warning); }
.link-status:hover { text-decoration: underline; }
.rec { font-size: 11px; color: var(--text-muted); white-space: nowrap; }
.due.soon { color: var(--warning); font-weight: 600; }
.due.overdue { color: var(--danger); font-weight: 600; }
.due-move {
  font-size: 11px; padding: 1px 6px;
  border-radius: 8px; color: var(--q1); background: var(--q1-light);
}
.due-move:hover { filter: brightness(0.95); }

/* A nested card on a desktop can be narrower than a phone column. */
@container (max-width: 310px) {
  .card-body { padding: 7px 7px 5px 9px; }
  .card-top {
    flex-wrap: wrap;
    gap: 3px;
  }
  .tree-toggle { order: -3; width: 26px; height: 26px; }
  .task-number { order: -2; flex: 1 0 0; max-width: none; }
  .title {
    order: -1;
    flex: 0 0 100%;
    display: -webkit-box;
    -webkit-line-clamp: 3;
    -webkit-box-orient: vertical;
    white-space: normal;
    overflow-wrap: anywhere;
    line-height: 1.35;
  }
  .check { width: 22px; height: 22px; margin-right: auto; }
  .card-action { width: min(28px, 22%); height: 28px; opacity: 1; }
  .card-action svg { width: 15px; height: 15px; }
  .desc, .meta-row { margin: 3px 0 0; overflow-wrap: anywhere; }
  .meta-row { gap: 4px 6px; }
  .rec, .due { white-space: normal; }
}

</style>
