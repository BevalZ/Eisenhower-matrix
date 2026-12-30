import { toRaw } from "vue";
import type { Task, TaskPlan } from "./types";

// Compile-time coverage: adding a Task field requires including it in reconciliation.
export const TASK_FIELDS = Object.keys({
  status: true, note_count: true, group_id: true, archived_at: true, group_archived_at: true,
  updated_at: true, has_origin: true, origin_id: true,
  id: true, display_id: true, title: true, description: true, quadrant: true, priority: true,
  importance_score: true, urgency_score: true, done: true, created_at: true,
  completed_at: true, due_at: true, recurrence: true, plan: true,
} satisfies Record<keyof Task, true>) as (keyof Task)[];

const PLAN_FIELDS = Object.keys({
  parent_id: true, canceled_dependency_ids: true, blocked_outside_scope: true,
  child_ids: true, depends_on_ids: true, dependent_ids: true, related_ids: true, blocked_by_ids: true,
} satisfies Record<keyof TaskPlan, true>) as (keyof TaskPlan)[];

// Plans arrive as fresh JSON. Compare their scalars and ordered ID lists without
// serializing proxies or depending on the key order of the two bridges.
function samePlan(a: Task["plan"], b: Task["plan"]): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  for (const key of PLAN_FIELDS) {
    const x = a[key], y = b[key];
    if (x === y) continue;
    if (!Array.isArray(x) || !Array.isArray(y) || x.length !== y.length) return false;
    for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return false;
  }
  return true;
}

function fieldDiffers(row: Task, next: Task, key: keyof Task): boolean {
  return row[key] !== next[key] && (key !== "plan" || !samePlan(row.plan, next.plan));
}

/** True when any field of `next` differs from `current`. */
export function fieldsDiffer(current: Task, next: Task): boolean {
  const row = toRaw(current);
  for (const key of TASK_FIELDS) if (fieldDiffers(row, next, key)) return true;
  return false;
}

/** Write through Vue, preserving plan subscribers during unrelated edits. */
export function patchTask(current: Task, next: Task): boolean {
  const row = toRaw(current);
  let changed = false;
  for (const key of TASK_FIELDS) {
    if (fieldDiffers(row, next, key) && key in next) {
      Reflect.set(current, key, next[key]);
      changed = true;
    }
  }
  return changed;
}

/** Preserve reactive task objects (and the array on a no-op refresh). */
export function reconcileTasks(current: Task[], incoming: Task[], onChange?: () => void): Task[] {
  const rows = toRaw(current);
  if (!rows.length && incoming.length) {
    onChange?.();
    return incoming;
  }
  if (rows.length === incoming.length && rows.every((row, i) => row.id === incoming[i].id)) {
    let changed = false;
    for (let i = 0; i < rows.length; i++) {
      if (fieldsDiffer(rows[i], incoming[i])) {
        patchTask(current[i], incoming[i]);
        changed = true;
      }
    }
    if (changed) onChange?.();
    return current;
  }

  // Only membership or order changes need an index and a replacement array.
  const byId = new Map(current.map((task) => [task.id, task]));
  const next = incoming.map((task) => {
    const existing = byId.get(task.id);
    if (!existing) return task;
    patchTask(existing, task);
    return existing;
  });
  onChange?.();
  return next;
}
