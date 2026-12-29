import { stage, actionable } from "./taskWorkspace";
import { matchesTaskTerm } from "./taskNumber";
import type { Quadrant, Task, TaskStatus } from "./types";

export interface BoardFilter {
  query: string;
  status: TaskStatus | "";
  group: string;
  onlyUndone: boolean;
  readiness: "all" | "ready" | "blocked" | "actionable";
  dueTodayOrOverdue: boolean;
  quadrant: Quadrant | null;
}

export function emptyBoardFilter(): BoardFilter {
  return {
    query: "",
    status: "",
    group: "",
    onlyUndone: false,
    readiness: "all",
    dueTodayOrOverdue: false,
    quadrant: null,
  };
}

export function isBoardFilterActive(filter: BoardFilter): boolean {
  return (
    filter.query.trim().length > 0 ||
    Boolean(filter.status || filter.group) ||
    filter.onlyUndone ||
    filter.readiness !== "all" ||
    filter.dueTodayOrOverdue ||
    filter.quadrant !== null
  );
}

export function endOfLocalDay(nowMs: number): number {
  const d = new Date(nowMs);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate(), 23, 59, 59, 999).getTime();
}

export function buildBoardFilterPredicate(
  filter: BoardFilter,
  nowMs = Date.now(),
): ((task: Task) => boolean) | null {
  if (!isBoardFilterActive(filter)) return null;
  const { status, group, readiness } = filter;
  const terms = filter.query
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  const dayEnd = filter.dueTodayOrOverdue ? endOfLocalDay(nowMs) : 0;

  return (task: Task) => {
    if (filter.quadrant !== null && task.quadrant !== filter.quadrant) return false;
    if (filter.onlyUndone && task.done) return false;
    if (status && stage(task) !== status) return false;
    if (group && (task.group_id ?? "none") !== group) return false;
    if (readiness === "actionable" && !actionable(task)) return false;
    if ((readiness === "ready" || readiness === "blocked") && (task.done || (readiness === "blocked") !== Boolean(task.plan?.blocked_by_ids.length))) return false;
    if (filter.dueTodayOrOverdue) {
      if (task.done || task.due_at == null || task.due_at > dayEnd) return false;
    }
    if (terms.length > 0) {
      const hay = `${task.title} ${task.description}`.toLowerCase();
      for (const term of terms) {
        if (!matchesTaskTerm(task, term, hay)) return false;
      }
    }
    return true;
  };
}

export function matchesBoardFilter(task: Task, filter: BoardFilter, nowMs = Date.now()): boolean {
  const pred = buildBoardFilterPredicate(filter, nowMs);
  return pred ? pred(task) : true;
}
