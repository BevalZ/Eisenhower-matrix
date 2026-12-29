import { describe, expect, it } from "vitest";
import {
  localDayKey,
  markDailyTriagePrompted,
  selectDailyTriage,
  shouldPromptDailyTriage,
} from "./triage";
import { compareTasks } from "./ordering";
import type { Quadrant, Task } from "./types";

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

  it("counts exactly the dialog's actionable IDs without inspecting plans or ranking cards", () => {
    const tasks = [
      makeTask(1, { due_at: now - 1 }),
      makeTask(2, { due_at: now, quadrant: 1 }),
      makeTask(3, { due_at: now + 48 * 3600_000, quadrant: 4 }),
      makeTask(4, { due_at: now + 48 * 3600_000 + 1 }),
      makeTask(5, { due_at: now + 24 * 3600_000, quadrant: 3 }),
      makeTask(6, { done: true, due_at: now - 1 }),
      makeTask(7),
    ];
    const expected = selectDailyTriage(tasks, now).totalActionable;
    expect(expected).toBe(3);
    for (const t of tasks) {
      Object.defineProperty(t, "plan", { get() { throw new Error("unexpected plan access"); } });
      Object.defineProperty(t, "priority", { get() { throw new Error("unexpected ranking"); } });
    }
    expect(shouldPromptDailyTriage(tasks, true, now, null)?.totalActionable).toBe(expected);
  });

  it("preserves the same five Q1 tasks as the board with ties and waiting items", () => {
    const tasks = Array.from({ length: 1500 }, (_, id) => makeTask(id, {
      quadrant: (id % 4 + 1) as Quadrant,
      done: id % 11 === 0,
      priority: (id * 73) % 101,
      due_at: id % 7 === 0 ? now + 1000 : null,
      plan: id % 3 === 0 ? {
        parent_id: null, related_ids: [], depends_on_ids: [], child_ids: [], dependent_ids: [],
        blocked_by_ids: id % 5 === 0 ? [99] : [],
      } : null,
    }));
    const q1 = tasks.filter((t) => !t.done && t.quadrant === 1).sort(compareTasks).slice(0, 5);
    for (const rows of [tasks, [...tasks].reverse(), [...tasks].sort(compareTasks)]) {
      const result = selectDailyTriage(rows, now);
      expect(result.q1Focus).toEqual(q1);
    }
  });
});
