import { urgentTarget } from "./due";
import { endOfLocalDay } from "./boardFilter";
import { compareTasks } from "./ordering";
import type { Quadrant, Task } from "./types";

export interface EscalationItem {
  task: Task;
  target: Quadrant;
}

export interface DailyTriageBucket {
  escalations: EscalationItem[];
  overdue: Task[];
  dueToday: Task[];
  q1Focus: Task[];
  totalActionable: number;
}

const DAILY_TRIAGE_STORAGE_KEY = "daily_triage_prompted_day";

export function localDayKey(nowMs = Date.now()): string {
  const d = new Date(nowMs);
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${d.getFullYear()}-${m}-${day}`;
}

// Only five cards are displayed. Most candidates need one comparison with
// the current cutoff, even when the input isn't in board order.
function keepFive(list: Task[], task: Task, compare: (a: Task, b: Task) => number) {
  if (list.length === 5) {
    if (compare(task, list[4]) >= 0) return;
    list.pop();
  }
  let i = list.length;
  while (i > 0 && compare(task, list[i - 1]) < 0) i--;
  list.splice(i, 0, task);
}

export function selectDailyTriage(tasks: Task[], nowMs = Date.now()): DailyTriageBucket {
  const dayEnd = endOfLocalDay(nowMs);
  const escalations: EscalationItem[] = [];
  const overdue: Task[] = [];
  const dueToday: Task[] = [];
  const q1Pending: Task[] = [];
  const seenActionable = new Set<number>();
  for (const task of tasks) {
    if (task.done || task.status === "canceled") continue;
    const target = urgentTarget(task, nowMs);
    if (target) {
      escalations.push({ task, target });
      seenActionable.add(task.id);
    }
    if (task.due_at != null) {
      if (task.due_at < nowMs) {
        overdue.push(task);
        seenActionable.add(task.id);
      } else if (task.due_at <= dayEnd) {
        dueToday.push(task);
        seenActionable.add(task.id);
      }
    }
    if (task.quadrant === 1) keepFive(q1Pending, task, compareTasks);
  }

  escalations.sort((a, b) => (a.task.due_at ?? Infinity) - (b.task.due_at ?? Infinity));
  overdue.sort((a, b) => (a.due_at ?? Infinity) - (b.due_at ?? Infinity));
  dueToday.sort((a, b) => (a.due_at ?? Infinity) - (b.due_at ?? Infinity));

  return {
    escalations,
    overdue,
    dueToday,
    q1Focus: q1Pending,
    totalActionable: seenActionable.size,
  };
}

export function shouldPromptDailyTriage(
  tasks: Task[],
  enabled: boolean,
  nowMs = Date.now(),
  storage: Pick<Storage, "getItem"> | null = typeof localStorage !== "undefined" ? localStorage : null,
): Pick<DailyTriageBucket, "totalActionable"> | null {
  if (!enabled) return null;
  const today = localDayKey(nowMs);
  try {
    if (storage?.getItem(DAILY_TRIAGE_STORAGE_KEY) === today) return null;
  } catch {
    /* ignore storage failures */
  }
  // The startup toast only shows a count. Defer ranking and sorting until
  // the user opens the dialog, and count overlapping categories only once.
  const dayEnd = endOfLocalDay(nowMs);
  const ids = new Set<number>();
  for (const task of tasks) {
    if (task.done || task.status === "canceled" || task.due_at == null) continue;
    if (task.due_at <= dayEnd || urgentTarget(task, nowMs)) ids.add(task.id);
  }
  return ids.size ? { totalActionable: ids.size } : null;
}

export function markDailyTriagePrompted(
  nowMs = Date.now(),
  storage: Pick<Storage, "setItem"> | null = typeof localStorage !== "undefined" ? localStorage : null,
): void {
  try {
    storage?.setItem(DAILY_TRIAGE_STORAGE_KEY, localDayKey(nowMs));
  } catch {
    /* ignore storage failures */
  }
}
