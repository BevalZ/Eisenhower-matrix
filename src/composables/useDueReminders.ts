import { onBeforeUnmount, onMounted, ref, watch, type Ref } from "vue";
import type { Quadrant, Task } from "../types";
import { QUADRANT_META } from "../types";
import { dueState, urgentTarget } from "../due";
import { useToast } from "./useToast";

const STORE_KEY = "due-reminded";
const DESKTOP_WINDOW_MS = 60 * 60 * 1000;

/** Keys like "uid-or-id:due_at:soon" that were already announced. */
function loadSeen(): Set<string> {
  try {
    return new Set(JSON.parse(localStorage.getItem(STORE_KEY) ?? "[]"));
  } catch {
    return new Set();
  }
}

function saveSeen(seen: Set<string>) {
  try {
    // check() prunes deleted/completed tasks and old deadlines before persisting.
    localStorage.setItem(STORE_KEY, JSON.stringify([...seen]));
  } catch {
    /* storage unavailable */
  }
}

function canDesktopNotify(enabled?: Ref<boolean>): boolean {
  return Boolean(
    enabled?.value &&
      typeof Notification !== "undefined" &&
      Notification.permission === "granted",
  );
}

/**
 * A clock that ticks every minute, plus one in-app reminder per task when its
 * deadline comes within 48 hours and again when it passes. When hidden and desktop
 * notifications are enabled & granted, also fires one system notification within 1 hour
 * of a deadline or upon becoming overdue.
 */
export function useDueReminders(
  tasks: Ref<Task[]>,
  move: (task: Task, q: Quadrant) => void,
  ready: Ref<boolean>,
  desktopNotify?: Ref<boolean>,
) {
  const now = ref(Date.now());
  const { show } = useToast();
  const seen = loadSeen();
  let timer: ReturnType<typeof setInterval> | undefined;

  function check(updateClock = true) {
    if (!ready.value) return;
    const isHidden = document.hidden;
    if (isHidden && !canDesktopNotify(desktopNotify)) return;
    const currentNow = Date.now();
    let hasDated = false;
    let changed = false;
    const activeKeys = new Set<string>();
    for (const task of tasks.value) {
      if (task.due_at == null) continue;
      hasDated = true;
      if (task.done || task.status === "canceled") continue;
      const prefix = `${task.id}:${task.due_at}:`;
      activeKeys.add(`${prefix}soon`);
      activeKeys.add(`${prefix}overdue`);
      activeKeys.add(`${prefix}d-soon`);
      activeKeys.add(`${prefix}d-overdue`);

      if (isHidden) {
        const remain = task.due_at - currentNow;
        if (remain > DESKTOP_WINDOW_MS) continue;
        const kind = remain <= 0 ? "d-overdue" : "d-soon";
        const key = prefix + kind;
        if (seen.has(key)) continue;
        seen.add(key);
        changed = true;
        try {
          new Notification(
            kind === "d-overdue" ? "任务已过截止时间" : "任务即将在 1 小时内截止",
            { body: `[${QUADRANT_META[task.quadrant].name}] ${task.title}` },
          );
        } catch {
          /* notification blocked */
        }
        continue;
      }

      const state = dueState(task.due_at, currentNow);
      if (state === "later") continue;
      const key = prefix + state;
      if (seen.has(key)) continue;
      seen.add(key);
      changed = true;
      const target = urgentTarget(task, currentNow);
      show(state === "overdue" ? `「${task.title}」已过截止时间` : `「${task.title}」将在 48 小时内截止`, {
        kind: state === "overdue" ? "error" : "info",
        duration: 10_000,
        action: target ? { label: `移到${QUADRANT_META[target].name}`, run: () => move(task, target) } : undefined,
      });
    }
    if (!isHidden && updateClock && hasDated) now.value = currentNow;
    for (const key of seen) {
      if (!activeKeys.has(key)) { seen.delete(key); changed = true; }
    }
    if (changed) saveSeen(seen);
  }

  function updateTimer() {
    clearInterval(timer);
    if (!document.hidden) {
      check(true);
      timer = setInterval(() => check(true), 60_000);
    } else if (canDesktopNotify(desktopNotify)) {
      check(false);
      timer = setInterval(() => check(false), 120_000);
    }
  }

  onMounted(() => {
    updateTimer();
    document.addEventListener("visibilitychange", updateTimer);
  });
  onBeforeUnmount(() => {
    clearInterval(timer);
    document.removeEventListener("visibilitychange", updateTimer);
  });
  if (desktopNotify) {
    watch(desktopNotify, updateTimer);
  }
  watch(
    () => {
      if (!ready.value) return "pending";
      let signature = "";
      for (const task of tasks.value) {
        if (task.due_at == null) continue;
        signature += `${task.id}:${task.due_at}:${task.done ? 1 : 0}:${task.status};`;
      }
      return signature;
    },
    () => check(false),
  );

  return { now };
}
