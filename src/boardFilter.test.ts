import { describe, expect, it } from "vitest";
import {
  buildBoardFilterPredicate,
  emptyBoardFilter,
  isBoardFilterActive,
  matchesBoardFilter,
} from "./boardFilter";
import type { Task } from "./types";

function makeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: 1,
    title: "发布季度总结报告",
    description: "包含营收与客户留存数据",
    quadrant: 1,
    priority: 80,
    importance_score: 3.5,
    urgency_score: 3.5,
    done: false,
    created_at: 1_000,
    completed_at: null,
    due_at: null,
    recurrence: null,
    ...overrides,
  };
}

describe("boardFilter", () => {
  const now = new Date(2026, 4, 15, 10, 0, 0, 0).getTime();

  it("treats empty filter as inactive with null predicate", () => {
    const f = emptyBoardFilter();
    expect(isBoardFilterActive(f)).toBe(false);
    expect(buildBoardFilterPredicate(f, now)).toBeNull();
    expect(matchesBoardFilter(makeTask(), f, now)).toBe(true);
  });

  it("supports space-separated multi-term AND matching across title and description", () => {
    const t = makeTask();
    expect(matchesBoardFilter(t, { ...emptyBoardFilter(), query: "季度 留存" }, now)).toBe(true);
    expect(matchesBoardFilter(t, { ...emptyBoardFilter(), query: "季度 预算" }, now)).toBe(false);
  });

  it("filters by onlyUndone, dueTodayOrOverdue, and quadrant", () => {
    const overdue = makeTask({ id: 1, due_at: now - 3600_000, quadrant: 2 });
    const dueToday = makeTask({ id: 2, due_at: now + 3600_000, quadrant: 1 });
    const tomorrow = makeTask({ id: 3, due_at: now + 36 * 3600_000, quadrant: 2 });
    const doneOverdue = makeTask({ id: 4, due_at: now - 3600_000, done: true, quadrant: 1 });

    const fDue = { ...emptyBoardFilter(), dueTodayOrOverdue: true };
    expect(matchesBoardFilter(overdue, fDue, now)).toBe(true);
    expect(matchesBoardFilter(dueToday, fDue, now)).toBe(true);
    expect(matchesBoardFilter(tomorrow, fDue, now)).toBe(false);
    expect(matchesBoardFilter(doneOverdue, fDue, now)).toBe(false);

    const fUndoneQ2 = { ...emptyBoardFilter(), onlyUndone: true, quadrant: 2 as const };
    expect(matchesBoardFilter(overdue, fUndoneQ2, now)).toBe(true);
    expect(matchesBoardFilter(dueToday, fUndoneQ2, now)).toBe(false);
    expect(matchesBoardFilter(doneOverdue, fUndoneQ2, now)).toBe(false);
  });

  it("matches #tag search terms case-insensitively alongside other keywords", () => {
    const tagged = makeTask({ title: "重构支付网关 #支付 #Backend", description: "" });
    expect(matchesBoardFilter(tagged, { ...emptyBoardFilter(), query: "#支付" }, now)).toBe(true);
    expect(matchesBoardFilter(tagged, { ...emptyBoardFilter(), query: "#backend 网关" }, now)).toBe(true);
    expect(matchesBoardFilter(tagged, { ...emptyBoardFilter(), query: "#前端" }, now)).toBe(false);
  });
});
