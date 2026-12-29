import { describe, expect, it } from "vitest";
import { actionable, archived, groupProgress, onBoard, stage } from "./taskWorkspace";
import { emptyBoardFilter, matchesBoardFilter } from "./boardFilter";
import { selectDailyTriage } from "./triage";
import type { Task, TaskStatus } from "./types";

function task(id: number, status: TaskStatus, fields: Partial<Task> = {}): Task {
  return {
    id, status, title: "任务 " + id, description: "", group_id: "release", quadrant: 2, priority: 40,
    done: status === "done", created_at: 10, completed_at: status === "done" ? 20 : null,
    due_at: 1000, importance_score: 2.5, urgency_score: 2.5, ...fields,
  };
}

describe("task workspace", () => {
  const blocked = task(1, "in_progress", { plan: {
    parent_id: null, child_ids: [], related_ids: [], depends_on_ids: [3], dependent_ids: [],
    blocked_by_ids: [3], canceled_dependency_ids: [3],
  } });
  const waiting = task(2, "waiting");
  const canceled = task(3, "canceled");
  const done = task(4, "done", { archived_at: 50 });
  const review = task(5, "in_review");
  const pending = task(6, "pending", { group_id: null });
  const active = task(7, "in_progress");
  const rows = [blocked, waiting, canceled, done, review, pending, active];

  it("keeps manual waiting, explicit blockers and actionable work distinct", () => {
    expect(rows.filter(actionable)).toEqual([pending, active]);
    expect(groupProgress(rows)).toEqual({ total: 6, done: 1, ready: 2, blocked: 1, canceled: 1 });
    expect(groupProgress([canceled])).toMatchObject({ total: 0, done: 0, canceled: 1 });
    expect(stage({ ...pending, status: undefined })).toBe("pending");
    expect(stage({ ...done, status: undefined })).toBe("done");
    expect(rows.filter(onBoard)).toEqual([blocked, waiting, review, pending, active]);
    expect(archived(task(8, "done", { group_archived_at: 123 }))).toBe(true);
    expect(selectDailyTriage(rows, 2000).overdue).not.toContain(canceled);
  });

  it("combines the selected group with status and readiness", () => {
    const filter = { ...emptyBoardFilter(), group: "release" };
    const board = rows.filter(onBoard);
    expect(board.filter(t => matchesBoardFilter(t, { ...filter, readiness: "ready" })))
      .toEqual([waiting, review, active]);
    expect(board.filter(t => matchesBoardFilter(t, { ...filter, readiness: "actionable" }))).toEqual([active]);
    expect(board.filter(t => matchesBoardFilter(t, { ...filter, status: "in_progress", readiness: "blocked" })))
      .toEqual([blocked]);
    expect(board.filter(t => matchesBoardFilter(t, { ...filter, group: "none" }))).toEqual([pending]);
  });
});
