import type { Quadrant, Task } from "./types";

const HOUR = 3_600_000;
/** Within this window a deadline counts as urgent (matches the AI's "24 to 48 hours"). */
export const SOON_MS = 48 * HOUR;

export type DueState = "overdue" | "soon" | "later";

export function dueState(dueAt: number, now: number): DueState {
  if (dueAt < now) return "overdue";
  return dueAt - now <= SOON_MS ? "soon" : "later";
}

/** Short label for a card, e.g. "已逾期", "今天 18:00", "明天 09:30", "10-03 12:00". */
export function dueLabel(dueAt: number, now: number): string {
  const d = new Date(dueAt);
  const time = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  if (dueAt < now) return "已逾期";
  const days = calendarDaysBetween(new Date(now), d);
  if (days === 0) return `今天 ${time}`;
  if (days === 1) return `明天 ${time}`;
  if (days === 2) return `后天 ${time}`;
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${time}`;
}

/**
 * Urgency changes with time: an unfinished task in a "not urgent" quadrant whose
 * deadline is near (or passed) belongs in the urgent row. Returns the suggested quadrant.
 */
export function urgentTarget(task: Task, now: number): Quadrant | null {
  if (task.done || task.status === "canceled" || task.due_at == null || dueState(task.due_at, now) === "later") return null;
  if (task.quadrant === 2) return 1;
  if (task.quadrant === 4) return 3;
  return null;
}

/** Whole local calendar days from `a` to `b`; rounding absorbs 23/25-hour DST days. */
export function calendarDaysBetween(a: Date, b: Date): number {
  const start = new Date(a.getFullYear(), a.getMonth(), a.getDate()).getTime();
  const end = new Date(b.getFullYear(), b.getMonth(), b.getDate()).getTime();
  return Math.round((end - start) / 86_400_000);
}

function pad(n: number): string {
  return String(n).padStart(2, "0");
}
