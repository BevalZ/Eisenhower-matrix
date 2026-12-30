import { randomUUID } from "node:crypto";

export const statuses = ["pending", "in_progress", "waiting", "in_review", "done", "canceled"];

export function isActionable(task) {
  return ["pending", "in_progress"].includes(task.status) && task.archived_at == null &&
    task.group_archived_at == null && !task.plan?.blocked_by_ids.length && !task.plan?.blocked_outside_scope;
}

export function nextStatus(current, status, done) {
  if (status != null) {
    if (!statuses.includes(status)) throw new Error("无效的任务状态");
    if (done != null && done !== (status === "done")) throw new Error("status 与 done 冲突");
    return status;
  }
  if (done === true) return "done";
  return done === false && current === "done" ? "pending" : current;
}

export function createGroup(db, op, stamp, device) {
  const name = op.title?.trim() ?? "";
  const goal = op.description ?? "";
  if (!name || [...name].length > 100 || [...goal].length > 2000) {
    throw new Error("组名应为 1–100 字，目标最多 2000 字");
  }
  const uid = randomUUID();
  db.stmt("INSERT INTO task_groups(uid,name,goal,updated_at,updated_by) VALUES(?,?,?,?,?)")
    .run(uid, name, goal, stamp, device);
  return uid;
}

export function archiveGroup(db, op, stamp, device) {
  if (!op.group_id) throw new Error("缺少 group_id");
  const archive = op.archived ?? true;
  if (archive && db.stmt("SELECT 1 FROM tasks WHERE group_uid=? AND deleted_at IS NULL AND status NOT IN ('done','canceled') LIMIT 1").get(op.group_id)) {
    throw new Error("组内还有未完成任务，无法归档");
  }
  if (!db.stmt("UPDATE task_groups SET archived_at=?,updated_at=?,updated_by=? WHERE uid=?")
    .run(archive ? stamp : null, stamp, device, op.group_id).changes) throw new Error("任务组不存在");
}

export function addAgentNote(db, id, note, stamp, device) {
  if (!note) throw new Error("缺少 note");
  const body = note.body?.trim();
  const kind = note.kind ?? "progress";
  if (!body || [...body].length > 10000) throw new Error("备注长度应为 1–10000 字");
  if (!["progress", "decision", "retrospective"].includes(kind)) throw new Error("无效的备注类型");
  if (note.reusable != null && typeof note.reusable !== "boolean") throw new Error("reusable 必须为布尔值");
  const result = db.stmt(`INSERT INTO task_comments(uid,task_uid,body,kind,author,reusable,created_at,updated_at,updated_by)
    SELECT ?,uid,?,?,'agent',?,?,?,? FROM tasks WHERE id=? AND deleted_at IS NULL`)
    .run(randomUUID(), body, kind, Number(note.reusable ?? false), stamp, stamp, device, id);
  if (!result.changes) throw new Error("任务不存在或已被删除");
}

export function applyFields(db, id, op, status, newGroup, stamp, device) {
  if (op.target_id != null && !db.stmt(`SELECT 1 FROM tasks WHERE id=? AND updated_at=?
    AND deleted_at IS NULL AND status NOT IN ('done','canceled')`).get(op.target_id, op.target_updated_at ?? null)) {
    throw new Error("拆分目标已变化，请重新预演");
  }
  if (op.group_id === undefined && op.archived == null && op.status == null && op.origin_id == null && op.target_id == null) return;
  const old = db.stmt("SELECT group_uid, archived_at FROM tasks WHERE id=?").get(id);
  let group = op.group_id === undefined ? old.group_uid : op.group_id;
  if (group === "@new") {
    if (!newGroup) throw new Error("请先创建任务组");
    group = newGroup;
  }
  const closed = ["done", "canceled"].includes(status);
  if (group !== null) {
    const target = db.stmt("SELECT archived_at FROM task_groups WHERE uid=?").get(group);
    if (!target) throw new Error("任务组不存在");
    if (target.archived_at !== null && (!closed || group !== old.group_uid)) {
      throw new Error("请先恢复已归档的任务组或移出该组");
    }
  }
  if (op.archived && !closed) throw new Error("仅可归档已完成或已取消的任务");
  const archived = !closed || op.archived === false ? null : old.archived_at ?? (op.archived ? stamp : null);
  let origin = null;
  if (op.origin_id != null) {
    if (op.origin_updated_at == null) throw new Error("缺少来源版本");
    origin = db.stmt("SELECT uid FROM tasks WHERE id=? AND status='done' AND deleted_at IS NULL AND updated_at=?")
      .get(op.origin_id, op.origin_updated_at)?.uid;
    if (!origin) throw new Error("来源任务已变化，请重新预演");
  }
  if (origin || op.target_id != null) {
    const duplicate = db.stmt(`SELECT 1 FROM tasks t JOIN tasks other ON t.id=?
      WHERE other.id<>t.id AND other.deleted_at IS NULL AND other.status<>'canceled'
      AND lower(trim(other.title))=lower(trim(t.title))
      AND ((? IS NOT NULL AND json_extract(other.links,'$.parent_uid')=(SELECT uid FROM tasks WHERE id=?))
        OR (? IS NULL AND ? IS NOT NULL AND other.group_uid=?)) LIMIT 1`)
      .get(id, op.target_id ?? null, op.target_id ?? null, op.target_id ?? null, group, group);
    if (duplicate) throw new Error("目标中已有同名步骤，请重新预演");
  }
  if (old.group_uid !== group || old.archived_at !== archived || origin) {
    db.stmt("UPDATE tasks SET group_uid=?, archived_at=?, origin_uid=COALESCE(?,origin_uid), updated_at=?,updated_by=? WHERE id=?")
      .run(group, archived, origin, stamp, device, id);
  }
}

export function initFields(db, id, op, stamp, device, newGroup) {
  const status = nextStatus("pending", op.status, false);
  if (status !== "pending") db.stmt("UPDATE tasks SET status=? WHERE id=?").run(status, id);
  applyFields(db, id, op, status, newGroup, stamp, device);
  return {
    status, updated_at: stamp, group_id: op.group_id === "@new" ? newGroup : op.group_id ?? null,
    note_count: 0, archived_at: null, group_archived_at: null,
    origin_id: op.origin_id ?? null, has_origin: op.origin_id != null,
  };
}
