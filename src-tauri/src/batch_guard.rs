//! Transaction-local read set and durable retry receipts. The matching Node
//! implementation is agent/batch-guard.mjs. No task or note text in the guard.
use crate::models::{AgentBatchOp, AgentBatchResult};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::json;
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::sync::OnceLock;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Preconditions {
    request: String,
    versions: BTreeMap<String, String>,
}

fn digest(text: &str) -> String {
    format!("{:x}", Sha256::digest(text.as_bytes()))
}

/// Canonical fields, independent of JSON key order and number formatting.
/// Wrap nullable edits in a one-element array to distinguish omission.
pub fn fingerprint(ops: &[AgentBatchOp]) -> String {
    let score =
        |n: Option<f64>| n.map(|v| format!("{:016x}", if v == 0.0 { 0 } else { v.to_bits() }));
    let fields: Vec<_> = ops
        .iter()
        .map(|op| {
            let w = &op.workspace;
            let l = &op.links;
            json!([
                op.action,
                op.id.or(op.task_id),
                op.title.as_deref().unwrap_or(""),
                op.description,
                op.quadrant,
                score(op.priority),
                score(op.importance_score),
                score(op.urgency_score),
                op.due_at.map(|v| [v]),
                op.recurrence.as_ref().map(|v| [v]),
                op.done,
                op.tags,
                l.alias,
                l.parent_id.as_ref().map(|v| [v]),
                l.depends_on_ids,
                l.related_ids,
                w.status,
                w.group_id.as_ref().map(|v| [v]),
                w.archived,
                w.note.as_ref().map(|n| (&n.body, &n.kind, n.reusable)),
                w.expected_updated_at,
                w.origin_id,
                w.origin_updated_at,
                w.target_id,
                w.target_updated_at,
            ])
        })
        .collect();
    digest(&serde_json::Value::Array(fields).to_string())
}

pub fn preconditions(conn: &Connection, ops: &[AgentBatchOp]) -> Result<Preconditions, String> {
    static SQL: OnceLock<String> = OnceLock::new();
    let sql = SQL.get_or_init(|| {
        include_str!("../../agent/batch-versions.sql").replace(
            "/* task-edges.sql */",
            include_str!("../../agent/task-edges.sql"),
        )
    });
    let mut stmt = conn.prepare_cached(sql).map_err(|e| e.to_string())?;
    let input = serde_json::to_string(ops).map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([input], |r| {
            Ok((r.get(0)?, digest(&r.get::<_, String>(1)?)))
        })
        .map_err(|e| e.to_string())?;
    let versions = rows.collect::<Result<_, _>>().map_err(|e| e.to_string())?;
    Ok(Preconditions {
        request: fingerprint(ops),
        versions,
    })
}

impl Preconditions {
    pub fn verify(&self, actual: &Self) -> Result<(), String> {
        if self.request != actual.request {
            return Err("操作内容已变化，请重新预演并确认".into());
        }
        let mut changed = self
            .versions
            .keys()
            .chain(actual.versions.keys())
            .filter(|k| self.versions.get(*k) != actual.versions.get(*k))
            .map(String::as_str)
            .collect::<Vec<_>>();
        changed.sort_unstable();
        changed.dedup();
        if !changed.is_empty() {
            changed.truncate(8);
            return Err(format!(
                "{} 已变化，请重新查询状态、日期和关系后预演并确认",
                changed.join("、")
            ));
        }
        Ok(())
    }
}

pub fn lookup(
    conn: &Connection,
    key: &str,
    request: &str,
) -> Result<Option<AgentBatchResult>, String> {
    if !(1..=128).contains(&key.len())
        || !key
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"._:-".contains(&c))
    {
        return Err("无效的幂等键，请使用 1–128 位字母、数字或 ._:-".into());
    }
    let row = conn
        .query_row(
            "SELECT fingerprint,result FROM batch_receipts WHERE request_key=?",
            [key],
            |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    let Some((previous, result)) = row else {
        return Ok(None);
    };
    if previous != request {
        return Err("幂等键已用于其他操作，请核实原提交结果".into());
    }
    serde_json::from_str(&result)
        .map(Some)
        .map_err(|e| e.to_string())
}

pub fn remember(
    conn: &Connection,
    key: &str,
    request: &str,
    result: &AgentBatchResult,
) -> Result<(), String> {
    let data = serde_json::to_string(result).map_err(|e| e.to_string())?;
    conn.execute(
        "INSERT INTO batch_receipts(request_key,fingerprint,result,created_at) VALUES(?,?,?,?)",
        params![key, request, data, chrono::Utc::now().timestamp_millis()],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}
