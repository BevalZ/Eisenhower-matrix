import { describe, expect, it } from "vitest";
import type { Task } from "./types";
import { isThirdLevelChild, taskTreeRows } from "./taskTree";

function task(id: number, parent: number | null = null, display = String(id)): Task {
  return {
    id, display_id: display, title: String(id), description: "", quadrant: 1,
    priority: 50, importance_score: 3, urgency_score: 3, done: false,
    created_at: 1, completed_at: null, due_at: null,
    plan: parent == null ? null : {
      parent_id: parent, child_ids: [], depends_on_ids: [], related_ids: [],
      dependent_ids: [], blocked_by_ids: [], canceled_dependency_ids: [],
    },
  };
}

describe("taskTreeRows", () => {
  const tasks = [
    task(4, 3, "14.2.1.1"), task(2, 14, "14.2"), task(9),
    task(3, 2, "14.2.1"), task(8, 14, "14.10"), task(14),
  ];
  const visible = (collapsed: number[]) => taskTreeRows(tasks, new Set(collapsed));

  it("keeps root and sibling order and preserves existing display numbers", () => {
    const rows = visible([]);
    expect(rows.map(row => [row.task.display_id, row.depth])).toEqual([
      ["9", 0], ["14", 0], ["14.2", 1], ["14.2.1", 2], ["14.2.1.1", 3], ["14.10", 1],
    ]);
    expect(rows[4].task).toBe(tasks[0]);
    expect(tasks.map(t => t.id)).toEqual([4, 2, 9, 3, 8, 14]);
  });

  it("retains nested collapse choices when an ancestor is reopened", () => {
    const collapsed = new Set([14, 2]);
    expect(taskTreeRows(tasks, collapsed).map(r => r.task.id)).toEqual([9, 14]);
    collapsed.delete(14);
    const open = taskTreeRows(tasks, collapsed);
    expect(open.map(r => r.task.id)).toEqual([9, 14, 2, 8]);
    expect(open[2]).toMatchObject({ hasChildren: true, collapsed: true });
    expect(visible([4])).toEqual(visible([]));
  });

  it("keeps children of absent parents visible with their own subtree", () => {
    const rows = taskTreeRows([tasks[0], tasks[3]], new Set([2]));
    expect(rows.map(r => [r.task.id, r.depth])).toEqual([[3, 0], [4, 1]]);
    expect(taskTreeRows([], new Set())).toEqual([]);
  });

  it("never loses cyclic or self-parented records", () => {
    const broken = [task(1, 2), task(2, 1), task(3, 3), task(4, 1)];
    const rows = taskTreeRows(broken, new Set([1]));
    expect(rows.map(r => r.task.id).sort()).toEqual([1, 2, 3, 4]);
    expect(rows.every(r => !r.hasChildren && r.depth === 0)).toBe(true);
  });

  it("walks and collapses a 20,000-level chain without recursion", () => {
    const chain = Array.from({ length: 20_000 }, (_, i) => task(i + 1, i || null));
    const rows = taskTreeRows(chain, new Set());
    expect(rows).toHaveLength(chain.length);
    expect(rows[chain.length - 1].depth).toBe(chain.length - 1);
    expect(taskTreeRows(chain, new Set([3]))).toHaveLength(3);
  });
});

describe("isThirdLevelChild", () => {
  it("only flags adding a child to a second-level parent, even if ancestors are hidden", () => {
    const root = task(14);
    const parent = task(2, 14, "14.10");
    const child = task(3, 2, "14.10.1");
    const all = new Map([root, parent, child].map(t => [t.id, t]));
    expect(taskTreeRows([parent], new Set([14]))[0].depth).toBe(0);
    expect(isThirdLevelChild(null, all)).toBe(false);
    expect(isThirdLevelChild(root.id, all)).toBe(false);
    expect(isThirdLevelChild(parent.id, all)).toBe(true);
    expect(isThirdLevelChild(child.id, all)).toBe(false);
  });

  it("does not infer a level from missing links or cyclic data", () => {
    const all = new Map([task(2, 1), task(3, 4), task(4, 3)].map(t => [t.id, t]));
    for (const id of [undefined, 1, 2, 3, 4]) expect(isThirdLevelChild(id, all)).toBe(false);
  });
});
