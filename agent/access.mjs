// Shared by all standalone Bridge processes using this local database. Only
// the owner's settings UI can change the policy, never an HTTP or MCP call.
import { readFileSync } from "node:fs";
const scopeSql = readFileSync(new URL("./access-scope.sql", import.meta.url), "utf8");
const opsSql = readFileSync(new URL("./access-ops.sql", import.meta.url), "utf8");

export function deny(reason = "当前接入权限不允许此操作，请在桌面设置中核对模式和任务组") {
  const error = new Error("ACCESS_DENIED " + reason);
  error.statusCode = 403;
  throw error;
}

export function policy(db) {
  const row = db.stmt("SELECT mode,group_ids,version,epoch FROM agent_access CROSS JOIN agent_store").get();
  if (!row || !["direct", "read_only", "propose"].includes(row.mode)) deny();
  const groups = JSON.parse(row.group_ids);
  if (groups !== null && (!Array.isArray(groups) || groups.some(g => typeof g !== "string" || !g.trim()))) deny();
  const restricted = groups !== null;
  const limited = row.mode !== "direct" || restricted;
  const prefix = "r_" + row.epoch + "_" + row.version + "_";
  return { mode: row.mode, groups, version: row.version, restricted, limited, prefix };
}

export function describeAccess(db, access) {
  const groups = access.restricted ? db.stmt(`SELECT uid,name FROM task_groups
    WHERE uid IN (SELECT value FROM json_each(?)) ORDER BY name,uid`).all(JSON.stringify(access.groups)) : null;
  return { mode: access.mode, groups, group_ids: access.groups };
}

export function applyScope(db, access) {
  if (access.restricted) db.conn.exec(scopeSql);
}

// Positive lists for reduced access. New endpoints must explicitly opt in.
export function checkRoute(access, method, path, query, browser) {
  if (!access.limited) return;
  if (method === "GET") {
    if (!access.restricted && path !== "/v1/update/check") return;
    if (["/v1/health", "/v1/access", "/v1/tasks", "/v1/groups", "/v1/handoff", "/v1/duplicates/titles",
        "/v1/popup/state", "/v1/history/notes"].includes(path) ||
        /^\/v1\/tasks\/\d+(\/(events|notes))?$/.test(path) || path.startsWith("/v1/popup/session/")) return;
    if (path === "/v1/changes" && access.groups.includes(query.group_id)) return;
    if (["/v1/context", "/v1/triage"].includes(path) && query.view === "brief") return;
    deny("限定任务组时请使用 view=brief 或指定已授权的任务组，不能读取全局数据");
  }
  if (method === "POST") {
    if (["/v1/history/find","/v1/history/scope","/v1/popup","/v1/popup/close"].includes(path)) return;
    if (browser && path === "/v1/popup/submit") return;
    if (access.mode !== "read_only" && ["/v1/tasks/preview","/v1/popup/preview"].includes(path)) return;
    if (access.mode === "direct" && ["/v1/tasks/batch","/v1/handoff"].includes(path)) return;
  }
  deny(access.mode === "direct" ? "限定任务组时请使用组内批量操作或提案" : undefined);
}

export function checkOps(db, access, ops, review = false) {
  if (access.mode === "read_only" || (!review && access.mode !== "direct")) deny();
  if (!access.restricted) return;
  if (!Array.isArray(ops) || ops.some(op => !op || typeof op.action !== "string" ||
      [op.id, op.task_id, op.origin_id, op.target_id].some(id => id != null && !Number.isSafeInteger(id)))) deny();
  const canonical = ops.map(op => ({ ...op, action: op.action.trim().toLowerCase() }));
  if (!db.stmt(opsSql).get(JSON.stringify(canonical)).ok) deny("操作或关联超出授权组，请在主看板核对");
}

export function checkGroup(access, group) {
  if (access.restricted && !access.groups.includes(group)) deny();
}

export function checkIds(db, access, ids) {
  if (!access.restricted || !ids.length) return;
  const outside = db.stmt(`SELECT 1 FROM json_each(?) j WHERE NOT EXISTS(
    SELECT 1 FROM tasks t WHERE t.id=j.value AND t.group_uid IN (SELECT value FROM json_each(?))) LIMIT 1`)
    .get(JSON.stringify(ids), JSON.stringify(access.groups));
  if (outside) deny();
}

// Scope also applies to the side effects and previous results of idempotent
// requests. In particular, completing a recurrence can spawn an ungrouped row.
export function checkResult(db, access, result) {
  if (!access.restricted) return;
  if (result.created_group_ids?.length) deny();
  if (result.spawned_tasks?.length) deny("周期任务会产生未分组的下一项，请在主看板完成");
  checkIds(db, access, [...result.created_ids, ...result.updated_ids, ...result.deleted_ids, ...result.restored_ids]);
}

// A desktop change can commit while an independent service is waiting for
// the writer lock. Check legacy routes under the same lock as the mutations.
export function directMutation(db, write) {
  db.conn.exec("BEGIN IMMEDIATE");
  try {
    if (policy(db).limited) deny();
    const value = write();
    db.conn.exec("COMMIT");
    return value;
  } catch (error) {
    db.conn.exec("ROLLBACK");
    throw error;
  }
}

export function checkSession(access, id) {
  if (access.limited && !id?.startsWith(access.prefix)) deny("权限已变化，请重新打开小窗");
}

// Never replay cached task text from a wider scope or from before a move.
export function restrictReply(db, access, reply) {
  if (!access.restricted || !reply?.result) return reply;
  const result = { ...reply.result };
  for (const key of ["selected", "applied"]) {
    const idKey = key + "_task_ids";
    const ids = result[idKey] ?? [];
    const tasks = db.getTasksByIds(ids);
    result[idKey] = tasks.map(t => t.id);
    result[key + "_tasks"] = tasks;
  }
  result.deleted_ids = (result.deleted_ids ?? []).filter(id => db.stmt("SELECT 1 FROM tasks WHERE id=?").get(id));
  return { ...reply, result };
}
