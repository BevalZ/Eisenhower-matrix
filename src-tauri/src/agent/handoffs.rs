//! Explicit local summaries, separate from the board, sync and review text.
use super::{changes, reads, Db};
use chrono::Utc;
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};

#[derive(Default, Serialize, Deserialize)]
#[serde(default)]
struct Summary {
    goal: String,
    progress: String,
    pending: String,
    result: String,
    next: String,
    task_uids: Vec<String>,
    session_ids: Vec<String>,
}

#[derive(Deserialize)]
pub(crate) struct Input {
    group_id: String,
    change_cursor: String,
    expected_version: Option<String>,
    #[serde(default)]
    clear: bool,
    #[serde(flatten)]
    summary: Summary,
}

fn tracked(
    conn: &Connection,
    group: &str,
    uids: &[String],
) -> Result<Vec<(String, Option<i64>)>, String> {
    let mut stmt = conn
        .prepare_cached(
            "SELECT j.value,t.id FROM json_each(?) j LEFT JOIN tasks t
        ON t.uid=j.value AND t.group_uid=? AND t.deleted_at IS NULL ORDER BY j.key",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(params![json!(uids).to_string(), group], |r| {
            Ok((r.get(0)?, r.get(1)?))
        })
        .map_err(|e| e.to_string())?;
    rows.collect::<Result<_, _>>().map_err(|e| e.to_string())
}

impl Summary {
    fn validate(&mut self) -> Result<(), String> {
        let mut any = false;
        for field in [
            &mut self.goal,
            &mut self.progress,
            &mut self.pending,
            &mut self.result,
            &mut self.next,
        ] {
            if field.chars().count() > 1000 {
                return Err("每项交接内容最多 1000 字".into());
            }
            *field = field.trim().to_string();
            any |= !field.is_empty();
        }
        if !any {
            return Err("请填写交接内容".into());
        }
        for (ids, limit) in [(&self.task_uids, 20), (&self.session_ids, 8)] {
            if ids.len() > limit
                || ids.iter().collect::<HashSet<_>>().len() != ids.len()
                || ids
                    .iter()
                    .any(|id| id.trim().is_empty() || id.chars().count() > 256)
            {
                return Err("交接引用无效或重复".into());
            }
        }
        if self.session_ids.iter().any(|id| {
            !id.bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
        }) {
            return Err("交接引用无效或重复".into());
        }
        Ok(())
    }
}

pub(crate) fn save(db: &Db, input: Input) -> Result<Value, String> {
    save_inner(db,input,false)
}

pub(super) fn save_inner(db: &Db, mut input: Input, bridge: bool) -> Result<Value, String> {
    let mut conn = db.conn.lock().map_err(|e| e.to_string())?;
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|e| e.to_string())?;
    let group = &input.group_id;
    if bridge {
        let access = super::access::Policy::load(&tx)?;
        if access.mode!="direct" || !access.allows_group(group) {return Err(super::access::DENIED.into());}
    }
    let exists: bool = tx
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM task_groups WHERE uid=?)",
            [group],
            |r| r.get(0),
        )
        .map_err(|e| e.to_string())?;
    if !exists {
        return Err("任务组不存在".into());
    }
    if input.change_cursor != reads::revision(&tx)? {
        return Err("STALE_HANDOFF 看板已变化，请重新读取并核对交接".into());
    }
    let prior: Option<String> = tx
        .query_row(
            "SELECT version FROM agent_handoffs WHERE group_uid=?",
            [group],
            |r| r.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    if prior != input.expected_version {
        return Err("HANDOFF_CONFLICT 已有其他交接，请重新读取".into());
    }
    if input.clear {
        if prior.is_none() {
            return Err("没有可清除的交接".into());
        }
        tx.execute("DELETE FROM agent_handoffs WHERE group_uid=?", [group])
            .map_err(|e| e.to_string())?;
        tx.commit().map_err(|e| e.to_string())?;
        return Ok(json!({"cleared":true,"group_id":group}));
    }
    input.summary.validate()?;
    if tracked(&tx, group, &input.summary.task_uids)?
        .iter()
        .any(|(_, id)| id.is_none())
    {
        return Err("请核对交接中引用的组内任务".into());
    }
    let payload = serde_json::to_string(&input.summary).map_err(|e| e.to_string())?;
    let version = uuid::Uuid::new_v4().to_string();
    let saved_at: i64 = tx
        .query_row(
            "SELECT max(?,coalesce(max(saved_at)+1,0)) FROM agent_handoffs",
            [Utc::now().timestamp_millis()],
            |r| r.get(0),
        )
        .map_err(|e| e.to_string())?;
    tx.execute("INSERT OR REPLACE INTO agent_handoffs(group_uid,version,saved_at,baseline,payload) VALUES(?,?,?,?,?)",
        params![group,version,saved_at,input.change_cursor,payload]).map_err(|e|e.to_string())?;
    tx.commit().map_err(|e| e.to_string())?;
    Ok(
        json!({"saved":true,"group_id":group,"version":version,"saved_at":saved_at,"change_cursor":input.change_cursor}),
    )
}

pub(crate) fn resume(db: &Db, group_id: Option<&str>) -> Result<Value, String> {
    reads::snapshot(db, |conn| resume_in(conn, group_id))
}

