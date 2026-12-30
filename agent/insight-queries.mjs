import { blockers, duplicateIndex } from "./insights.mjs";

// Bind each round-trip to the same revision, including cancelled prerequisites
// and optional detail lookups. A preferred order is not a merge decision.
function reader(client) {
  let mark;
  return async (query, titles = false) => {
    const params = new URLSearchParams(titles ? query : { compact:"true", consistent:"true", limit:"100", ...query });
    const page = await client.call((titles ? "/v1/duplicates/titles?" : "/v1/tasks?") + params);
    if (!page.change_cursor || (mark && mark !== page.change_cursor)) {
      throw new Error("STALE_CURSOR 看板已变化，请重新查询");
    }
    mark = page.change_cursor;
    return page;
  };
}

export async function explainBlockers(client, input) {
  const { id, max_depth = 6 } = input;
  if (!Number.isSafeInteger(id) || id <= 0 || !Number.isInteger(max_depth) || max_depth < 1 || max_depth > 10) {
    throw new Error("请指定任务整数 ID 和 1–10 的最大层数");
  }
  const read = reader(client);
  const index = new Map(), tried = new Set();
  let result = blockers(index,id,max_depth);
  for (;;) {
    const ids = result.missing_ids.filter(key => !tried.has(key));
    if (!ids.length) break;
    for (const key of ids) tried.add(key);
    for (const task of (await read({ids:ids.join(","),include_done:true})).tasks) index.set(task.id,task);
    const missing = ids.filter(key => !index.has(key));
    if (missing.length) {
      for (const task of (await read({ids:missing.join(","),status:"canceled"})).tasks) index.set(task.id,task);
    }
    result = blockers(index,id,max_depth);
  }
  if (!index.has(id)) throw new Error("未找到可读任务");
  return result;
}

export async function findDuplicates(client,input) {
  if (typeof input.title !== "string" || !input.title.trim() || [...input.title].length>2000) {
    throw new Error("请提供 1–2000 字的待办标题");
  }
  const read = reader(client);
  const group_id = input.group_id ?? null;
  if (group_id != null && (typeof group_id !== "string" || !group_id.trim())) throw new Error("请指定任务组 UID");
  // Keep only each page's top three. The same total ordering over their union
  // yields the global top three. Fetch plans and origin IDs only for finalists.
  let best = [], after = 0;
  do {
    const page = await read({ ...(group_id ? {group_id} : {}), after }, true);
    const rows = page.titles.map(([id,title,priority]) => ({id,title,priority,group_id}));
    best = duplicateIndex(best.concat(rows))(input).map(hit => hit.task);
    after = page.next_id;
  } while (after != null);
  const tasks = best.length ? (await read({ids:best.map(t => t.id).join(",")})).tasks : [];
  const matches = duplicateIndex(tasks)(input).map(({task:t, reason, differences}) => ({
    id:t.id,display_id:t.display_id,task_uid:t.task_uid,title:t.title,group_id:t.group_id,
    origin_id:t.origin_id ?? null,status:t.status,quadrant:t.quadrant,priority:t.priority,due_at:t.due_at,reason,differences,
  }));
  return {count:matches.length,matches};
}
