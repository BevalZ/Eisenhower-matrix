import { describe, expect, it } from "vitest";
import { compareTasks, planDrop } from "./ordering";
import { taskTreeRows } from "./taskTree";
import { treeDropTarget } from "./treeOrdering";
import type { Task } from "./types";

function task(id: number, priority: number, parent_id?: number): Task {
  return {
    id, priority, quadrant: 1, title: String(id), description: "", importance_score: -1, urgency_score: -1,
    done: false, created_at: 0, completed_at: null, due_at: null,
    plan: parent_id == null ? null : {
      parent_id, child_ids: [], blocked_by_ids: [], related_ids: [], dependent_ids: [], depends_on_ids: [],
    },
  };
}

describe("tree drop slots", () => {
  // Priority order interleaves the two trees, and the two children of #1 are tied.
  const tasks = [
    task(1, 80), task(2, 20, 1), task(3, 99, 2), task(4, 20, 1), task(5, 0, 4),
    task(6, 70), task(7, 90, 6),
  ].sort(compareTasks);
  const visible = (collapsed: number[] = []) => taskTreeRows(tasks, new Set(collapsed));
  const ids = (list: Task[]) => list.map(t => t.id);

  it("skips descendants as one branch and snaps to visible root boundaries", () => {
    const target = treeDropTarget(visible(), 6)!;
    expect(target.origin).toBe(5);
    expect(ids(target.rows.map(r => r.task))).toEqual([1, 2, 3, 4, 5]);
    expect(ids(target.siblings)).toEqual([1]);
    expect([0, 1, 3, 5].map(target.slotAt)).toEqual([0, 5, 5, 5]);
    expect(treeDropTarget(visible([2, 4]), 6)?.slots).toEqual([0, 3]);
  });

  it("limits drag and keyboard moves to the same parent and preserves descendant priorities", () => {
    const target = treeDropTarget(visible(), 2)!;
    expect(target).toMatchObject({ origin: 1, depth: 1, slots: [1, 3] });
    expect([0, 1, 2, 3, 4, 5].map(target.slotAt)).toEqual([1, 1, 3, 3, 3, 3]);
    expect(ids(target.siblings)).toEqual([4]);
    const moves = planDrop(tasks.find(t => t.id === 2)!, 1, target.siblings, 1);
    expect(moves.map(m => m.id)).toEqual([2]);
    const reordered = tasks.map(t => ({ ...t, ...moves.find(m => m.id === t.id) })).sort(compareTasks);
    expect(taskTreeRows(reordered, new Set()).map(r => r.task.id)).toEqual([1, 4, 5, 2, 3, 6, 7]);
    expect(treeDropTarget(visible([1]), 2)).toBeNull();
    expect(treeDropTarget(visible(), 3)?.slots).toEqual([2]);
  });

  it("handles a destination containing both ancestors and children of a moving task", () => {
    const moving = task(2, 10, 1);
    moving.quadrant = 2;
    const projected = taskTreeRows([...tasks.filter(t => t.id !== 2), moving], new Set());
    const target = treeDropTarget(projected, 2)!;
    expect(target.slots).toEqual([1, 3]);
    expect(ids(target.siblings)).toEqual([4]);
    expect(target.rows.map(r => r.task.id)).toEqual([1, 4, 5, 6, 7]);
    expect(planDrop(moving, 1, target.siblings, 1)).toEqual([{ id: 2, quadrant: 1, priority: 10 }]);
  });
});
