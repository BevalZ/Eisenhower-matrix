<script setup lang="ts">
import { computed, ref } from "vue";
import type { Quadrant, Task } from "../types";
import { QUADRANT_META } from "../types";
import { dueLabel, dueState, urgentTarget } from "../due";

import { statusNames, stage } from "../taskWorkspace";
import { parentNumber, taskNumber } from "../taskNumber";

const dateTimeFmt = new Intl.DateTimeFormat(undefined, { dateStyle: "short", timeStyle: "medium" });

const props = defineProps<{ task: Task; ghost?: boolean; now?: number; enter?: boolean; selected?: boolean }>();
const emit = defineEmits<{
  toggle: [id: number];
  remove: [id: number];
  select: [id: number];
  "pointer-down": [e: PointerEvent, task: Task];
  "move-to": [task: Task, quadrant: Quadrant];
  nudge: [task: Task, delta: -1 | 1];
  edit: [task: Task];
}>();

function onDblClick(e: MouseEvent) {
  if (!(e.target as HTMLElement).closest("button")) emit("edit", props.task);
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
const entering = ref(props.enter !== false);
function onAnimationEnd(e: AnimationEvent) {
  if (e.target === e.currentTarget) entering.value = false;
}
const label = computed(
  () =>
    `#${taskNumber(props.task)} ${props.task.title}，${meta.value.name}，优先级 ${Math.round(props.task.priority)}${props.task.done ? "，已完成" : ""}`,
);

function onPointerDown(e: PointerEvent) {
  if ((e.target as HTMLElement).closest("button")) return;
  if (e.ctrlKey || e.metaKey) {
    e.preventDefault();
    emit("select", props.task.id);
    return;
  }
  emit("pointer-down", e, props.task);
}

function onKeyDown(e: KeyboardEvent) {
  if (e.target !== e.currentTarget || e.ctrlKey || e.metaKey) return;
  if (!e.altKey && ["1", "2", "3", "4"].includes(e.key)) {
    e.preventDefault();
    emit("move-to", props.task, Number(e.key) as Quadrant);
  } else if (e.altKey && (e.key === "ArrowUp" || e.key === "ArrowDown")) {
    e.preventDefault();
    emit("nudge", props.task, e.key === "ArrowUp" ? -1 : 1);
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
    v-if="ghost"
    class="task-card ghost"
    :class="{ done: task.done }"
    :style="{ '--q-color': meta.color, '--q-light': meta.bg }"
    aria-hidden="true"
  >
    <div class="accent"></div>
    <div class="card-body">
      <div class="card-top">
        <span class="check" :class="{ checked: task.done }"></span>
        <span class="task-number">#{{ taskNumber(task) }}</span>
        <span class="title">{{ task.title }}</span>
      </div>
      <p v-if="task.description" class="desc">{{ task.description }}</p>
      <div v-if="due || recText || relationLabel || task.note_count || stage(task) !== 'pending'" class="meta-row">
        <span v-if="stage(task) !== 'pending'" class="stage" :data-status="task.status">{{ statusNames[stage(task)] }}</span>
        <button v-if="task.note_count" class="link-status" title="查看备注" @click="emit('edit', task)">备注 {{ task.note_count }}</button>
        <span v-if="relationLabel" class="rec">{{ relationLabel }}</span>
        <span v-if="due" class="due" :class="due.state">{{ due.label }}</span>
        <span v-if="recText" class="rec">↻ {{ recText }}</span>
      </div>
    </div>
  </div>
  <div
    v-else
    class="task-card"
    :data-task-id="task.id"
    :class="{ done: task.done, entering, selected }"
    :style="{ '--q-color': meta.color, '--q-light': meta.bg }"
    role="listitem"
    tabindex="0"
    :aria-label="label"
    aria-describedby="board-keyboard-help"
    @pointerdown="onPointerDown"
    @keydown="onKeyDown"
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
        <button class="del edit" aria-label="编辑任务" title="编辑（Enter / 双击）" @click="emit('edit', task)">
          <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round">
            <path d="M8.2 1.8l2 2L4 10H2V8z"/>
          </svg>
        </button>
        <button class="del" aria-label="删除任务" @click="emit('remove', task.id)">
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
/* min-height keeps the ghost (no delete button) exactly as tall as the card */
.card-top { display: flex; align-items: center; gap: 8px; min-height: 22px; }
.task-number {
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  color: var(--text-secondary);
  max-width: 32%;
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
.del:focus-visible {
  outline: 2px solid var(--primary);
  outline-offset: 1px;
}
.del {
  display: flex; align-items: center; justify-content: center;
  width: 22px; height: 22px;
  border-radius: var(--radius-sm);
  color: var(--text-muted);
  opacity: 0;
  transition: opacity var(--dur-fast) var(--ease), background var(--dur-fast) var(--ease), color var(--dur-fast) var(--ease);
}
.task-card:hover .del,
.task-card:focus-within .del { opacity: 1; }
.del:hover { background: var(--danger-light); color: var(--danger); }
.del.edit:hover { background: var(--primary-light); color: var(--primary); }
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
.link-status { font-size: 11px; color: var(--primary); }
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

@media (max-width: 720px) {
  /* Two narrow columns leave too little room for a title beside three controls. */
  .card-body { padding: 7px 7px 5px 9px; }
  .card-top {
    display: grid;
    grid-template-columns: minmax(24px, 1fr) 28px 28px;
    grid-template-rows: auto 28px;
    gap: 3px;
  }
  .title {
    grid-column: 1 / -1;
    grid-row: 1;
    display: -webkit-box;
    -webkit-line-clamp: 3;
    -webkit-box-orient: vertical;
    white-space: normal;
    overflow-wrap: anywhere;
    line-height: 1.35;
  }
  .check { width: 22px; height: 22px; }
  .del { width: 28px; height: 28px; opacity: 1; }
  .del svg { width: 15px; height: 15px; }
  .desc, .meta-row { margin: 3px 0 0; overflow-wrap: anywhere; }
  .meta-row { gap: 4px 6px; }
  .rec, .due { white-space: normal; }
}

</style>
