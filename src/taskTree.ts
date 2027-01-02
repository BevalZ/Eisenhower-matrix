import type { Task } from "./types";

export interface TaskTreeRow {
  task: Task;
  depth: number;
  hasChildren: boolean;
  collapsed: boolean;
}

/** Use the filtered, ordered tasks of one quadrant. A missing parent leaves its child visible. */
export function taskTreeRows(
  tasks: readonly Task[],
  collapsedIds: ReadonlySet<number>,
): TaskTreeRow[] {
  const ids = new Set(tasks.map(task => task.id));
  const children = new Map<number, Task[]>();
  const roots: Task[] = [];
  for (const task of tasks) {
    const parent = task.plan?.parent_id;
    if (parent == null || parent === task.id || !ids.has(parent)) {
      roots.push(task);
      continue;
    }
    const siblings = children.get(parent);
    if (siblings) siblings.push(task);
    else children.set(parent, [task]);
  }

  const rows: TaskTreeRow[] = [];
  const visited = new Set<number>();
  const stack: { task: Task; depth: number }[] = [];
  for (let i = roots.length - 1; i >= 0; i--) stack.push({ task: roots[i], depth: 0 });
  while (stack.length) {
    const { task, depth } = stack.pop()!;
    if (visited.has(task.id)) continue;
    visited.add(task.id);
    const nested = children.get(task.id);
    const hasChildren = Boolean(nested);
    // Mark hidden descendants as visited too, so only disconnected cycles reach the fallback.
    const hidden = depth < 0;
    const collapsed = hasChildren && collapsedIds.has(task.id);
    if (!hidden) rows.push({ task, depth, hasChildren, collapsed });
    if (!nested) continue;
    const childDepth = hidden || collapsed ? -1 : depth + 1;
    for (let i = nested.length - 1; i >= 0; i--) {
      stack.push({ task: nested[i], depth: childDepth });
    }
  }

  // A malformed cycle has no root. Keep those tasks accessible without inventing a hierarchy.
  if (visited.size < ids.size) {
    for (const task of tasks) {
      if (visited.has(task.id)) continue;
      visited.add(task.id);
      rows.push({ task, depth: 0, hasChildren: false, collapsed: false });
    }
  }
  return rows;
}

/** Check the full task index, independent of filtering, quadrant and collapse state. */
export function isThirdLevelChild(
  parentId: number | null | undefined,
  tasksById: ReadonlyMap<number, Task>,
): boolean {
  if (parentId == null) return false;
  const grandparentId = tasksById.get(parentId)?.plan?.parent_id;
  if (grandparentId == null) return false;
  const grandparent = tasksById.get(grandparentId);
  return grandparent !== undefined && grandparent.plan?.parent_id == null;
}
