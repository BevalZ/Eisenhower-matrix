// Keep the fingerprint in step with src-tauri/src/batch_guard.rs. Fixed field
// order makes object-key ordering irrelevant. Encode scores by IEEE bits to
// avoid JSON decimal formatting differences. Preserve sparse null vs omitted.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

const sql = file => readFileSync(new URL(file, import.meta.url), "utf8");
const versionsSql = sql("./batch-versions.sql").replace("/* task-edges.sql */", sql("./task-edges.sql"));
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

export function preconditions(db, ops, request) {
  const rows = db.stmt(versionsSql).all(JSON.stringify(ops));
  return { request, versions: Object.fromEntries(rows.map(row => [row.label, digest(row.version)])) };
}

export function verify(expected, actual) {
  if (expected.request !== actual.request || !expected.versions || Array.isArray(expected.versions)
    || typeof expected.versions !== "object") throw new Error("操作内容已变化，请重新预演并确认");
  const labels = new Set([...Object.keys(expected.versions), ...Object.keys(actual.versions)]);
  const changed = [...labels].filter(key => expected.versions[key] !== actual.versions[key]);
  if (changed.length) throw new Error(changed.slice(0, 8).join("、") + " 已变化，请重新查询状态、日期和关系后预演并确认");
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
