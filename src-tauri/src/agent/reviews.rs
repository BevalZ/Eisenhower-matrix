//! Locally recoverable review outcomes. No titles, descriptions, raw errors,
//! conversation text or review notes in the persisted summary.
use super::{proposal_ops, reads, AgentControl, AgentPopupSubmission, AgentPopupSubmitInput, Db};
use crate::batch_guard;
use chrono::Utc;
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde_json::{json, Value};
use std::collections::HashSet;

const LIFETIME: i64 = 30 * 86_400_000;
fn epoch(conn: &Connection) -> Result<String, String> {
    conn.query_row("SELECT epoch FROM agent_store", [], |r| r.get(0))
        .map_err(|e| e.to_string())
}
pub fn new_session_id(db: &Db) -> Result<String, String> {
    let conn = db.conn.lock().map_err(|e| e.to_string())?;
    Ok(format!("r_{}_{}", epoch(&conn)?, uuid::Uuid::new_v4()))
}
fn valid_epoch(conn: &Connection, id: &str) -> Result<bool, String> {
    if let Some((mark, _)) = id.strip_prefix("r_").and_then(|s| s.split_once('_')) {
        if mark.len() == 32 {
            return Ok(mark == epoch(conn)?);
        }
    }
    Ok(true)
}

pub(super) fn open(db: &Db, id: &str) -> Result<String, String> {
    let id = id.trim();
    if id.is_empty() {
        return new_session_id(db);
    }
    let conn = db.conn.lock().map_err(|e| e.to_string())?;
    if !valid_epoch(&conn, id)? || !matches!(stored(&conn, id)?, Stored::Missing) {
        return Err("REVIEW_CONFLICT 该审核已有记录或已失效，请查询原会话".into());
    }
    Ok(id.into())
}

enum Stored {
    Missing,
    Expired,
    Saved(String, AgentPopupSubmission),
}
fn stored(conn: &Connection, id: &str) -> Result<Stored, String> {
    let row = conn
        .query_row(
            "SELECT fingerprint,summary,saved_at FROM agent_reviews WHERE session_id=?",
            [id],
            |r| {
                Ok((
                    r.get::<_, Option<String>>(0)?,
                    r.get::<_, Option<String>>(1)?,
                    r.get::<_, i64>(2)?,
                ))
            },
        )
        .optional()
        .map_err(|e| e.to_string())?;
    match row {
        Some((Some(key), Some(body), stamp))
            if stamp > Utc::now().timestamp_millis() - LIFETIME =>
        {
            Ok(Stored::Saved(
                key,
                serde_json::from_str(&body).map_err(|e| e.to_string())?,
            ))
        }
        Some(_) => Ok(Stored::Expired),
        None => Ok(Stored::Missing),
    }
}

pub(super) fn status(agent: &AgentControl, db: &Db, id: &str) -> Result<Value, String> {
    reads::snapshot(db, |conn| {
        let access = super::access::Policy::load(conn)?;
        access.session(id)?;
        access.scope(conn)?;
        let deliver = |s: AgentPopupSubmission, recovered: bool| -> Result<Value, String> {
            let s = access.filter_reply(conn, s)?;
            let mut reply = json!({"session_id":id,"status":s.action,"result":s});
            if recovered {
                reply["recovered"] = json!(true);
            }
            Ok(reply)
        };
        let local = agent.get_submission(id);
        match stored(&conn, id)? {
            Stored::Saved(_, s) => {
                if let Some(full) =
                    local.filter(|r| r.submitted_at == s.submitted_at && r.action == s.action)
                {
                    return deliver(full, false);
                }
                deliver(s, true)
            }
            Stored::Expired => {
                Ok(json!({"session_id":id,"status":"expired","code":"REVIEW_EXPIRED"}))
            }
            Stored::Missing
                if valid_epoch(&conn, id)? && agent.current_popup().session_id == id =>
            {
                if let Some(msg) = local.filter(|m| m.action == "message") {
                    return deliver(msg, false);
                }
                Ok(json!({"session_id":id,"status":"pending"}))
            }
            Stored::Missing => {
                Ok(json!({"session_id":id,"status":"unknown","code":"REVIEW_UNKNOWN"}))
            }
        }
    })
}

