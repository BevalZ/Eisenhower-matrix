import { policy, checkGroup, deny } from "./access.mjs";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { brief, compactTask, revision } from "./reads.mjs";
import { changes } from "./changes.mjs";

const reviewSql = readFileSync(new URL("./handoff-reviews.sql",import.meta.url),"utf8");
const textFields = ["goal","progress","pending","result","next"];
function ids(values, limit, session = false) {
  const list = values ?? [];
  if (!Array.isArray(list) || list.length > limit || new Set(list).size !== list.length ||
      list.some(v => typeof v !== "string" || !v.trim() || [...v].length > 256 ||
        (session && !/^[A-Za-z0-9_-]+$/.test(v)))) throw new Error("交接引用无效或重复");
  return list;
}

function tracked(db, group, uids) {
  return db.stmt(`SELECT j.value AS uid,t.id FROM json_each(?) j LEFT JOIN tasks t
    ON t.uid=j.value AND t.group_uid=? AND t.deleted_at IS NULL ORDER BY j.key`).all(JSON.stringify(uids),group);
}

export function saveHandoff(db,input,bridge = false) {
  const { group_id: group, change_cursor: baseline, expected_version: expected } = input;
  if (typeof group !== "string" || !group.trim()) throw new Error("请指定任务组");
  if (input.clear != null && typeof input.clear !== "boolean") throw new Error("clear 必须为布尔值");
  db.conn.exec("BEGIN IMMEDIATE");
  try {
    if (bridge) {
      const access = policy(db);
      if (access.mode !== "direct") deny();
      checkGroup(access,group);
    }
    if (!db.stmt("SELECT 1 FROM task_groups WHERE uid=?").get(group)) throw new Error("任务组不存在");
    const { epoch, rev } = revision(db);
    if (baseline !== epoch + "." + rev) throw new Error("STALE_HANDOFF 看板已变化，请重新读取并核对交接");
    const prior = db.stmt("SELECT version FROM agent_handoffs WHERE group_uid=?").get(group);
    if ((prior?.version ?? null) !== (expected ?? null)) throw new Error("HANDOFF_CONFLICT 已有其他交接，请重新读取");
    if (input.clear) {
      if (!prior) throw new Error("没有可清除的交接");
      db.stmt("DELETE FROM agent_handoffs WHERE group_uid=?").run(group);
      db.conn.exec("COMMIT");
      return { cleared: true, group_id: group };
    }
    // Whitelist fields instead of serializing arbitrary client input.
    const payload = {};
    for (const field of textFields) {
      const text = input[field] ?? "";
      if (typeof text !== "string" || [...text].length > 1000) throw new Error("每项交接内容最多 1000 字");
      payload[field] = text.trim();
    }
    if (!textFields.some(k => payload[k])) throw new Error("请填写交接内容");
    payload.task_uids = ids(input.task_uids, 20);
    payload.session_ids = ids(input.session_ids, 8, true);
    if (tracked(db,group,payload.task_uids).some(r => r.id == null)) throw new Error("请核对交接中引用的组内任务");
    const version = randomUUID();
    const saved_at = db.stmt("SELECT max(?,coalesce(max(saved_at)+1,0)) AS stamp FROM agent_handoffs").get(Date.now()).stamp;
    db.stmt("INSERT OR REPLACE INTO agent_handoffs(group_uid,version,saved_at,baseline,payload) VALUES(?,?,?,?,?)")
      .run(group,version,saved_at,baseline,JSON.stringify(payload));
    db.conn.exec("COMMIT");
    return { saved: true, group_id: group, version, saved_at, change_cursor: baseline };
  } catch (error) { db.conn.exec("ROLLBACK"); throw error; }
}

// Caller owns the read snapshot. Reading never acknowledges changes or writes.
export function resumeHandoff(db, query) {
  const group_id = query.group_id ?? db.stmt("SELECT group_uid FROM agent_handoffs ORDER BY saved_at DESC,group_uid LIMIT 1").get()?.group_uid;
  if (!group_id) return { found:false };
  const group = db.stmt("SELECT uid,name,goal,archived_at FROM task_groups WHERE uid=?").get(group_id);
  if (!group) throw new Error("任务组不存在");
  const saved = db.stmt("SELECT * FROM agent_handoffs WHERE group_uid=?").get(group_id);
  const current = brief(db,{ group_id });
  const base = { found: !!saved, group, brief: current, change_cursor: current.change_cursor };
  if (!saved) return base;
  const payload = JSON.parse(saved.payload);
  const links = tracked(db,group_id,payload.task_uids);
  const byId = new Map(db.getTasksByIds(links.map(l => l.id).filter(id => id != null)).map(t => [t.id,t]));
  const tasks = links.map(({uid,id}) => {
    const t = byId.get(id);
    return t ? { ...compactTask(t), task_uid:uid, updated_at:t.updated_at } : { task_uid:uid, unavailable:true };
  });
  const reviews = db.stmt(reviewSql).all(JSON.stringify(payload.session_ids),Date.now()-2592000000)
    .map(r => JSON.parse(r.receipt));
  const delta = changes(db,{ since:saved.baseline, group_id, limit:"20" });
  return { ...base, handoff: { ...payload, version:saved.version, saved_at:saved.saved_at, change_cursor:saved.baseline },
    tasks, reviews, delta };
}
