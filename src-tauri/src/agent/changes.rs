//! Local, read-only net changes. Page validation and row hydration share
//! one snapshot. A broken interval must never look like an empty delta.
use super::{reads, Db};
use rusqlite::{params, Connection};
use serde_json::{json, Value};
use std::collections::HashMap;

fn reset() -> Value {
    json!({"reset_required":true,"code":"RESET_REQUIRED","changes":[],"count":0,
        "next_cursor":null,"change_cursor":null,"message":"变更位置已失效，请按原范围重新读取一致分页清单"})
}

pub(super) fn read(conn: &Connection, query: &HashMap<String, String>) -> Result<Value, String> {
    let since = query
        .get("since")
        .filter(|s| !s.is_empty())
        .ok_or("请提供首次一致查询返回的 change_cursor 作为 since")?;
    let scope = query.get("group_id").filter(|s| !s.is_empty());
    let (epoch, rev, oldest): (String, i64, i64) = conn
        .query_row("SELECT * FROM agent_revision", [], |r| {
            Ok((r.get(0)?, r.get(1)?, r.get(2)?))
        })
        .map_err(|e| e.to_string())?;
    let Some(lo) = since.split('.').nth(1).and_then(|v| v.parse::<i64>().ok()) else {
        return Ok(reset());
    };
    if lo < oldest || lo > rev || *since != format!("{epoch}.{lo}") {
        return Ok(reset());
    }
    let mut q = query.clone();
    q.insert("consistent".into(), "true".into());
    let path = "/v1/changes";
    let page = match reads::Page::new(conn, path, &q) {
        Ok(p) => p,
        Err(e) if e.starts_with("STALE_CURSOR") => return Ok(reset()),
        Err(e) => return Err(e),
    };
    let mut items = Vec::new();
    let mut ids = Vec::<i64>::new();
    let mut more = false;
    if lo < rev {
        let (count,invalid):(i64,bool)=conn.query_row(
            "SELECT count(*),coalesce(max(kind='reset'),0) FROM agent_changes WHERE seq>? AND seq<=?",
            params![lo,rev], |r|Ok((r.get(0)?,r.get(1)?))).map_err(|e|e.to_string())?;
        if count != rev - lo || invalid {
            return Ok(reset());
        }
        let mut stmt = conn
            .prepare_cached(include_str!("../../../agent/changes.sql"))
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(params![lo, rev, scope, page.limit + 1, page.offset], |r| {
                let kind: String = r.get(0)?;
                let uid: String = r.get(1)?;
                let id: Option<i64> = r.get(2)?;
                let removed: bool = r.get(3)?;
                let notes: bool = r.get(4)?;
                let direct: bool = r.get(5)?;
                Ok((kind, uid, id, removed, notes, direct))
            })
            .map_err(|e| e.to_string())?;
        for row in rows {
            let (kind, uid, id, removed, notes, direct) = row.map_err(|e| e.to_string())?;
            if items.len() == page.limit {
                more = true;
                break;
            }
            let mut item =
                json!({"kind":kind,"uid":uid,"action":if removed {"remove"}else{"upsert"}});
            if !removed {
                if kind == "group" {
                    item["group"]=conn.query_row("SELECT uid,name,goal,archived_at,updated_at,updated_by FROM task_groups WHERE uid=?",
                        [&uid],|r|Ok(json!({"uid":r.get::<_,String>(0)?,"name":r.get::<_,String>(1)?,
                            "goal":r.get::<_,String>(2)?,"archived_at":r.get::<_,Option<i64>>(3)?,
                            "updated_at":r.get::<_,i64>(4)?,"updated_by":r.get::<_,String>(5)?}))).map_err(|e|e.to_string())?;
                } else {
                    item["direct"] = json!(direct);
                    item["notes_changed"] = json!(notes);
                    ids.push(id.ok_or("任务编号缺失")?);
                }
            }
            items.push(item);
        }
        let mut cards = Db::tasks_by_ids_in(conn, &ids)?.into_iter();
        for item in &mut items {
            if item["kind"] == "task" && item["action"] == "upsert" {
                let task = cards.next().ok_or("无法读取变更任务")?;
                let mut card = reads::compact_task(&task);
                if task.origin_id.is_some() {
                    card["origin_id"] = json!(task.origin_id);
                }
                card["task_uid"] = item["uid"].clone();
                card["updated_at"] = json!(task.updated_at);
                item["task"] = card;
            }
        }
    }
    let mut out = json!({"reset_required":false,"generated_at":page.now,"refresh_time_filters":true,
        "count":items.len(),"changes":items});
    page.finish(path, &q, &mut out, more);
    if more {
        out["change_cursor"] = Value::Null;
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::AgentBatchOp;

    #[test]
    fn projected_changes_match_scoped_pages_and_detect_intervening_writes() {
        let db = Db::open_in_memory().unwrap();
        let fixture: Value =
            serde_json::from_str(include_str!("../../../agent/fixtures/changes.json")).unwrap();
        let run = |name: &str| {
            let ops: Vec<AgentBatchOp> = serde_json::from_value(fixture[name].clone()).unwrap();
            db.execute_batch_ops(&ops).unwrap()
        };
        let group = run("setup").created_group_ids.remove(0);
        let full = || {
            reads::snapshot(&db, |conn| {
                reads::collection(
                    conn,
                    "/v1/tasks",
                    &HashMap::from([
                        ("group_id".into(), group.clone()),
                        ("compact".into(), "true".into()),
                        ("include_done".into(), "true".into()),
                        ("consistent".into(), "true".into()),
                    ]),
                )
            })
            .unwrap()
        };
        let as_map = |result: &Value| {
            result["tasks"]
                .as_array()
                .unwrap()
                .iter()
                .map(|t| (t["task_uid"].as_str().unwrap().to_owned(), t.clone()))
                .collect::<HashMap<_, _>>()
        };
        let initial = full();
        let mut cache = as_map(&initial);
        let mut since = initial["change_cursor"].as_str().unwrap().to_owned();
        let delta =
            |q: &HashMap<String, String>| reads::snapshot(&db, |conn| read(conn, q)).unwrap();
        for step in [
            "move", "complete", "note", "remove", "restore", "unlink", "leave", "finish",
        ] {
            run(step);
            let mut query = HashMap::from([
                ("since".into(), since.clone()),
                ("group_id".into(), group.clone()),
                ("limit".into(), "2".into()),
            ]);
            loop {
                let page = delta(&query);
                assert_eq!(page["reset_required"], false);
                assert!(!page.to_string().contains("内部细节"));
                assert!(!page.to_string().contains("外部"));
                for row in page["changes"].as_array().unwrap() {
                    let uid = row["uid"].as_str().unwrap().to_string();
                    if row["action"] == "remove" {
                        cache.remove(&uid);
                    } else {
                        let mut card = row["task"].clone();
                        card.as_object_mut().unwrap().remove("updated_at");
                        cache.insert(uid, card);
                    }
                }
                if let Some(next) = page["next_cursor"].as_str() {
                    assert!(page["change_cursor"].is_null());
                    query.insert("cursor".into(), next.into());
                } else {
                    since = page["change_cursor"].as_str().unwrap().to_owned();
                    break;
                }
            }
            let all = full();
            assert_eq!(cache, as_map(&all), "{step}");
            assert_eq!(all["change_cursor"], since);
        }
        let mut q = HashMap::from([
            ("since".to_string(), since),
            ("limit".to_string(), "1".to_string()),
        ]);
        assert_eq!(delta(&q)["count"], 0);
        db.conn
            .lock()
            .unwrap()
            .execute_batch("UPDATE tasks SET updated_at=1 WHERE id IN (1,6)")
            .unwrap();
        q.insert(
            "cursor".into(),
            delta(&q)["next_cursor"].as_str().unwrap().to_string(),
        );
        db.conn
            .lock()
            .unwrap()
            .execute_batch("UPDATE tasks SET priority=1 WHERE id=6")
            .unwrap();
        assert_eq!(delta(&q)["code"], "RESET_REQUIRED");
        q.remove("cursor");
        db.conn
            .lock()
            .unwrap()
            .execute_batch("UPDATE agent_store SET epoch=lower(hex(randomblob(16)))")
            .unwrap();
        assert_eq!(delta(&q)["reset_required"], true);
    }
}
