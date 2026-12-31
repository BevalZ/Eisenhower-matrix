// Keep the fingerprint in step with src-tauri/src/batch_guard.rs. Fixed field
// order makes object-key ordering irrelevant. Encode scores by IEEE bits to
// avoid JSON decimal formatting differences. Preserve sparse null vs omitted.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

const versionsSql = readFileSync(new URL("./batch-versions.sql", import.meta.url), "utf8");
const digest = text => createHash("sha256").update(text).digest("hex");
function score(n) {
  if (n == null) return null;
  if (!Number.isFinite(n)) throw new Error("分数必须是有效数字");
  const buf = Buffer.alloc(8);
  buf.writeDoubleBE(n || 0);
  return buf.toString("hex");
}
const sparse = v => v === undefined ? null : [v];

export function fingerprint(ops) {
  return digest(JSON.stringify(ops.map(op => [
    op.action, op.id ?? op.task_id, op.title ?? "", op.description, op.quadrant,
    score(op.priority), score(op.importance_score), score(op.urgency_score),
    sparse(op.due_at), sparse(op.recurrence), op.done, op.tags,
    op.ref, sparse(op.parent_id), op.depends_on_ids, op.related_ids,
    op.status, sparse(op.group_id), op.archived,
    op.note && [op.note.body, op.note.kind, op.note.reusable ?? false],
    op.expected_updated_at, op.origin_id, op.origin_updated_at, op.target_id, op.target_updated_at,
  ])));
}

export function canonicalOps(ops) {
  return JSON.stringify(ops.map(op => ({ ...op, action: String(op.action ?? "").trim().toLowerCase() })));
}

export function preconditions(db, ops, request) {
  const rows = db.stmt(versionsSql).all(canonicalOps(ops));
  return { request, versions: Object.fromEntries(rows.map(row => [row.label, digest(row.version)])) };
}

// Re-run the same rollback-only projection per page, without holding locks
// between requests. A guard in versions also makes older writers fail closed.
const PAGE = "预演分页";
const stale = () => { throw new Error("STALE_PREVIEW 预演已变化或过期，请从第一页重新预演"); };
export function previewPage(db, guard, cursor, commit = false) {
  const { epoch, rev } = db.stmt("SELECT epoch,rev FROM agent_revision").get();
  const now = Date.now();
  let started = now;
  let offset = 0;
  const ticket = position => {
    const prefix = [epoch, rev, started, position].join(".");
    return prefix + "." + digest(prefix + "." + guard.request);
  };
  if (cursor != null) {
    if (typeof cursor !== "string") stale();
    const parts = cursor.split(".");
    started = Number(parts[2]);
    offset = Number(parts[3]);
    if (!Number.isSafeInteger(started) || started > now || now - started > 900000 ||
        !Number.isSafeInteger(offset) || (commit ? offset !== 0 : offset <= 0 || offset % 40) ||
        cursor !== ticket(offset)) stale();
  }
  // Even a single page can depend on the clock. Re-completing a task may
  // find an existing occurrence now but spawn a different one after midnight.
  let usedClock = false;
  return { started, offset, recurrenceTime() {
    usedClock = true;
    return started;
  }, finish(total) {
    if (offset && offset >= total) stale();
    const next = offset + 40 < total ? ticket(offset + 40) : null;
    if (total > 40 || usedClock) guard.versions[PAGE] = next ? "pending" : ticket(0);
    return next;
  }};
}

export function verify(db, expected, actual) {
  if (expected.request !== actual.request || !expected.versions || Array.isArray(expected.versions)
    || typeof expected.versions !== "object") throw new Error("操作内容已变化，请重新预演并确认");
  let started;
  if (Object.hasOwn(expected.versions, PAGE)) {
    const ticket = expected.versions[PAGE];
    if (ticket === "pending") throw new Error("INCOMPLETE_PREVIEW 请先查看全部预演页再确认");
    if (typeof ticket !== "string") stale();
    started = previewPage(db, actual, ticket, true).started;
    actual.versions[PAGE] = ticket;
  }
  const labels = new Set([...Object.keys(expected.versions), ...Object.keys(actual.versions)]);
  const changed = [...labels].filter(key => expected.versions[key] !== actual.versions[key]);
  if (changed.length) throw new Error(changed.slice(0, 8).join("、") + " 已变化，请重新查询状态、日期和关系后预演并确认");
  return started;
}

export function lookupReceipt(db, key, request) {
  if (typeof key !== "string" || !/^[A-Za-z0-9._:-]{1,128}$/.test(key)) {
    throw new Error("无效的幂等键，请使用 1–128 位字母、数字或 ._:-");
  }
  const row = db.stmt("SELECT fingerprint,result FROM batch_receipts WHERE request_key=?").get(key);
  if (!row) return null;
  if (row.fingerprint !== request) throw new Error("幂等键已用于其他操作，请核实原提交结果");
  return JSON.parse(row.result);
}
