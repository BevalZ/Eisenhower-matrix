import type { Task, TaskStatus } from "./types";

export const statusNames = {
  pending: "待处理", in_progress: "进行中", waiting: "等待反馈", in_review: "待验收", done: "已完成", canceled: "已取消",
} satisfies Record<TaskStatus, string>;

export const statusEnglish = {
  pending: "Pending", in_progress: "In Progress", waiting: "Waiting", in_review: "In Review", done: "Done", canceled: "Canceled",
} satisfies Record<TaskStatus, string>;

export function stage(task: Task): TaskStatus {
  return task.done ? "done" : task.status ?? "pending";
}

export function archived(task: Task) {
  return task.archived_at != null || task.group_archived_at != null;
}

export function onBoard(task: Task) {
  return stage(task) !== "canceled" && !archived(task);
}

export function isBlocked(task: Task) {
  return Boolean(task.plan?.blocked_by_ids.length || task.plan?.blocked_outside_scope);
}

export function actionable(task: Task) {
  const status = stage(task);
  return (status === "pending" || status === "in_progress") && !archived(task) && !isBlocked(task);
}

export function groupProgress(tasks: Task[]) {
  let done = 0, canceled = 0, ready = 0, blocked = 0;
  for (const t of tasks) {
    if (stage(t) === "canceled") canceled++;
    else if (t.done) done++;
    else if (actionable(t)) ready++;
    else if (isBlocked(t)) blocked++;
  }
  return { done, total: tasks.length - canceled, ready, blocked, canceled };
}

export function confirmCompletion(task: Task, count = task.plan?.blocked_by_ids.length) {
  if (!count) return true;
  return window.confirm(`「${task.title}」仍在等待 ${count} 项。只完成当前任务？`);
}

export const noteKinds = { progress: "进展", decision: "决策", retrospective: "复盘" };
export interface NoteInput {
  body: string;
  kind: keyof typeof noteKinds;
  reusable: boolean;
}
export interface TaskNote extends NoteInput {
  uid: string;
  author: "user" | "agent";
  created_at: number;
  updated_at: number;
  updated_by: string;
}
export interface TaskGroup {
  uid: string;
  name: string;
  goal: string;
  archived_at: number | null;
  updated_at: number;
}
export interface StatusEvent {
  id: number;
  kind: string;
  old_value: TaskStatus;
  new_value: TaskStatus;
  created_at: number;
}