pub(super) fn commit(
    agent: &AgentControl,
    db: &Db,
    input: &AgentPopupSubmitInput,
) -> Result<(AgentPopupSubmission, bool), String> {
    let id = input.session_id.trim();
    let action = if input.action.is_empty() {
        "submitted"
    } else {
        input.action.as_str()
    };
    if !matches!(action, "submitted" | "cancelled" | "message") {
        return Err("无效的审核操作".into());
    }
    let ops = if action == "submitted" {
        proposal_ops(&input.accepted_proposals)?
    } else {
        Vec::new()
    };
    let signature = json!([
        action,
        batch_guard::fingerprint(&ops),
        input.selected_task_ids,
        input.rejected_count
    ])
    .to_string();
    let mut conn = db.conn.lock().map_err(|e| e.to_string())?;
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|e| e.to_string())?;
    let access = super::access::Policy::load(&tx)?;
    if access.limited() {
        access.session(id)?;
        let current = agent.current_popup();
        if current.session_id != id {
            return Err(super::access::DENIED.into());
        }
        access.ids(&tx, &input.selected_task_ids)?;
    }
    if !valid_epoch(&tx, id)? {
        return Err("REVIEW_UNKNOWN 数据库已恢复，请重新核对任务".into());
    }
    match stored(&tx, id)? {
        Stored::Expired => return Err("REVIEW_EXPIRED 审核已过期，请核对任务".into()),
        Stored::Saved(key, mut old) if old.outcome != "failed" => {
            if signature != key {
                return Err("REVIEW_CONFLICT 该会话已结束，不能更改确认内容".into());
            }
            if let Some(local) = agent
                .get_submission(id)
                .filter(|s| s.submitted_at == old.submitted_at)
            {
                return Ok((local, true));
            }
            old.applied_tasks = Db::tasks_by_ids_in(&tx, &old.applied_task_ids)?;
            old.selected_tasks = Db::tasks_by_ids_in(&tx, &old.selected_task_ids)?;
            return Ok((old, true));
        }
        _ => {}
    }

    if access.limited() && !ops.is_empty() {
        if input.preconditions.is_none() || agent.current_popup().proposals.is_empty() {
            return Err(super::access::DENIED.into());
        }
        access.ops(&tx, &ops, true)?;
    }
    let linked = input.preconditions.is_some()
        || input.idempotency_key.is_some()
        || ops.iter().any(|p| {
            p.links.changed()
                || p.links.alias.is_some()
                || p.workspace.group_id.is_some()
                || p.workspace.origin_id.is_some()
                || p.action == "create_group"
        });
    let mut errors = Vec::new();
    let mut failed_indices = Vec::new();
    let mut created_group_ids = Vec::new();
    let mut deleted_ids = Vec::new();
    let mut applied_tasks = Vec::new();
    let mut applied_count = 0;
    let size = if linked { ops.len().max(1) } else { 1 };
    for (index, group) in ops.chunks(size).enumerate() {
        tx.execute_batch("SAVEPOINT review_item")
            .map_err(|e| e.to_string())?;
        match db.commit_in(
            &tx,
            group,
            input.preconditions.as_ref(),
            input.idempotency_key.as_deref(),
        ) {
            Ok(result) => {
                access.result(&tx, &result)?;
                let mut created = result.created_ids.iter().copied();
                let mut seen = HashSet::new();
                let ids: Vec<_> = group
                    .iter()
                    .filter_map(|op| match op.action.as_str() {
                        "create" => created.next(),
                        "delete" => None,
                        _ => op.task_id,
                    })
                    .filter(|id| seen.insert(*id))
                    .collect();
                applied_tasks.extend(Db::tasks_by_ids_in(&tx, &ids)?);
                applied_count += result.applied;
                created_group_ids.extend(result.created_group_ids);
                deleted_ids.extend(result.deleted_ids);
                tx.execute_batch("RELEASE review_item")
                    .map_err(|e| e.to_string())?;
            }
            Err(e) => {
                tx.execute_batch("ROLLBACK TO review_item; RELEASE review_item")
                    .map_err(|e| e.to_string())?;
                failed_indices.extend(index..index + group.len());
                errors.push(e);
            }
        }
    }
    let outcome = if action != "submitted" {
        action
    } else if !errors.is_empty() {
        if applied_count > 0 {
            "partial"
        } else {
            "failed"
        }
    } else if applied_count > 0 {
        "applied"
    } else if input.rejected_count > 0 {
        "skipped"
    } else {
        "feedback"
    };
    let mut sub = AgentPopupSubmission {
        session_id: id.into(),
        action: action.into(),
        outcome: outcome.into(),
        note: String::new(),
        selected_task_ids: input.selected_task_ids.clone(),
        selected_tasks: Vec::new(),
        applied_task_ids: applied_tasks.iter().map(|t| t.id).collect(),
        applied_tasks: Vec::new(),
        applied_count,
        created_group_ids,
        deleted_ids,
        rejected_count: input.rejected_count,
        errors: vec!["REVIEW_ITEM_FAILED".into(); errors.len()],
        failed_indices,
        submitted_at: Utc::now().timestamp_millis(),
    };
    if !id.is_empty() && action != "message" {
        let summary = serde_json::to_string(&sub).map_err(|e| e.to_string())?;
        tx.execute("INSERT OR REPLACE INTO agent_reviews(session_id,fingerprint,request_key,summary,saved_at) VALUES(?,?,?,?,?)",
            params![id,signature,input.idempotency_key,summary,sub.submitted_at]).map_err(|e|e.to_string())?;
    }
    sub.note = input.note.clone();
    sub.errors = errors;
    sub.applied_tasks = applied_tasks;
    sub.selected_tasks = Db::tasks_by_ids_in(&tx, &sub.selected_task_ids)?;
    tx.commit().map_err(|e| e.to_string())?;
    Ok((sub, false))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;
    fn submit(id: &str, title: &str) -> AgentPopupSubmitInput {
        serde_json::from_value(json!({"session_id":id,"note":"private text",
            "idempotency_key":"review-one","rejected_count":1,
            "accepted_proposals":[{"action":"create","title":title}]}))
        .unwrap()
    }
    #[test]
    fn close_cancels_an_async_review_and_rejects_late_confirmation() {
        let db = Db::open_in_memory().unwrap();
        let agent = AgentControl::new(PathBuf::new());
        let id = new_session_id(&db).unwrap();
        agent.set_popup_payload(
            serde_json::from_value(json!({
                "session_id": id, "waiting": false, "mode": "review",
                "proposals": [{"action":"create", "title":"待审核"}]
            }))
            .unwrap(),
        );
        assert_eq!(status(&agent, &db, &id).unwrap()["status"], "pending");
        agent.cancel_active_if_waiting(&db).unwrap();
        agent.cancel_active_if_waiting(&db).unwrap();
        let next = AgentControl::new(PathBuf::new());
        assert_eq!(status(&next, &db, &id).unwrap()["status"], "cancelled");
        assert!(next.submit_popup(&db, submit(&id, "待审核")).is_err());
        assert!(db.get_tasks().unwrap().is_empty());
    }
    #[test]
    fn restart_recovers_only_metadata_and_cannot_replay_a_different_selection() {
        let db = Db::open_in_memory().unwrap();
        let agent = AgentControl::new(PathBuf::new());
        let id = new_session_id(&db).unwrap();
        let first = agent
            .submit_popup(&db, submit(&id, "private title"))
            .unwrap();
        assert_eq!(first.outcome, "applied");
        let next = AgentControl::new(PathBuf::new());
        let view = status(&next, &db, &id).unwrap();
        assert_eq!(view["status"], "submitted");
        assert_eq!(view["recovered"], true);
        assert_eq!(view["result"]["applied_task_ids"], json!([1]));
        assert_eq!(view["result"]["rejected_count"], 1);
        assert!(!view.to_string().contains("private"));
        next.submit_popup(&db, submit(&id, "private title"))
            .unwrap();
        assert!(next.submit_popup(&db, submit(&id, "other")).is_err());
        assert_eq!(db.get_tasks().unwrap().len(), 1);
        next.clear_reviews(&db).unwrap();
        assert_eq!(status(&agent, &db, &id).unwrap()["status"], "expired");
        assert!(next
            .submit_popup(&db, submit(&id, "private title"))
            .is_err());
        let backup = db.export_all().unwrap();
        db.import_all(&backup).unwrap();
        assert_eq!(status(&agent, &db, &id).unwrap()["status"], "unknown");
        assert!(agent
            .submit_popup(&db, submit(&id, "private title"))
            .is_err());
    }
    #[test]
    fn failure_to_record_a_review_rolls_back_the_batch_and_partial_reviews_are_itemized() {
        let db = Db::open_in_memory().unwrap();
        let agent = AgentControl::new(PathBuf::new());
        let id = new_session_id(&db).unwrap();
        db.conn
            .lock()
            .unwrap()
            .execute_batch(
                "CREATE TRIGGER fail_receipt BEFORE INSERT ON agent_reviews
            BEGIN SELECT RAISE(ABORT,'receipt failed'); END;",
            )
            .unwrap();
        assert!(agent.submit_popup(&db, submit(&id, "test")).is_err());
        assert!(db.get_tasks().unwrap().is_empty());
        db.conn
            .lock()
            .unwrap()
            .execute_batch("DROP TRIGGER fail_receipt")
            .unwrap();
        let body = serde_json::from_value(json!({"session_id":id,"accepted_proposals":[
            {"action":"create","title":"example"},{"action":"delete","task_id":1234}]}))
        .unwrap();
        let result = agent.submit_popup(&db, body).unwrap();
        assert_eq!(result.outcome, "partial");
        assert_eq!(result.failed_indices, vec![1]);
        assert_eq!(db.get_tasks().unwrap().len(), 1);
    }
}
