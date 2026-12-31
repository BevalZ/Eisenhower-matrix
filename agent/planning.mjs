import fs from "node:fs";
import { isActionable } from "./workspace.mjs";

const SCOPED_EDGES = fs.readFileSync(new URL("./scoped-edges.sql", import.meta.url), "utf8");
const EDGES = fs.readFileSync(new URL("./task-edges.sql", import.meta.url), "utf8");
export const proposalActions = JSON.parse(fs.readFileSync(new URL("./proposal-actions.json", import.meta.url), "utf8"));

export function proposalAction({ action = "create", task_id }) {
  if (typeof action !== "string" || !Object.hasOwn(proposalActions, action)) {
    throw new Error("不支持的提案操作，请核对 action 或升级服务。");
  }
  if (action === "restore" && (!Number.isSafeInteger(task_id) || task_id < 1)) {
    throw new Error("恢复提案需要原任务的整数 task_id。");
  }
  // Older popups could relabel a restore as create while retaining the target.
  if (action === "create" && task_id != null) throw new Error("新增提案不能指定 task_id，请核对操作并升级小窗。");
  return action;
}

export function hasLinks(input) {
  return ["parent_id", "depends_on_ids", "related_ids"].some((key) => input[key] !== undefined);
}

export function registerRef(refs, key, id) {
  if (key == null) return;
  if (typeof key !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(key) || refs.has(key)) {
    throw new Error("ref 必须是本批唯一的 1–64 位字母、数字、下划线或短横线");
  }
  refs.set(key, id);
}

// Called inside the same transaction as the task write. Omitted fields survive
// edits, including on old clients that know nothing about links.
export function writeLinks(db, id, input, refs, stamp, device) {
  if (!hasLinks(input)) return;
  const lookup = db.stmt("SELECT uid, links FROM tasks WHERE id = ? AND deleted_at IS NULL");
  const row = lookup.get(id);
  if (!row) throw new Error(`任务 #${id} 不存在或已被删除`);
  const links = JSON.parse(row.links ?? "{}");
  function uidOf(value) {
    const other = typeof value === "string" && value.startsWith("@") ? refs.get(value.slice(1)) : value;
    if (!Number.isSafeInteger(other) || other <= 0) {
      throw new Error("关联任务必须是有效 ID 或本批前面已创建的 @ref");
    }
    if (other === id) throw new Error("任务不能关联自己");
    const target = lookup.get(other);
    if (!target) throw new Error(`关联任务 #${other} 不存在或已被删除`);
    return target.uid;
  }
  function resolveList(values) {
    if (!Array.isArray(values)) throw new Error("任务关系列表必须是数组，清空请传 []");
    return [...new Set(values.map(uidOf))].sort();
  }
  const save = (taskId, value) => {
    const encoded = value.parent_uid || value.depends_on_uids?.length || value.related_uids?.length
      ? JSON.stringify(value) : null;
    db.stmt("UPDATE tasks SET links = ?, updated_at = ?, updated_by = ? WHERE id = ?")
      .run(encoded, stamp, device, taskId);
  };
  if (input.parent_id !== undefined) {
    links.parent_uid = input.parent_id === null ? null : uidOf(input.parent_id);
  }
  if (input.depends_on_ids !== undefined) links.depends_on_uids = resolveList(input.depends_on_ids);
  if (input.related_ids !== undefined) {
    // A related pair is visible and editable from either side. Keep one owner
    // per edge and remove incoming references explicitly when unlinked.
    const wanted = new Set(resolveList(input.related_ids));
    const incoming = db.stmt(`SELECT id, uid, links FROM tasks WHERE links IS NOT NULL
      AND EXISTS (SELECT 1 FROM json_each(links, '$.related_uids') WHERE value = ?)`).all(row.uid);
    for (const other of incoming) {
      if (wanted.delete(other.uid)) continue;
      const prev = JSON.parse(other.links);
      prev.related_uids = prev.related_uids.filter((uid) => uid !== row.uid);
      save(other.id, prev);
    }
    links.related_uids = [...wanted];
  }
  save(id, links);
  db.stmt("INSERT OR REPLACE INTO settings (key, value) VALUES ('links_changed_at', ?)").run(String(stamp));
}

function sortedIds(ids) {
  return [...new Set(ids)].sort((a, b) => a - b);
}

// A blocked tail can lead into a cycle without being part of it. Follow the
// first unresolved prerequisite, then report only the repeated part of the path.
function cycleMessage(nodes, refs) {
  let id = Infinity;
  for (const [key, node] of nodes) if (node.remaining) id = Math.min(id, key);
  const seen = new Map();
  const path = [];
  while (!seen.has(id)) {
    seen.set(id, path.length);
    path.push(id);
    id = nodes.get(id).plan.blocked_by_ids.find((other) => nodes.get(other).remaining);
  }
  const aliases = new Map(Array.from(refs ?? [], ([name, key]) => [key, "@" + name]));
  const cycle = path.slice(seen.get(id), seen.get(id) + 12).map((key) => aliases.get(key) ?? "#" + key);
  if (path.length - seen.get(id) > 12) cycle.push("…");
  cycle.push(cycle[0]);
  return "前置任务与父子层级不能形成循环，等待顺序为 " + cycle.join(" → ");
}

