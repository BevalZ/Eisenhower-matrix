// One SQLite read transaction per request, including revision checks and
// indirect task fields. Cursors are portable between the two local bridges.
import { applyScope, policy, deny } from "./access.mjs";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { extractTags } from "./db.mjs";
import { duplicateIndex } from "./insights.mjs";
const sql = name => readFileSync(new URL(name,import.meta.url), "utf8");
const briefSql = sql("./brief.sql").replace("/* task-edges.sql */",sql("./task-edges.sql"));

const titleSql = sql("./duplicate-titles.sql");
export function duplicateTitles(db, query) {
  const after = Number(query.after ?? 0);
  if (!Number.isSafeInteger(after) || after < 0) throw new Error("无效的查重位置");
  const rows = db.stmt(titleSql).all(query.group_id ?? null, after);
  const more = rows.length > 500;
  if (more) rows.pop();
  const { epoch, rev } = revision(db);
  return { titles: rows.map(t => [t.id, t.title, t.priority]),
    change_cursor: epoch + "." + rev, next_id: more ? rows.at(-1).id : null };
}

// The standalone popup also works without a built Vue app. Rank only titles
// in the requested groups and resolve the finalists in the same read snapshot.
export function reviewDuplicates(db, proposals) {
  const inputs = proposals.map(p => {
    if (p.action !== "create" || p.group_id === "@new" || typeof p.title !== "string" || !p.title.trim()) return null;
    return { title: p.title, group_id: p.group_id ?? null, quadrant: p.quadrant ?? undefined,
      priority: p.priority ?? undefined, due_at: p.due_at };
  });
  const titles = [];
  for (const group_id of new Set(inputs.filter(Boolean).map(p => p.group_id))) {
    let after = 0;
    do {
      const page = duplicateTitles(db, { group_id, after });
      for (const [id, title, priority] of page.titles) titles.push({ id, title, priority, group_id });
      after = page.next_id;
    } while (after != null);
  }
  const rank = duplicateIndex(titles);
  const ids = inputs.flatMap(p => p ? rank(p).map(hit => hit.task.id) : []);
  const match = duplicateIndex(db.getTasksByIds(ids));
  return inputs.map(p => p ? match(p).map(({task, reason, differences}) => ({
    reason, differences, task: { id: task.id, display_id: task.display_id, title: task.title,
      quadrant: task.quadrant, priority: task.priority, due_at: task.due_at,
      origin_id: task.origin_id, updated_at: task.updated_at },
  })) : []);
}

export function snapshot(db, read, version) {
  db.conn.exec("BEGIN");
  try {
    const access = policy(db);
    if (access.version !== version) deny("权限已变更，请重新查询");
    applyScope(db, access);
    return read();
  } finally { db.conn.exec("ROLLBACK"); }
}

export function revision(db) {
  return db.stmt("SELECT * FROM agent_revision").get();
}

const enabled = value => ["true","yes","1"].includes(String(value).trim().toLowerCase());
const invalid = () => { throw new Error("STALE_CURSOR 查询条件或看板已变化，请从第一页重新读取"); };

function cursorFor(path,query,mark,now,offset) {
  const fields = Object.keys(query).filter(k=>!["cursor","consistent","token"].includes(k)).sort().map(k=>[k,query[k]]);
  const prefix = [mark,now,offset].join(".");
  const hash = createHash("sha256").update(JSON.stringify([path,fields,prefix])).digest("hex");
  return prefix + "." + hash;
}

export function pageInfo(db,path,query) {
  const stable = enabled(query.consistent) || query.cursor !== undefined;
  if (stable && query.offset !== undefined) throw new Error("一致分页不能使用 offset");
  const limit = Number(query.limit ?? 30);
  if (!/^\d+$/.test(query.limit ?? "30") || limit < 1 || limit > 100) throw new Error(path==="/v1/tasks" ? "精简查询需要非负整数 offset 和 1–100 的 limit" : "limit 应为 1–100");
  let offset = Number(query.offset ?? 0);
  if (!/^\d+$/.test(query.offset ?? "0") || !Number.isSafeInteger(offset)) throw new Error("offset 应为非负整数");
  let now = Date.now();
  const {epoch,rev} = revision(db);
  const mark = epoch + "." + rev;
  if (query.cursor !== undefined) {
    const parts = query.cursor.split(".");
    now = Number(parts[2]);
    offset = Number(parts[3]);
    if (![now,offset].every(n=>Number.isSafeInteger(n)&&n>0) ||
        query.cursor !== cursorFor(path,query,mark,now,offset)) invalid();
  }
  return { limit, offset, now, stable, end(more) {
    return stable ? { change_cursor:mark, next_cursor:more ? cursorFor(path,query,mark,now,offset+limit) : null }
      : { next_offset:more ? offset+limit : null };
  }};
}

export function brief(db,query) {
  if (enabled(query.include_done)) throw new Error("简报只包含当前待办，请去掉 include_done");
  const now = Date.now();
  const tomorrow = new Date(now);
  tomorrow.setHours(24,0,0,0);
  const result = JSON.parse(db.stmt(briefSql).get(now,tomorrow.getTime(),query.group_id || null).brief);
  const {epoch,rev}=revision(db);
  result.change_cursor=epoch+"."+rev;
  return result;
}

export function compactTask({ id, display_id, title, description, quadrant, priority, done, due_at, plan, status, group_id, note_count, archived_at, group_archived_at }) {
  return { status, group_id, note_count, archived: archived_at != null || group_archived_at != null,
    id, display_id, title, quadrant, priority, done, due_at, tags:extractTags(title,description), plan };
}

export function readCollection(db,path,query) {
  const tasks = path==="/v1/tasks";
  const compact = enabled(query.compact);
  if (tasks && query.sort==="execution") throw new Error("请由 Agent 决定顺序，用 task_ids 在小窗呈现");
  const paged = !tasks || compact;
  if (!paged && (query.offset!==undefined || query.cursor!==undefined || enabled(query.consistent))) {
    throw new Error("使用 offset 或一致分页时请设置 compact=true");
  }
  const page = paged ? pageInfo(db,path,query) : {now:Date.now(),offset:0};
  const {limit,offset}=page;
  let rows, key;
  const data = {};
  if (tasks) {
    key="tasks";
    rows=db.filterTasks(compact ? {...query, limit:limit+1} : query, offset, page.now);
  } else if (path==="/v1/groups") {
    key="groups";
    rows=db.stmt("SELECT uid,name,goal,archived_at,updated_at,updated_by FROM task_groups ORDER BY updated_at DESC,uid LIMIT ? OFFSET ?").all(limit+1,offset);
  } else if (path==="/v1/history/notes") {
    key="notes";
    rows=db.referenceNotes(limit+1,offset);
  } else {
    key="notes";
    data.task_id=Number(path.split("/")[3]);
    rows=db.notes(data.task_id,true,limit+1,offset);
  }
  if (paged) {
    Object.assign(data,page.end(rows.length>limit));
    rows=rows.slice(0,limit);
  }
  if (tasks) {
    if (compact) rows=rows.map(task => {
      const out = compactTask(task);
      if (page.stable && task.origin_id != null) out.origin_id = task.origin_id;
      return out;
    });
    if (page.stable || enabled(query.include_uid) || query.uids!==undefined) {
      const find=db.stmt("SELECT uid FROM tasks WHERE id=?");
      for (const task of rows) task.task_uid=find.get(task.id).uid;
    }
  }
  return {...data,count:rows.length,[key]:rows};
}
