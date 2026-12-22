import { describe, expect, it } from "vitest";
import {
  localDayKey,
  markDailyTriagePrompted,
  selectDailyTriage,
  shouldPromptDailyTriage,
} from "./triage";
import type { Task } from "./types";

function makeTask(id: number, overrides: Partial<Task> = {}): Task {
  return {
    id,
    title: `Task ${id}`,
    description: "",
    quadrant: 2,
    priority: 50,
    importance_score: 3,
    urgency_score: 2,
    done: false,
    created_at: 1000,
    completed_at: null,
    due_at: null,
    recurrence: null,
    ...overrides,
  };
}

describe("daily triage", () => {
  const now = new Date(2026, 4, 15, 9, 30, 0, 0).getTime();

  it("partitions escalations (Q2->Q1, Q4->Q3), overdue, dueToday, and top-5 Q1 focus", () => {
    const tasks: Task[] = [
      makeTask(1, { quadrant: 2, due_at: now + 12 * 3600_000 }), // Q2 soon -> escalate Q1 + dueToday
      makeTask(2, { quadrant: 4, due_at: now - 3600_000 }), // Q4 overdue -> escalate Q3 + overdue
      makeTask(3, { quadrant: 1, priority: 95, due_at: now + 2 * 3600_000 }), // Q1 dueToday
      makeTask(4, { quadrant: 1, priority: 90 }),
      makeTask(5, { quadrant: 1, priority: 85 }),
      makeTask(6, { quadrant: 1, priority: 80 }),
      makeTask(7, { quadrant: 1, priority: 75 }),
      makeTask(8, { quadrant: 1, priority: 70 }),
      makeTask(9, { quadrant: 2, due_at: now - 7200_000, done: true }), // done ignored
    ];

    const bucket = selectDailyTriage(tasks, now);
    expect(bucket.escalations.map((e) => [e.task.id, e.target])).toEqual([
      [2, 3],
      [1, 1],
    ]);
    expect(bucket.overdue.map((t) => t.id)).toEqual([2]);
    expect(bucket.dueToday.map((t) => t.id)).toEqual([3, 1]);
    expect(bucket.q1Focus.map((t) => t.id)).toEqual([3, 4, 5, 6, 7]);
    expect(bucket.totalActionable).toBe(3);
  });

  it("gates first-open daily prompt via local day key and setting", () => {
    const mem = new Map<string, string>();
    const storage = {
      getItem: (k: string) => mem.get(k) ?? null,
      setItem: (k: string, v: string) => void mem.set(k, v),
    };
    const urgentTasks = [makeTask(1, { quadrant: 2, due_at: now + 3600_000 })];

    expect(shouldPromptDailyTriage(urgentTasks, false, now, storage)).toBeNull();
    expect(shouldPromptDailyTriage([makeTask(2)], true, now, storage)).toBeNull();
    expect(shouldPromptDailyTriage(urgentTasks, true, now, storage)?.totalActionable).toBe(1);

    markDailyTriagePrompted(now, storage);
    expect(shouldPromptDailyTriage(urgentTasks, true, now, storage)).toBeNull();

    const tomorrow = now + 24 * 3600_000;
    expect(localDayKey(tomorrow)).not.toBe(localDayKey(now));
    expect(shouldPromptDailyTriage(urgentTasks, true, tomorrow, storage)?.totalActionable).toBe(1);
  });
});
