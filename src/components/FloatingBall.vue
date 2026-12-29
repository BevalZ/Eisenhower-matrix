<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { useAppEvent } from "../composables/useAppEvent";
import { createRefreshQueue } from "../refreshQueue";
import type { BallSummary } from "../types";

/** Moving farther than this (CSS px) with the button held turns a press into a drag. */
const DRAG_THRESHOLD = 4;

const pressed = ref(false);
const summary = ref<BallSummary | null>(null);
let start: { x: number; y: number } | null = null;
let refreshTimer: ReturnType<typeof setInterval> | undefined;

const refresh = createRefreshQueue(
  () => invoke<BallSummary>("get_ball_summary"),
  (value) => { summary.value = value; },
);

function refreshSummary() {
  // onVisibility requests a fresh summary when the ball becomes visible.
  if (!document.hidden) void refresh.request().catch(() => {});
}

useAppEvent("tasks-changed", refreshSummary);

const badge = computed(() => {
  const s = summary.value;
  if (!s) return null;
  if (s.overdue > 0) return { count: s.overdue > 99 ? "99+" : String(s.overdue), kind: "overdue" };
  if (s.q1_pending > 0) return { count: s.q1_pending > 99 ? "99+" : String(s.q1_pending), kind: "q1" };
  return null;
});

const tooltip = computed(() => {
  const s = summary.value;
  const lines: string[] = [];
  if (s) {
    const parts: string[] = [];
    if (s.q1_pending > 0) parts.push(`重要且紧急 ${s.q1_pending}`);
    if (s.overdue > 0) parts.push(`已逾期 ${s.overdue}`);
    parts.push(`待办共 ${s.total_pending}`);
    lines.push(parts.join(" · "));
    if (s.top_tasks.length) {
      s.top_tasks.slice(0, 3).forEach((t, i) => {
        const title = t.title.length > 26 ? `${t.title.slice(0, 26)}…` : t.title;
        lines.push(`${i + 1}. [Q${t.quadrant}] ${title}`);
      });
    } else {
      lines.push("暂无待办任务");
    }
  }
  lines.push("左键打开主窗 · 右键极速录入 · 中键迷你窗 · 按住拖动");
  return lines.join("\n");
});

// A native drag region starts the OS move loop on mousedown, and on Windows that loop
// swallows the mouseup, so a plain click could never restore the window. Start the
// drag only once the pointer moves; a release without moving is a click.
function onMouseDown(e: MouseEvent) {
  if (e.button === 1) {
    e.preventDefault();
    void invoke("open_agent_popup", { payload: null }).catch(() => {});
    return;
  }
  if (e.button !== 0) return;
  start = { x: e.clientX, y: e.clientY };
  pressed.value = true;
  window.addEventListener("mousemove", onMouseMove);
  window.addEventListener("mouseup", onMouseUp);
}

function onMouseMove(e: MouseEvent) {
  if (!start) return;
  if (!(e.buttons & 1)) {
    endPress(); // released somewhere we didn't hear about
    return;
  }
  if (Math.hypot(e.clientX - start.x, e.clientY - start.y) < DRAG_THRESHOLD) return;
  endPress();
  getCurrentWindow().startDragging();
}

function onMouseUp(e: MouseEvent) {
  const click = start !== null && e.button === 0;
  endPress();
  if (click) restore();
}

function endPress() {
  start = null;
  pressed.value = false;
  window.removeEventListener("mousemove", onMouseMove);
  window.removeEventListener("mouseup", onMouseUp);
}

function restore() {
  void invoke("restore_from_ball");
}

function openQuickCapture() {
  void invoke("open_quick_capture_from_ball").catch(() => restore());
}

function onVisibility() {
  clearInterval(refreshTimer);
  if (!document.hidden) {
    refreshSummary();
    refreshTimer = setInterval(refreshSummary, 60_000);
  }
}

onMounted(() => {
  onVisibility();
  document.addEventListener("visibilitychange", onVisibility);
});

onBeforeUnmount(() => {
  endPress();
  clearInterval(refreshTimer);
  document.removeEventListener("visibilitychange", onVisibility);
});

// Enter / Space; mouse clicks (detail > 0) are handled on mouseup.
function onClick(e: MouseEvent) {
  if (e.detail === 0) restore();
}
</script>

<template>
  <div class="ball-window" @contextmenu.prevent="openQuickCapture">
    <button
      type="button"
      class="floating-ball"
      :class="{ pressed, urgent: badge?.kind === 'overdue' }"
      :title="tooltip"
      aria-label="打开主窗口（右键极速录入）"
      @mousedown="onMouseDown"
      @click="onClick"
    >
      <svg width="24" height="24" viewBox="0 0 20 20" fill="none" aria-hidden="true">
        <rect x="1" y="1" width="8" height="8" rx="1.5" fill="white" opacity="0.95"/>
        <rect x="11" y="1" width="8" height="8" rx="1.5" fill="white" opacity="0.75"/>
        <rect x="1" y="11" width="8" height="8" rx="1.5" fill="white" opacity="0.75"/>
        <rect x="11" y="11" width="8" height="8" rx="1.5" fill="white" opacity="0.55"/>
      </svg>
      <span v-if="badge" class="badge" :class="badge.kind">{{ badge.count }}</span>
    </button>
  </div>
</template>

<style scoped>
.ball-window {
  height: 100%;
  display: flex;
  align-items: center;
  justify-content: center;
}
/* 54px ball in the 64px window leaves 5px margin for shadow + corner badge without clipping */
.floating-ball {
  position: relative;
  width: 54px;
  height: 54px;
  border-radius: 50%;
  background: linear-gradient(135deg, #3457d5, #6c5ce7);
  display: flex;
  align-items: center;
  justify-content: center;
  box-shadow: 0 1px 3px rgba(0, 0, 0, 0.3);
  user-select: none;
  -webkit-user-select: none;
}
.floating-ball.urgent {
  background: linear-gradient(135deg, #d93848, #6c5ce7);
}
/* The OS move loop can leave :active stuck after a drag; press feedback uses .pressed */
.floating-ball:active {
  transform: none;
}
.floating-ball.pressed {
  transform: scale(0.95);
}
.badge {
  position: absolute;
  top: -2px;
  right: -2px;
  min-width: 18px;
  height: 18px;
  padding: 0 4px;
  border-radius: 999px;
  font-size: 10px;
  font-weight: 700;
  line-height: 18px;
  text-align: center;
  color: #fff;
  border: 1.5px solid #fff;
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.25);
  font-variant-numeric: tabular-nums;
}
.badge.q1 {
  background: #f59e0b;
}
.badge.overdue {
  background: #ef4444;
}
</style>
