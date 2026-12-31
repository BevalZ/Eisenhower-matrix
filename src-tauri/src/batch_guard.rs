//! Transaction-local read set and durable retry receipts. The matching Node
//! implementation is agent/batch-guard.mjs. No task or note text in the guard.
use crate::models::{AgentBatchOp, AgentBatchResult};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::json;
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;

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

pub(crate) fn canonical_ops(ops: &[AgentBatchOp]) -> String {
    let mut input = json!(ops);
    for (i, op) in ops.iter().enumerate() {
        input[i]["action"] = json!(op.action.trim().to_ascii_lowercase());
    }
    input.to_string()
}

pub fn preconditions(conn: &Connection, ops: &[AgentBatchOp]) -> Result<Preconditions, String> {
    let mut stmt = conn
        .prepare_cached(include_str!("../../agent/batch-versions.sql"))
        .map_err(|e| e.to_string())?;
    let input = canonical_ops(ops);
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

const PAGE: &str = "预演分页";
const STALE: &str = "STALE_PREVIEW 预演已变化或过期，请从第一页重新预演";

/// Re-run a rollback-only projection while its board and operation set are
/// unchanged. Use a versions entry so old bridges also reject incomplete pages.
pub struct PreviewPage {
    mark: String,
    started: i64,
    used_clock: bool,
    pub offset: usize,
}

impl PreviewPage {
    pub fn new(
        conn: &Connection,
        guard: &Preconditions,
        cursor: Option<&str>,
        commit: bool,
    ) -> Result<Self, String> {
        let mark = conn
            .query_row("SELECT epoch||'.'||rev FROM agent_revision", [], |r| {
                r.get(0)
            })
            .map_err(|e| e.to_string())?;
        let now = chrono::Utc::now().timestamp_millis();
        let mut page = Self {
            mark,
            started: now,
            used_clock: false,
            offset: 0,
        };
        if let Some(cursor) = cursor {
            let mut parts = cursor.split('.').skip(2);
            page.started = parts.next().and_then(|n| n.parse().ok()).ok_or(STALE)?;
            page.offset = parts.next().and_then(|n| n.parse().ok()).ok_or(STALE)?;
            if !(now - 900_000..=now).contains(&page.started)
                || commit != (page.offset == 0)
                || page.offset % 40 != 0
                || cursor != page.ticket(guard, page.offset)
            {
                return Err(STALE.into());
            }
        }
        Ok(page)
    }

    fn ticket(&self, guard: &Preconditions, offset: usize) -> String {
        let prefix = format!("{}.{}.{offset}", self.mark, self.started);
        format!(
            "{prefix}.{}",
            digest(&format!("{prefix}.{}", guard.request))
        )
    }

    // Pin the projection even when the next occurrence already exists.
    pub fn recurrence_time(&mut self) -> i64 {
        self.used_clock = true;
        self.started
    }

    pub fn finish(
        &self,
        guard: &mut Preconditions,
        total: usize,
    ) -> Result<Option<String>, String> {
        if self.offset != 0 && self.offset >= total {
            return Err(STALE.into());
        }
        let next = (self.offset + 40 < total).then(|| self.ticket(guard, self.offset + 40));
        if total > 40 || self.used_clock {
            let value = if next.is_some() {
                "pending".into()
            } else {
                self.ticket(guard, 0)
            };
            guard.versions.insert(PAGE.into(), value);
        }
        Ok(next)
    }
}

impl Preconditions {
    pub fn verify(&self, conn: &Connection, mut actual: Self) -> Result<Option<i64>, String> {
        if self.request != actual.request {
            return Err("操作内容已变化，请重新预演并确认".into());
        }
        let mut projected_at = None;
        if let Some(value) = self.versions.get(PAGE) {
            if value == "pending" {
                return Err("INCOMPLETE_PREVIEW 请先查看全部预演页再确认".into());
            }
            let page = PreviewPage::new(conn, &actual, Some(value), true)?;
            projected_at = Some(page.started);
            actual.versions.insert(PAGE.into(), value.clone());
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
        Ok(projected_at)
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
