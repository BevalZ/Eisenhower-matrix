import { lowerBound } from "./ordering";
import type { TaskTreeRow } from "./taskTree";
import type { Task } from "./types";

/**
 * Remove the moving branch from a visible preorder traversal. Only sibling priorities
 * are comparable. Each gap between siblings is a slot in the remaining visible rows.
 */
export function treeDropTarget(rows: TaskTreeRow[], id: number) {
  const origin = rows.findIndex(row => row.task.id === id);
  if (origin < 0) return null;
  const depth = rows[origin].depth;
  let start = origin;
  while (start > 0 && rows[start - 1].depth >= depth) start--;
  let end = origin + 1;
  while (end < rows.length && rows[end].depth > depth) end++;
  const remaining = rows.slice(0, origin).concat(rows.slice(end));

  const siblings: Task[] = [];
  const slots: number[] = [];
  let i = start;
  for (; i < remaining.length && remaining[i].depth >= depth; i++) {
    if (remaining[i].depth === depth) {
      siblings.push(remaining[i].task);
      slots.push(i);
    }
  }
  slots.push(i);
  return {
    rows: remaining, depth, siblings, slots, origin,
    // Passing a sibling's midpoint passes its entire branch, even if it is expanded.
    slotAt(index: number) {
      return slots[lowerBound(siblings.length, j => slots[j] >= index)];
    },
  };
}
