import { stripVTControlCharacters, styleText } from "node:util";
import { accessLabel } from "./popup-review.mjs";
import { previewLabels, statusNames } from "./preview-labels.mjs";

export const prettyCommands = ["list", "context", "triage", "preview", "access", "popup", "session"];

// User-entered text must stay on its own line, even in a color-capable terminal.
function plain(value) {
  return stripVTControlCharacters(String(value))
    .replace(/[\p{Cc}\u2028\u2029\u202a-\u202e\u2066-\u2069]+/gu, " ").trim();
}

const date = new Intl.DateTimeFormat("zh-CN", { dateStyle: "short", timeStyle: "short", hour12: false });
const qColors = ["", "red", "blue", "yellow", "gray"];

export function formatTerminal(cmd, result) {
  const color = process.stdout.isTTY && process.stdout.hasColors() && !process.env.NO_COLOR && process.env.TERM !== "dumb";
  const paint = (style, text) => color ? styleText(style, plain(text)) : plain(text);
  const quadrant = q => paint(qColors[q] || "bold", "Q" + q);
  const lines = [];
  const heading = (title, ...stats) => lines.push([paint("bold", "Agent · " + title), ...stats.map(plain)].join("  ·  "));
  const tasks = new Map();
  const index = rows => rows.forEach(t => tasks.set(t.id, t));
  const number = id => "#" + (tasks.get(id)?.display_id || id);
  const now = result.generated_at ?? Date.now();

  function task(t, extra) {
    const plan = t.plan ?? t;
    const meta = [statusNames[t.status] || (t.done ? "已完成" : "待处理")];
    if (t.archived || t.archived_at || t.group_archived_at) meta.push("已归档");
    if (t.priority != null) meta.push("优先级 " + t.priority);
    if (Number.isFinite(t.due_at)) meta.push((!t.done && t.due_at < now ? "逾期 " : "截止 ") + date.format(t.due_at));
    if (plan.blocked_outside_scope) meta.push("范围外有阻塞");
    if (plan.blocked_by_ids?.length) meta.push("等待 " + plan.blocked_by_ids.map(number).join("、"));
    if (t.canceled_dependency || plan.canceled_dependency_ids?.length) meta.push("前置已取消");
    if (t.actionable) meta.push("可推进");
    if (t.unlock_count) meta.push("可解锁 " + t.unlock_count + " 项");
    if (extra) meta.push(extra);
    if (t.truncated) meta.push("内容已截短，整数 ID " + t.id);
    lines.push("  " + quadrant(t.quadrant) + "  " + plain(number(t.id)) + "  " + paint("bold", t.title),
      "      " + meta.map(plain).join(" · "));
  }

  function section(title, rows) {
    lines.push("", paint("bold", title));
    for (const t of rows) task(t);
  }

  if (cmd === "access") {
    heading("接入权限", accessLabel(result));
  } else if (cmd === "list") {
    heading("任务列表", "本页 " + result.tasks.length + " 项");
    index(result.tasks);
    for (const t of result.tasks) task(t);
    if (!result.tasks.length) lines.push("  当前筛选下没有任务");
    if (result.next_cursor) lines.push("下一页 · --cursor " + plain(result.next_cursor));
    else if (result.next_offset != null) lines.push("下一页 · --offset " + plain(result.next_offset));
  } else if (result.view === "brief") {
    heading("精简简报", "待办 " + result.pending_count, "需关注 " + result.attention_count, "其中可推进 " + result.ready_count);
    lines.push("  逾期 " + result.sections.overdue.count + " · 今日截止 " + result.sections.due_today.count +
      " · 有阻塞 " + result.blocked_count + " · 等待反馈 " + result.waiting_count + " · 待验收 " + result.in_review_count);
    index(result.tasks);
    const ready = new Set(result.sections.ready.ids);
    if (ready.size) section("优先推进", [...ready].map(id => tasks.get(id)).filter(Boolean));
    const others = result.tasks.filter(t => !ready.has(t.id));
    if (others.length) section("其他任务", others);
    if (Object.values(result.sections).some(s => s.truncated)) lines.push("简报仅展示部分任务，需要更多任务时，用 list 保留相同的组和筛选范围。");
  } else if (cmd === "context") {
    heading("四象限", "待办 " + result.stats.pending, "逾期 " + result.overdue.length);
    for (const q of result.quadrants) index(q.tasks);
    for (const q of result.quadrants) {
      section("Q" + q.quadrant + " " + q.name + " · 待办 " + q.pending_count + " · 已完成 " + q.done_count, q.tasks);
      if (q.tasks.filter(t => !t.done).length < q.pending_count) lines.push("  更多待办 · list --quadrant " + q.quadrant);
    }
  } else if (cmd === "triage") {
    heading("今日聚焦", "逾期 " + result.overdue.length, "今日截止 " + result.due_today.length);
    index(result.overdue);
    index(result.due_today);
    const promote = new Map(result.promote_candidates.map(p => [p.task.id, p.suggested_quadrant]));
    index(result.promote_candidates.map(p => p.task));
    index(result.q1_focus);
    for (const t of tasks.values()) task(t, promote.has(t.id) ? "建议转到 Q" + promote.get(t.id) : "");
    if (!tasks.size) lines.push("  暂无需要关注的任务");
  } else if (cmd === "preview") {
    const labels = previewLabels(result, tasks);
    heading("预演", "影响 " + result.affected_count + " 个任务", "本页 " + result.changes.length + " 项");
    for (const c of result.changes) {
      lines.push("  " + paint("bold", labels.number(c)) + "  " + plain(c.title), "      " + plain(labels.describe(c)));
    }
    if (result.next_cursor) lines.push("还有未查看的影响 · --cursor " + plain(result.next_cursor));
    else if ((result.offset ?? 0) + result.changes.length < result.affected_count) lines.push("预演不完整，请升级并重启 Bridge。");
    lines.push("仅预演，未写入。提交所需的完整条件请使用默认 JSON 输出。");
  } else if (cmd === "popup" || cmd === "session") {
    const status = { opened: "已发起", pending: "等待回复", submitted: "已回复", cancelled: "已取消",
      message: "收到消息", timeout: "等待超时", expired: "已过期", unknown: "未找到" };
    heading("审核会话", status[result.status] || result.status);
    if (result.payload?.title) lines.push("  " + plain(result.payload.title));
    if (result.window_launched === false) lines.push("  未自动打开浏览器");
    const reply = result.result;
    if (reply) {
      const outcomes = { applied: "已应用", partial: "部分应用", failed: "应用失败", skipped: "已跳过", feedback: "已收到反馈" };
      if (outcomes[reply.outcome]) lines.push("  " + outcomes[reply.outcome]);
      lines.push("  应用 " + (reply.applied_count ?? 0) + " 项 · 跳过 " + (reply.rejected_count ?? 0) +
        " 项 · 选中 " + (reply.selected_task_ids?.length ?? 0) + " 项");
      if (result.recovered) lines.push("  已恢复审核摘要，按任务编号重新查询详情。");
      if (reply.applied_task_ids?.length) lines.push("  已应用的整数 ID · " + plain(reply.applied_task_ids.join(", ")));
      if (reply.deleted_ids?.length) lines.push("  已删除的整数 ID · " + plain(reply.deleted_ids.join(", ")));
      if (reply.selected_task_ids?.length) lines.push("  已选的整数 ID · " + plain(reply.selected_task_ids.join(", ")));
      if (reply.note) lines.push("  回复 · " + plain(reply.note));
      for (const error of reply.errors ?? []) lines.push("  " + paint("red", error));
    }
    if (["timeout", "pending", "unknown", "expired"].includes(result.status)) {
      lines.push("  请核对原会话和任务，避免重复提交。");
    }
    if (result.session_id) lines.push("  会话 · " + plain(result.session_id));
  }
  return lines.join("\n");
}
