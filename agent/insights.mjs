// Shared by the popup, task details and MCP. Produce evidence only. A title
// match or an incomplete chain must never change the board automatically.
import { words } from "./history.mjs";

const normalize = value => value.normalize("NFKC").toLowerCase().replace(/\s+/gu, " ").trim();
const archived = t => t.archived || t.archived_at != null || t.group_archived_at != null;

export function duplicateIndex(tasks) {
  const groups = new Map();
  for (const task of tasks) {
    if (task.done || task.status === "canceled" || archived(task)) continue;
    const key = task.group_id ?? null;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push({ task, title: normalize(task.title) });
  }
  return input => {
    const query = normalize(input.title);
    if (!query || input.group_id === "@new") return [];
    const terms = words(query);
    const matches = [];
    for (const candidate of groups.get(input.group_id ?? null) ?? []) {
      const { task, title } = candidate;
      if (task.id === input.task_id) continue;
      let score;
      let reason;
      if (title === query) {
        score = 1;
        reason = "标题相同";
      } else if (Math.min(title.length, query.length) >= 4 && (title.includes(query) || query.includes(title))) {
        score = 0.9;
        reason = "标题包含相同短语";
      } else {
        if (terms.size < 2) continue;
        candidate.terms ??= words(title);
        const hits = [...terms].filter(t => candidate.terms.has(t));
        score = 2 * hits.length / (terms.size + candidate.terms.size);
        if (hits.length < 2 || score < 0.55) continue;
        reason = "共同词语「" + hits.slice(0, 3).join("、") + "」";
      }
      const differences = ["title","quadrant","priority","due_at"].filter(key =>
        input[key] !== undefined && input[key] !== task[key]);
      matches.push({ task, reason, differences, score });
    }
    return matches.sort((a,b) => b.score-a.score || b.task.priority-a.task.priority || a.task.id-b.task.id)
      .slice(0,3).map(({ score, ...hit }) => hit);
  };
}

// A breadth-first walk shares common prerequisites. An ordinary related
// task is reported separately and cannot turn into a prerequisite.
export function blockers(index, id, maxDepth = 6, limit = 60) {
  const queue = [{id,depth:0}];
  const visited = new Set([id]);
  const nodes = [], edges = [], missing = [];
  let truncated = false;
  for (const item of queue) {
    const task = index.get(item.id);
    if (!task) { missing.push(item.id); continue; }
    const plan = task.plan;
    const reasons = [];
    const status = task.status ?? (task.done ? "done" : "pending");
    if (archived(task)) reasons.push("archived");
    if (!["pending","in_progress"].includes(status)) reasons.push(status);
    if (plan?.blocked_outside_scope) { reasons.push("blocked_outside_scope"); truncated = true; }
    if (plan?.blocked_by_ids.length) reasons.push("blocked");
    if (plan?.canceled_dependency_ids?.length) reasons.push("canceled_dependency");
    nodes.push({ id:item.id, depth:item.depth, display_id:task.display_id ?? String(item.id),
      title:[...task.title].slice(0,100).join(""), status, reasons, actionable:!reasons.length });
    for (const to of plan?.blocked_by_ids ?? []) {
      if (item.depth >= maxDepth || edges.length >= 160 || (!visited.has(to) && visited.size >= limit)) {
        truncated = true; continue;
      }
      const kind = plan.canceled_dependency_ids?.includes(to) ? "canceled_dependency"
        : plan.depends_on_ids.includes(to) ? "dependency" : "child";
      edges.push({ from:item.id, to, kind });
      if (!visited.has(to)) { queue.push({ id:to, depth:item.depth+1 }); visited.add(to); }
    }
  }
  const related = index.get(id)?.plan?.related_ids ?? [];
  return { id, nodes, edges, related_ids:related.slice(0,20), missing_ids:missing,
    truncated:truncated || related.length>20, needs_decision:nodes.some(n=>n.reasons.includes("canceled_dependency")) };
}