// Read only direct relationships, including IDs outside the current result page.
// A full cycle check is needed only when writing links, including hidden ones.
export function buildPlans(db, validate = false, refs, parents, ids) {
  const nodes = new Map();
  function node(id) {
    if (!nodes.has(id)) {
      nodes.set(id, {
        plan: {
          parent_id: null, depends_on_ids: [], related_ids: [], child_ids: [],
          dependent_ids: [], blocked_by_ids: [],
        },
      });
    }
    return nodes.get(id).plan;
  }
  const edges = ids && !validate ? db.stmt(SCOPED_EDGES).iterate(JSON.stringify(ids)) : db.stmt(EDGES).iterate();
  for (const edge of edges) {
    // Hidden edges reserve the same number for the recycle bin and restore.
    if (parents && edge.child_slot != null) {
      parents.set(edge.source_id, { id: edge.target_id, slot: edge.child_slot });
    }
    if (edge.hidden && !validate) continue;
    const { source_id: from, target_id: to } = edge;
    if (from === to) throw new Error("任务不能关联自己");
    const source = node(from);
    if (edge.kind === "external") {
      source.blocked_outside_scope = true;
      continue;
    }
    const target = node(to);
    if (edge.kind === "parent") {
      source.parent_id = to;
      target.child_ids.push(from);
      if (validate || edge.pending) target.blocked_by_ids.push(from);
    } else if (edge.kind === "dependency") {
      source.depends_on_ids.push(to);
      target.dependent_ids.push(from);
      if (validate || edge.pending) source.blocked_by_ids.push(to);
      if (edge.pending && edge.canceled) (source.canceled_dependency_ids ??= []).push(to);
    } else {
      source.related_ids.push(to);
      target.related_ids.push(from);
    }
  }

  for (const { plan } of nodes.values()) {
    if (plan.canceled_dependency_ids) plan.canceled_dependency_ids = sortedIds(plan.canceled_dependency_ids);
    for (const key of ["child_ids", "depends_on_ids", "dependent_ids", "related_ids", "blocked_by_ids"]) {
      if (plan[key].length > 1) plan[key] = sortedIds(plan[key]);
    }
  }
  if (!validate) return nodes;

  const ready = [];
  for (const [id, item] of nodes) {
    for (const other of item.plan.blocked_by_ids) (nodes.get(other).successors ??= []).push(id);
    item.remaining = item.plan.blocked_by_ids.length;
    if (!item.remaining) ready.push(id);
  }
  for (let i = 0; i < ready.length; i++) {
    for (const next of nodes.get(ready[i]).successors ?? []) {
      if (--nodes.get(next).remaining === 0) ready.push(next);
    }
  }
  if (ready.length !== nodes.size) throw new Error(cycleMessage(nodes, refs));
}

export function planReader(db, ids) {
  const parents = new Map();
  const nodes = buildPlans(db, false, undefined, parents, ids);
  return task => {
    task.plan = nodes.get(task.id)?.plan ?? null;
    if (parents.has(task.id)) task.display_id = displayId(task.id, parents);
  };
}

export function attachPlans(db, tasks) {
  if (tasks.length) tasks.forEach(planReader(db, tasks.length <= 100 ? tasks.map(t => t.id) : undefined));
  return tasks;
}

// Resolve the full path even for a one-row query. Never coerce 14.10 to 14.1.
function displayId(id, parents) {
  const slots = [];
  for (let parent; (parent = parents.get(id)); ) {
    if (slots.length >= parents.size) throw new Error("父子层级不能形成循环");
    slots.push(parent.slot);
    id = parent.id;
  }
  slots.push(id);
  return slots.reverse().join(".");
}

// Only describe the touched tasks and their affected neighbors. Provisional
// IDs exist for this simulation only, never as handles for later writes.
export function previewChanges(before, after, createdIds, touchedIds, page, newGroup) {
  const previous = new Map(before.map((t) => [t.id, t]));
  const projected = new Map(after.map((t) => [t.id, t]));
  const touched = new Set(touchedIds);
  const ids = new Set([...previous.keys(), ...projected.keys()]);
  const describe = (t) => !t ? null : {
    display_id: t.display_id,
    status: t.status, actionable: isActionable(t), note_count: t.note_count,
    group_id: newGroup && t.group_id === newGroup ? "@new" : t.group_id, archived: t.archived_at != null || t.group_archived_at != null, origin_id: t.origin_id,
    state: t.status === "canceled" ? "canceled" : t.done ? "done" : t.plan?.blocked_by_ids.length ? "blocked" : "ready",
    quadrant: t.quadrant, priority: t.priority, due_at: t.due_at, plan: t.plan,
  };
  const changes = [];
  for (const id of ids) {
    const old = previous.get(id);
    const next = projected.get(id);
    if (!touched.has(id) && old && next && old.display_id === next.display_id && old.origin_id === next.origin_id &&
        old.group_archived_at === next.group_archived_at && JSON.stringify(old.plan) === JSON.stringify(next.plan)) continue;
    changes.push({ id, title: (next ?? old).title, before: describe(old), after: describe(next) });
  }
  changes.sort((a, b) => Number(touched.has(b.id)) - Number(touched.has(a.id)) || a.id - b.id);
  return {
    preview: true, provisional_ids: createdIds,
    affected_count: changes.length, offset: page.offset, next_cursor: page.finish(changes.length),
    direct_count: changes.filter(c => touched.has(c.id)).length,
    unlocked_count: changes.filter(c => c.before?.state === "blocked" && c.after?.actionable).length,
    changes: changes.slice(page.offset, page.offset + 40),
  };
}