pub(super) fn resume_in(conn: &Connection, group_id: Option<&str>) -> Result<Value, String> {
    let group = match group_id {
        Some(id) => id.to_string(),
        None => {
            let latest: Option<String> = conn
                .query_row(
                    "SELECT group_uid FROM agent_handoffs ORDER BY saved_at DESC,group_uid LIMIT 1",
                    [],
                    |r| r.get(0),
                )
                .optional()
                .map_err(|e| e.to_string())?;
            let Some(id) = latest else {
                return Ok(json!({"found":false}));
            };
            id
        }
    };
    let info=conn.query_row("SELECT uid,name,goal,archived_at FROM task_groups WHERE uid=?",[&group],
        |r|Ok(json!({"uid":r.get::<_,String>(0)?,"name":r.get::<_,String>(1)?,"goal":r.get::<_,String>(2)?,
            "archived_at":r.get::<_,Option<i64>>(3)?}))).optional().map_err(|e|e.to_string())?.ok_or("任务组不存在")?;
    let saved: Option<(String, i64, String, String)> = conn
        .query_row(
            "SELECT version,saved_at,baseline,payload FROM agent_handoffs WHERE group_uid=?",
            [&group],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    let brief = reads::brief(conn, &HashMap::from([("group_id".into(), group.clone())]))?;
    let mut out = json!({"found":saved.is_some(),"group":info,"brief":brief,"change_cursor":brief["change_cursor"]});
    let Some((version, saved_at, baseline, payload)) = saved else {
        return Ok(out);
    };
    let summary: Summary = serde_json::from_str(&payload).map_err(|e| e.to_string())?;
    let links = tracked(conn, &group, &summary.task_uids)?;
    let ids = links.iter().filter_map(|(_, id)| *id).collect::<Vec<_>>();
    let mut cards = Db::tasks_by_ids_in(conn, &ids)?.into_iter();
    let mut tasks = Vec::new();
    for (uid, id) in links {
        if id.is_some() {
            let task = cards.next().ok_or("无法读取交接任务")?;
            let mut value = reads::compact_task(&task);
            value["task_uid"] = json!(uid);
            value["updated_at"] = json!(task.updated_at);
            tasks.push(value);
        } else {
            tasks.push(json!({"task_uid":uid,"unavailable":true}));
        }
    }
    let mut stmt = conn
        .prepare_cached(include_str!("../../../agent/handoff-reviews.sql"))
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(
            params![
                json!(summary.session_ids).to_string(),
                Utc::now().timestamp_millis() - 2_592_000_000
            ],
            |r| r.get::<_, String>(0),
        )
        .map_err(|e| e.to_string())?;
    let mut reviews = Vec::<Value>::new();
    for row in rows {
        reviews.push(
            serde_json::from_str(&row.map_err(|e| e.to_string())?).map_err(|e| e.to_string())?,
        );
    }
    let mut handoff = json!(summary);
    handoff["change_cursor"] = json!(baseline);
    handoff["version"] = json!(version);
    handoff["saved_at"] = json!(saved_at);
    out["handoff"] = handoff;
    out["tasks"] = json!(tasks);
    out["reviews"] = json!(reviews);
    out["delta"] = changes::read(
        conn,
        &HashMap::from([
            ("since".into(), baseline),
            ("group_id".into(), group),
            ("limit".into(), "20".into()),
        ]),
    )?;
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent::{new_session_id, AgentControl};
    use crate::models::AgentBatchOp;
    use std::path::PathBuf;
    #[test]
    fn reload_separates_receipts_from_notes_and_resets_on_restore() {
        let db = Db::open_in_memory().unwrap();
        let f: Value =
            serde_json::from_str(include_str!("../../../agent/fixtures/changes.json")).unwrap();
        let run = |name: &str| {
            db.execute_batch_ops(
                &serde_json::from_value::<Vec<AgentBatchOp>>(f[name].clone()).unwrap(),
            )
            .unwrap()
        };
        let group = run("setup").created_group_ids.remove(0);
        let session = new_session_id(&db).unwrap();
        let uid: String = db
            .conn
            .lock()
            .unwrap()
            .query_row("SELECT uid FROM tasks WHERE id=4", [], |r| r.get(0))
            .unwrap();
        let empty = resume(&db, Some(&group)).unwrap();
        assert_eq!(empty["found"], false);
        let input = json!({"group_id":group,"change_cursor":empty["change_cursor"],"goal":"prepare release",
            "progress":"private handoff", "task_uids":[uid], "session_ids":[session], "extra":"never persist"});
        let store = |input: &Value| save(&db, serde_json::from_value(input.clone()).unwrap());
        let saved = store(&input).unwrap();
        assert!(store(&input).unwrap_err().contains("HANDOFF_CONFLICT"));
        let agent = AgentControl::new(PathBuf::new());
        agent
            .submit_popup(
                &db,
                serde_json::from_value(json!({
                    "session_id":session,"note":"private reply","rejected_count":1,
                    "accepted_proposals":[{"action":"complete","task_id":2}]
                }))
                .unwrap(),
            )
            .unwrap();
        run("leave");
        let read = resume(&db, None).unwrap();
        assert_eq!(read["handoff"]["progress"], "private handoff");
        assert_eq!(read["handoff"]["version"], saved["version"]);
        assert_eq!(read["tasks"][0]["unavailable"], true);
        assert_eq!(read["reviews"][0]["applied_count"], 1);
        assert_eq!(read["reviews"][0]["rejected_count"], 1);
        assert!(!read.to_string().contains("private reply"));
        assert!(!read.to_string().contains("never persist"));
        assert!(store(&input).unwrap_err().contains("STALE_HANDOFF"));
        let backup = db.export_all().unwrap();
        assert!(!backup.contains("private handoff"));
        db.import_all(&backup).unwrap();
        assert_eq!(resume(&db, None).unwrap()["found"], false);
        assert_eq!(
            changes::read(
                &db.conn.lock().unwrap(),
                &HashMap::from([(
                    "since".into(),
                    read["change_cursor"].as_str().unwrap().to_string()
                )])
            )
            .unwrap()["reset_required"],
            true
        );
    }
}
