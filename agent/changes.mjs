import { readFileSync } from "node:fs";
import { compactTask, pageInfo, revision } from "./reads.mjs";

const changesSql = readFileSync(new URL("./changes.sql", import.meta.url), "utf8");
const reset = () => ({
  reset_required: true, code: "RESET_REQUIRED", changes: [], count: 0, next_cursor: null, change_cursor: null,
  message: "变更位置已失效，请按原范围重新读取一致分页清单",
});

// Always run inside a read snapshot. Page cursors bind the upper bound;
// only the last page can advance the caller's durable baseline.
export function changes(db, query) {
  if (!query.since) throw new Error("请提供首次一致查询返回的 change_cursor 作为 since");
  const scope = query.group_id || null;
  const { epoch, rev, oldest } = revision(db);
  const since = Number(query.since.split(".")[1]);
  if (!Number.isSafeInteger(since) || since < oldest || since > rev || query.since !== epoch + "." + since) return reset();
  let page;
  try {
    page = pageInfo(db, "/v1/changes", { ...query, consistent: "true" });
  } catch (error) {
    if (error.message.startsWith("STALE_CURSOR")) return reset();
    throw error;
  }
  const { limit, offset } = page;
  let rows = [];
  if (since < rev) {
    const gap = db.stmt("SELECT count(*) AS n,max(kind='reset') AS reset FROM agent_changes WHERE seq>? AND seq<=?").get(since, rev);
    if (gap.reset || gap.n !== rev - since) return reset();
    rows = db.stmt(changesSql).all(since, rev, scope, limit + 1, offset);
  }
  const more = rows.length > limit;
  if (more) rows.pop();
  const cards = new Map(db.getTasksByIds(rows.filter(r => r.id != null).map(r => r.id)).map(t => [t.id,t]));
  const items = rows.map(r => {
    const item = { kind: r.kind, uid: r.uid, action: r.removed ? "remove" : "upsert" };
    if (r.removed) return item;
    if (r.kind === "group") {
      item.group = db.stmt("SELECT uid,name,goal,archived_at,updated_at,updated_by FROM task_groups WHERE uid=?").get(r.uid);
    } else {
      const task = cards.get(r.id);
      item.direct = Boolean(r.direct);
      item.notes_changed = Boolean(r.note_changed);
      item.task = { ...compactTask(task), task_uid: r.uid, updated_at: task.updated_at };
      if (task.origin_id != null) item.task.origin_id = task.origin_id;
    }
    return item;
  });
  const { next_cursor, change_cursor } = page.end(more);
  return { reset_required: false, generated_at: page.now, refresh_time_filters: true, count: items.length,
    changes: items, next_cursor, change_cursor: more ? null : change_cursor };
}
