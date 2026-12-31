// The standalone popup inlines this module. Keep it free of imports.
export const statusNames = {
  pending: "待处理", in_progress: "进行中", waiting: "等待反馈", in_review: "待验收", done: "已完成", canceled: "已取消",
};

export function previewLabels(preview, tasks) {
  const changes = new Map(preview.changes.map(c => [c.id, c]));
  const provisional = new Set(preview.provisional_ids);
  const date = new Intl.DateTimeFormat(undefined, { dateStyle: "short", timeStyle: "short" });
  const status = s => statusNames[s.status] + (s.archived ? "（归档）" : "");
  const reference = (id, side) => "#" + (changes.get(id)?.[side]?.display_id || tasks.get(id)?.display_id || id);

  function number({ id, before, after }) {
    const from = before?.display_id;
    const to = after?.display_id;
    if (provisional.has(id)) return to?.includes(".") ? "新增 #" + to : "新增";
    if (!before && after) return "恢复 #" + (to || id);
    if (from && to && from !== to) return "#" + from + " → #" + to;
    return "#" + (to || from || id);
  }

  function describe({ before, after }) {
    if (!after) return "移入回收站";
    const parts = [before && status(before) !== status(after) ? status(before) + " → " + status(after) : status(after)];
    if (before?.origin_id != null && after.origin_id === null) {
      parts.push("历史来源 " + reference(before.origin_id, "before") + " 将不可见");
    } else if (after.origin_id != null && before?.origin_id !== after.origin_id) {
      parts.push("历史来源 " + reference(after.origin_id, "after") + (before ? " 将恢复可见" : ""));
    }
    if (!before || before.quadrant !== after.quadrant) parts.push("Q" + after.quadrant);
    if (before && before.priority !== after.priority) parts.push("优先级 " + after.priority);
    if ((before?.due_at ?? null) !== after.due_at) parts.push(after.due_at == null ? "清除截止" : "截止 " + date.format(after.due_at));
    if (before && before.note_count !== after.note_count) parts.push("备注 " + after.note_count + " 条");
    if (after.actionable) parts.push("可推进");
    if (after.state === "blocked") {
      const waits = after.plan?.blocked_by_ids ?? [];
      const label = id => [reference(id, "after"), changes.get(id)?.title ?? tasks.get(id)?.title].filter(Boolean).join(" ");
      if (waits.length) parts.push("等待 " + waits.map(label).join("、"));
      if (after.plan?.blocked_outside_scope) parts.push("范围外有阻塞");
      else if (!waits.length) parts.push("有阻塞");
    }
    return parts.join(" · ");
  }
  return { number, describe };
}
