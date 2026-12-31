import { readFileSync } from "node:fs";
import { similarCompleted } from "./history.mjs";
import { revision } from "./reads.mjs";

const sql = name => readFileSync(new URL("./history-" + name + ".sql", import.meta.url), "utf8");
const candidates = sql("candidates");
const labels = sql("labels");
const scope = sql("scope");

export function findHistory(db, input) {
  const target = input.task_id ? db.stmt("SELECT uid,title,group_uid AS group_id FROM tasks WHERE id=? AND deleted_at IS NULL")
    .get(Number(input.task_id)) : null;
  if (input.task_id && !target) throw new Error("目标任务不存在");
  const query = (input.q ?? target?.title ?? "").trim();
  if (!query) throw new Error("请输入 q 或当前任务 task_id");
  const range = [input.group_id || null, input.completed_after ?? null, input.completed_before ?? null];
  const labelRows = ids => db.stmt(labels).all(...range, JSON.stringify(ids));
  const number = query.replace(/^#/, "");
  let numbered = null;
  if (/^\d+(?:\.\d+)*$/.test(number)) {
    const id = db.lookupNumber(number);
    if (id && labelRows([id])[0]?.display_id === number) numbered = id;
  }
  const exact = /^#\d+(?:\.\d+)*$/.test(query);
  const tasks = [], notes = [], groups = new Map();
  if (!exact || numbered != null) {
    const params = [...range, target?.uid ?? null];
    if (exact) params.push(numbered);
    for (const row of db.stmt(candidates + (exact ? " AND t.id=?" : "")).iterate(...params)) {
      row.done = true;
      // Only the lookup above may score a number match. Resolve actual
      // display labels and child counts after ranking the top three.
      row.display_id = row.id === numbered ? number : number + "*";
      tasks.push(row);
      if (row.group_id) groups.set(row.group_id, row.group_name);
      if (row.notes !== "[]") {
        for (const body of JSON.parse(row.notes)) notes.push({ task_id: row.id, body, reusable: true });
      }
    }
  }
  const matches = similarCompleted(tasks, Array.from(groups, ([uid, name]) => ({ uid, name })), query, target, notes);
  if (!matches.length) return { count: 0, matches, message: "未找到历史依据" };
  const details = new Map(labelRows(matches.map(m => m.id)).map(row => [row.id, row]));
  for (const match of matches) {
    if (!details.has(match.id)) throw new Error("无法读取历史编号，请检查父子层级");
    Object.assign(match, details.get(match.id));
  }
  return { count: matches.length, matches };
}

export function historyScope(db, input) {
  const ids = db.stmt(scope).all(input.source_id ?? null, input.source_group_id ?? null, input.target_task_id ?? null,
    input.target_group_id ?? null, JSON.stringify(Object.values(input.dependency_map ?? {}))).map(r => r.id);
  const tasks = db.getTasksByIds(ids).map(t => ({
    id: t.id, display_id: t.display_id, title: t.title, quadrant: t.quadrant, group_id: t.group_id,
    done: t.done, status: t.status, archived_at: t.archived_at, group_archived_at: t.group_archived_at,
    updated_at: t.updated_at, origin_id: t.origin_id,
    plan: t.plan && { parent_id: t.plan.parent_id, child_ids: t.plan.child_ids,
      depends_on_ids: t.plan.depends_on_ids },
    ...(t.id === input.source_id && input.mode === "split" ? { description: t.description } : {}),
  }));
  const { epoch, rev } = revision(db);
  return { tasks, change_cursor: epoch + "." + rev };
}
