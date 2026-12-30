//! Read a page and its revision in one SQLite snapshot. See agent/reads.mjs.
use super::{effective_done_filter, filter_tasks_at, parse_bool_query, workspace_page, Db, Task};
use crate::{planning, workspace};
use chrono::{Local, Utc};
use rusqlite::{params, params_from_iter, types::Value as Param, Connection, OptionalExtension};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::sync::OnceLock;

type Query = HashMap<String, String>;

pub(super) fn snapshot<T>(
    db: &Db,
    read: impl FnOnce(&Connection) -> Result<T, String>,
) -> Result<T, String> {
    let mut conn = db.conn.lock().map_err(|e| e.to_string())?;
    let tx = conn.transaction().map_err(|e| e.to_string())?;
    read(&tx)
}

pub(super) fn revision(conn: &Connection) -> Result<String, String> {
    conn.query_row("SELECT epoch||'.'||rev FROM agent_revision", [], |r| {
        r.get(0)
    })
    .map_err(|e| e.to_string())
}

pub(super) fn duplicate_titles(conn: &Connection, q: &Query) -> Result<Value, String> {
    let after = q
        .get("after")
        .map_or(Ok(0), |v| v.parse::<i64>())
        .ok()
        .filter(|v| *v >= 0)
        .ok_or("无效的查重位置")?;
    let mut stmt = conn
        .prepare_cached(include_str!("../../../agent/duplicate-titles.sql"))
        .map_err(|e| e.to_string())?;
    let mut titles = stmt
        .query_map(params![q.get("group_id"), after], |r| {
            Ok((
                r.get::<_, i64>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, f64>(2)?,
            ))
        })
        .map_err(|e| e.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;
    let next = (titles.len() > 500).then(|| titles[499].0);
    titles.truncate(500);
    Ok(json!({"titles":titles,"change_cursor":revision(conn)?,"next_id":next}))
}

pub(super) fn wants_brief(query: &Query) -> bool {
    query.get("view").is_some_and(|v| v == "brief") || query.contains_key("group_id")
}

pub(super) fn brief(conn: &Connection, query: &Query) -> Result<Value, String> {
    if parse_bool_query(query, "include_done") == Some(true) {
        return Err("简报只包含当前待办，请去掉 include_done".into());
    }
    static SQL: OnceLock<String> = OnceLock::new();
    let sql = SQL.get_or_init(|| {
        include_str!("../../../agent/brief.sql").replace(
            "/* task-edges.sql */",
            include_str!("../../../agent/task-edges.sql"),
        )
    });
    let now = Local::now();
    let midnight = crate::db::local_midnight_ms(now.date_naive().succ_opt().ok_or("无效日期")?)?;
    let group = query.get("group_id");
    if group.is_some_and(|s| s.trim().is_empty()) {
        return Err("请指定有效的任务组 UID".into());
    }
    let body: String = conn
        .prepare_cached(sql)
        .map_err(|e| e.to_string())?
        .query_row(params![now.timestamp_millis(), midnight, group], |r| {
            r.get(0)
        })
        .map_err(|e| e.to_string())?;
    let mut out: Value = serde_json::from_str(&body).map_err(|e| e.to_string())?;
    out["change_cursor"] = json!(revision(conn)?);
    Ok(out)
}

fn cursor_for(path: &str, query: &Query, mark: &str, now: i64, offset: usize) -> String {
    let mut fields: Vec<_> = query
        .iter()
        .filter(|(key, _)| !matches!(key.as_str(), "cursor" | "consistent" | "token"))
        .collect();
    fields.sort();
    let prefix = format!("{mark}.{now}.{offset}");
    let payload = json!([path, fields, prefix]).to_string();
    format!("{prefix}.{:x}", Sha256::digest(payload.as_bytes()))
}

const STALE: &str = "STALE_CURSOR 查询条件或看板已变化，请从第一页重新读取";

pub(super) struct Page {
    pub offset: usize,
    pub limit: usize,
    pub now: i64,
    pub stable: bool,
    pub mark: String,
}

impl Page {
    pub fn new(conn: &Connection, path: &str, q: &Query) -> Result<Self, String> {
        let stable = parse_bool_query(q, "consistent") == Some(true) || q.contains_key("cursor");
        if stable && q.contains_key("offset") {
            return Err("一致分页不能使用 offset".into());
        }
        let (limit, mut offset) = workspace_page(q)?;
        let mut now = Utc::now().timestamp_millis();
        let mark = revision(conn)?;
        if let Some(cursor) = q.get("cursor") {
            let mut fields = cursor.split('.').skip(2);
            now = fields
                .next()
                .and_then(|v| v.parse().ok())
                .filter(|n| *n > 0 && *n <= 9_007_199_254_740_991)
                .ok_or(STALE)?;
            offset = fields
                .next()
                .and_then(|v| v.parse::<usize>().ok())
                .filter(|n| *n > 0 && *n as u64 <= 9_007_199_254_740_991)
                .ok_or(STALE)?;
            if cursor != &cursor_for(path, q, &mark, now, offset) {
                return Err(STALE.into());
            }
        }
        Ok(Self {
            limit,
            offset,
            now,
            stable,
            mark,
        })
    }
    pub fn finish(&self, path: &str, q: &Query, out: &mut Value, more: bool) {
        if self.stable {
            out["change_cursor"] = json!(self.mark);
            out["next_cursor"] = json!(more.then(|| cursor_for(
                path,
                q,
                &self.mark,
                self.now,
                self.offset + self.limit
            )));
        } else {
            out["next_offset"] = json!(more.then_some(self.offset + self.limit));
        }
    }
}

/// Slots survive a move or deletion. Follow only declared links, starting
/// at a root. Hidden ancestors still contribute to a descendant's number.
pub(super) fn lookup(conn: &Connection, key: &str) -> Result<Option<i64>, String> {
    let mut parts = key.split('.');
    let Some(root) = parts
        .next()
        .and_then(|s| s.parse::<i64>().ok())
        .filter(|&id| id > 0)
    else {
        return Ok(None);
    };
    if !key.contains('.') {
        return Ok(Some(root));
    }
    let mut id = root;
    let mut stmt = conn
        .prepare_cached(
            "SELECT c.id FROM tasks p
        JOIN task_child_slots s ON p.uid=s.parent_uid AND s.slot=?1
        JOIN tasks c ON c.uid=s.child_uid AND json_extract(c.links,'$.parent_uid')=s.parent_uid
        WHERE p.id=?2 AND (?2<>?3 OR json_extract(p.links,'$.parent_uid') IS NULL)",
        )
        .map_err(|e| e.to_string())?;
    for p in parts {
        let Some(slot) = p.parse::<i64>().ok().filter(|&n| n > 0) else {
            return Ok(None);
        };
        id = match stmt
            .query_row(params![slot, id, root], |r| r.get(0))
            .optional()
            .map_err(|e| e.to_string())?
        {
            Some(n) => n,
            None => return Ok(None),
        };
    }
    Ok(Some(id))
}

fn query_tasks(
    conn: &Connection,
    q: &Query,
    page: Option<&Page>,
) -> Result<(Vec<Task>, bool), String> {
    if q.get("status")
        .is_some_and(|s| !workspace::STATUSES.contains(&s.as_str()))
    {
        return Err("无效的任务状态".into());
    }
    if q.get("sort").is_some_and(|s| s == "execution") {
        return Err("请由 Agent 决定顺序，用 task_ids 在小窗呈现".into());
    }
    let trash = parse_bool_query(q, "deleted_only") == Some(true);
    let all = parse_bool_query(q, "include_deleted") == Some(true);
    let readiness =
        parse_bool_query(q, "blocked").is_some() || parse_bool_query(q, "actionable").is_some();
    if trash && readiness {
        return Ok((Vec::new(), false));
    }
    let mut sql = String::from("SELECT ");
    sql.push_str(include_str!("../../../agent/task-columns.sql"));
    sql.push_str(" FROM tasks WHERE ");
    sql.push_str(if trash {
        "deleted_at IS NOT NULL"
    } else if all && !readiness {
        "1"
    } else {
        "deleted_at IS NULL"
    });
    let mut binds: Vec<Param> = Vec::new();
    if let Some(done) = effective_done_filter(q) {
        sql.push_str(if done { " AND done=1" } else { " AND done=0" });
    }
    if let Some(status) = q.get("status") {
        sql.push_str(" AND status=?");
        binds.push(status.clone().into());
    } else if !trash {
        sql.push_str(" AND status<>'canceled'");
    }
    if let Some(group) = q.get("group_id") {
        sql.push_str(" AND group_uid=?");
        binds.push(group.clone().into());
    }
    if let Some(raw) = q.get("ids") {
        let mut ids = Vec::new();
        for key in raw.split(',') {
            if let Some(id) = lookup(conn, key.trim().trim_start_matches('#'))? {
                ids.push(id);
            }
        }
        sql.push_str(" AND id IN (SELECT value FROM json_each(?))");
        binds.push(json!(ids).to_string().into());
    }
    if let Some(raw) = q.get("uids") {
        let uids = raw.split(',').filter(|s| !s.is_empty()).collect::<Vec<_>>();
        if uids.is_empty() || uids.len() > 100 {
            return Err("uids 需要 1–100 个任务 UID".into());
        }
        sql.push_str(" AND uid IN (SELECT value FROM json_each(?))");
        binds.push(json!(uids).to_string().into());
    }
    let now = page.map_or_else(|| Utc::now().timestamp_millis(), |p| p.now);
    if parse_bool_query(q, "overdue") == Some(true) {
        sql.push_str(" AND done=0 AND due_at IS NOT NULL AND due_at<?");
        binds.push(now.into());
    }
    for (key, condition) in [
        ("quadrant", " AND quadrant=?"),
        ("due_after", " AND due_at>=?"),
        ("due_before", " AND due_at<=?"),
        ("completed_after", " AND completed_at>=?"),
        ("completed_before", " AND completed_at<=?"),
        ("created_after", " AND created_at>=?"),
        ("created_before", " AND created_at<=?"),
    ] {
        if let Some(n) = q.get(key).and_then(|s| s.parse::<i64>().ok()) {
            sql.push_str(condition);
            binds.push(n.into());
        }
    }
    let sort = q
        .get("sort")
        .map(|v| v.trim().to_ascii_lowercase())
        .unwrap_or_default();
    sql.push_str(match sort.as_str() {
        "due_asc" => " ORDER BY due_at IS NULL,due_at,priority DESC,id",
        "created_desc" => " ORDER BY created_at DESC,id DESC",
        "created_asc" | "oldest" => " ORDER BY created_at,id",
        "completed_desc" => " ORDER BY coalesce(completed_at,0) DESC,id DESC",
        _ if trash => " ORDER BY deleted_at DESC,id DESC",
        _ => " ORDER BY done,priority DESC,id",
    });
    let push_page = page.is_some()
        && ![
            "q",
            "tag",
            "tags",
            "parent_id",
            "archived",
            "blocked",
            "actionable",
            "recurring",
            "has_due",
            "due_within_hours",
        ]
        .iter()
        .any(|k| q.contains_key(*k));
    if let Some(p) = page.filter(|_| push_page) {
        sql.push_str(" LIMIT ? OFFSET ?");
        binds.push(((p.limit + 1) as i64).into());
        binds.push((p.offset as i64).into());
    }
    let mut stmt = conn.prepare_cached(&sql).map_err(|e| e.to_string())?;
    let mut rows = stmt
        .query_map(params_from_iter(binds), crate::db::read_task)
        .map_err(|e| e.to_string())?;
    let Some(p) = page else {
        let mut all = rows
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;
        planning::attach(conn, &mut all)?;
        return Ok((filter_tasks_at(all, q, now), false));
    };
    let mut query = q.clone();
    query.remove("limit");
    if push_page {
        let mut selected = rows
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;
        planning::attach(conn, &mut selected)?;
        let mut selected = filter_tasks_at(selected, &query, now);
        let more = selected.len() > p.limit;
        selected.truncate(p.limit);
        return Ok((selected, more));
    }
    let mut skip = if push_page { 0 } else { p.offset };
    let mut out = Vec::with_capacity(p.limit);
    let mut fill = None;
    // SQLite already ordered the stream. Keep scanning until one additional
    // matching row is found. A sparse filter can match far past the first page.
    loop {
        let mut chunk = rows
            .by_ref()
            .take(128)
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;
        if chunk.is_empty() {
            return Ok((out, false));
        }
        if fill.is_none() {
            fill = Some(planning::plan_reader(conn, None)?);
        }
        if let Some(attach) = &fill {
            for t in &mut chunk {
                attach(t)?;
            }
        }
        for task in filter_tasks_at(chunk, &query, now) {
            if skip > 0 {
                skip -= 1;
                continue;
            }
            if out.len() == p.limit {
                return Ok((out, true));
            }
            out.push(task);
        }
    }
}

pub(super) fn compact_task(t: &Task) -> Value {
    json!({
        "id": t.id, "display_id": t.display_id, "title": t.title, "quadrant": t.quadrant, "priority": t.priority,
        "done": t.done, "due_at": t.due_at, "status":t.status, "group_id":t.group_id,
        "note_count":t.note_count, "archived":t.archived_at.is_some() || t.group_archived_at.is_some(),
        "tags": crate::db::extract_tags(&t.title, &t.description), "plan": t.plan,
    })
}

pub(super) fn collection(conn: &Connection, path: &str, q: &Query) -> Result<Value, String> {
    let compact = parse_bool_query(q, "compact") == Some(true);
    let page = if path != "/v1/tasks" || compact {
        Some(Page::new(conn, path, q)?)
    } else {
        None
    };
    let mut out = json!({});
    if path == "/v1/tasks" {
        if !compact
            && (q.contains_key("offset")
                || q.contains_key("cursor")
                || parse_bool_query(q, "consistent") == Some(true))
        {
            return Err("使用 offset 或一致分页时请设置 compact=true".into());
        }
        let (tasks, more) = query_tasks(conn, q, page.as_ref())?;
        let include_uid = page.as_ref().is_some_and(|p| p.stable)
            || parse_bool_query(q, "include_uid") == Some(true)
            || q.contains_key("uids");
        let mut values = Vec::with_capacity(tasks.len());
        for task in tasks {
            let mut item = if compact {
                let mut card = compact_task(&task);
                if page.as_ref().is_some_and(|p| p.stable) && task.origin_id.is_some() {
                    card["origin_id"] = json!(task.origin_id);
                }
                card
            } else {
                serde_json::to_value(&task).map_err(|e| e.to_string())?
            };
            if include_uid {
                let uid: String = conn
                    .prepare_cached("SELECT uid FROM tasks WHERE id=?")
                    .map_err(|e| e.to_string())?
                    .query_row([task.id], |r| r.get(0))
                    .map_err(|e| e.to_string())?;
                item["task_uid"] = json!(uid);
            }
            values.push(item);
        }
        out = json!({"count":values.len(),"tasks":values});
        if let Some(p) = page {
            p.finish(path, q, &mut out, more);
        }
        return Ok(out);
    }
    let page = page.ok_or("无效的分页")?;
    let mut items = if path == "/v1/groups" {
        let mut stmt=conn.prepare_cached("SELECT uid,name,goal,archived_at,updated_at,updated_by FROM task_groups ORDER BY updated_at DESC,uid LIMIT ? OFFSET ?").map_err(|e|e.to_string())?;
        let rows=stmt.query_map(params![page.limit+1,page.offset],|r|Ok(json!({
            "uid":r.get::<_,String>(0)?,"name":r.get::<_,String>(1)?,"goal":r.get::<_,String>(2)?,
            "archived_at":r.get::<_,Option<i64>>(3)?,"updated_at":r.get::<_,i64>(4)?,"updated_by":r.get::<_,String>(5)?
        }))).map_err(|e|e.to_string())?;
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?
    } else if path == "/v1/history/notes" {
        let mut stmt = conn
            .prepare_cached(include_str!("../../../agent/reusable-notes.sql"))
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(params![page.limit + 1, page.offset], |r| {
                Ok(json!({
                    "task_id":r.get::<_,i64>(0)?,"body":r.get::<_,String>(1)?,"reusable":true
                }))
            })
            .map_err(|e| e.to_string())?;
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?
    } else {
        let id = path
            .split('/')
            .nth(3)
            .and_then(|v| v.parse::<i64>().ok())
            .ok_or("任务编号无效")?;
        out["task_id"] = json!(id);
        workspace::notes(conn, id, true, page.limit as i64 + 1, page.offset as i64)?
            .into_iter()
            .map(|n| json!(n))
            .collect()
    };
    page.finish(path, q, &mut out, items.len() > page.limit);
    items.truncate(page.limit);
    out["count"] = json!(items.len());
    out[if path == "/v1/groups" {
        "groups"
    } else {
        "notes"
    }] = json!(items);
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::AgentBatchOp;
    fn fixture() -> (Db, Value) {
        let db = Db::open_in_memory().unwrap();
        let data: Value =
            serde_json::from_str(include_str!("../../../agent/fixtures/briefing.json")).unwrap();
        let ops: Vec<AgentBatchOp> = serde_json::from_value(data["ops"].clone()).unwrap();
        db.execute_batch_ops(&ops).unwrap();
        (db, data)
    }
    #[test]
    fn duplicate_candidates_are_active_and_in_exactly_one_group() {
        let db = Db::open_in_memory().unwrap();
        let fixture: Value =
            serde_json::from_str(include_str!("../../../agent/fixtures/workspace.json")).unwrap();
        let setup = db
            .execute_batch_ops(&serde_json::from_value::<Vec<_>>(fixture["setup"].clone()).unwrap())
            .unwrap();
        let q = Query::from([("group_id".into(), setup.created_group_ids[0].clone())]);
        let read = |query: &Query| snapshot(&db, |c| duplicate_titles(c, query)).unwrap();
        assert_eq!(read(&q)["titles"].as_array().unwrap().len(), 4);
        assert_eq!(read(&Query::new())["titles"][0][0], 5);
        db.execute_batch_ops(&serde_json::from_value::<Vec<_>>(fixture["finish"].clone()).unwrap())
            .unwrap();
        assert_eq!(read(&q)["titles"], json!([]));
    }

    #[test]
    fn shared_brief_counts_waits_without_treating_all_deadlines_as_actionable() {
        let (db, f) = fixture();
        let view = snapshot(&db, |c| brief(c, &Query::new())).unwrap();
        for key in [
            "attention_count",
            "ready_count",
            "blocked_count",
            "waiting_count",
            "in_review_count",
        ] {
            assert_eq!(view[key], f[key]);
        }
        assert_eq!(view["sections"]["ready"]["ids"], f["ready"]);
        assert_eq!(view["tasks"][0]["unlocks"], f["unlocks"]);
        assert!(view.to_string().len() <= 16384);
        assert_eq!(view["tasks"].as_array().unwrap().len(), 4);
    }
    #[test]
    fn sparse_filters_keep_scanning_without_truncating_deep_pages() {
        let db = Db::open_in_memory().unwrap();
        let rows: Vec<_> = (0..410)
            .map(|i| AgentBatchOp {
                action: "create".into(),
                title: Some(format!(
                    "验证 {i} {}",
                    if i % 135 == 0 {
                        "#中文"
                    } else if i % 79 == 0 {
                        "#other"
                    } else {
                        ""
                    }
                )),
                priority: Some(60.),
                ..Default::default()
            })
            .collect();
        for batch in rows.chunks(90) {
            db.execute_batch_ops(batch).unwrap();
        }
        for tags in ["中文", "other,中文", "无匹配"] {
            let mut query = Query::from([
                ("tags".into(), tags.into()),
                ("actionable".into(), "true".into()),
            ]);
            let all = snapshot(&db, |c| collection(c, "/v1/tasks", &query)).unwrap();
            let ids = |v: &Value| {
                v["tasks"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|t| t["id"].clone())
                    .collect::<Vec<_>>()
            };
            query.insert("compact".into(), "true".into());
            query.insert("limit".into(), "2".into());
            let mut seen = Vec::new();
            loop {
                let page = snapshot(&db, |c| collection(c, "/v1/tasks", &query)).unwrap();
                seen.extend(ids(&page));
                if page["next_offset"].is_null() {
                    break;
                }
                query.insert("offset".into(), page["next_offset"].to_string());
            }
            assert_eq!(seen, ids(&all));
        }
    }

    #[test]
    fn consistent_pages_share_a_revision_and_do_not_survive_mutations() {
        let (db, f) = fixture();
        let read = |q: &Query| snapshot(&db, |c| collection(c, "/v1/tasks", q));
        let mut q = Query::from([
            ("consistent".into(), "true".into()),
            ("compact".into(), "true".into()),
            ("limit".into(), "2".into()),
        ]);
        let ids = |p: &Value| {
            json!(p["tasks"]
                .as_array()
                .unwrap()
                .iter()
                .map(|t| t["id"].clone())
                .collect::<Vec<_>>())
        };
        let first = read(&q).unwrap();
        assert_eq!(ids(&first), f["first"]);
        q.insert(
            "cursor".into(),
            first["next_cursor"].as_str().unwrap().into(),
        );
        let op = AgentBatchOp {
            action: "update".into(),
            id: Some(1),
            priority: Some(99.),
            ..Default::default()
        };
        let pre = db.preview_batch_ops(std::slice::from_ref(&op)).unwrap();
        let changes = json!(pre);
        assert_eq!(changes["affected_count"], 1);
        assert_eq!(
            changes["changes"][0]["after"]["plan"]["dependent_ids"],
            json!([2, 3])
        );
        let second = read(&q).unwrap();
        assert_eq!(ids(&second), f["second"]);
        assert_eq!(first["change_cursor"], second["change_cursor"]);
        q.insert("limit".into(), "1".into());
        assert!(read(&q).unwrap_err().contains("STALE_CURSOR"));
        q.insert("limit".into(), "2".into());
        db.execute_batch_ops(&[op]).unwrap();
        assert!(read(&q).unwrap_err().contains("STALE_CURSOR"));
        q.remove("cursor");
        q.insert(
            "uids".into(),
            first["tasks"][0]["task_uid"].as_str().unwrap().into(),
        );
        assert_eq!(ids(&read(&q).unwrap()), json!([2]));
    }
}
