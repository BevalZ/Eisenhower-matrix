//! Database-local Bridge policy. Desktop board commands keep their owner's
//! access. Only settings IPC can save a policy, never an Agent request.
use super::{reads, AgentBatchOp, AgentBatchResult, AgentPopupSubmission, Db};
use rusqlite::{params, Connection, TransactionBehavior};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};

pub(crate) const DENIED: &str =
    "ACCESS_DENIED 当前接入权限不允许此操作，请在桌面设置中核对模式和任务组";
// Serialize local settings changes with legacy HTTP mutations. A popup waiter
// releases this lock before waiting and rechecks permissions on delivery.
pub(crate) static GATE: tokio::sync::RwLock<()> = tokio::sync::RwLock::const_new(());

#[derive(Deserialize)]
pub(crate) struct Settings {
    mode: String,
    #[serde(deserialize_with = "Deserialize::deserialize")]
    group_ids: Option<Vec<String>>,
    version: String,
}

pub(crate) struct Policy {
    pub mode: String,
    groups: Option<Vec<String>>,
    version: String,
    pub prefix: String,
}

impl Policy {
    pub fn load(conn: &Connection) -> Result<Self, String> {
        let (mode, ids, version, epoch): (String, Option<String>, String, String) = conn
            .query_row(
                "SELECT mode,group_ids,version,epoch FROM agent_access CROSS JOIN agent_store",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .map_err(|_| DENIED)?;
        let groups: Option<Vec<String>> = ids
            .map(|s| serde_json::from_str(&s))
            .transpose()
            .map_err(|_| DENIED)?;
        if !matches!(mode.as_str(), "direct" | "propose" | "read_only")
            || groups.iter().flatten().any(|g| g.trim().is_empty())
        {
            return Err(DENIED.into());
        }
        Ok(Self {
            mode,
            groups,
            prefix: format!("r_{epoch}_{version}_"),
            version,
        })
    }

    pub fn current(db: &Db) -> Result<Self, String> {
        let conn = db.conn.lock().map_err(|e| e.to_string())?;
        Self::load(&conn)
    }

    pub fn describe(&self, db: &Db, owner: bool) -> Result<Value, String> {
        let mut out = json!({"mode":self.mode,"group_ids":self.groups,"groups":null});
        if self.groups.is_some() || owner {
            out["groups"] = Value::Array(
                db.groups()?
                    .into_iter()
                    .filter(|g| owner || self.allows_group(&g.uid))
                    .map(|g| json!({"uid":g.uid,"name":g.name}))
                    .collect(),
            );
        }
        if owner {
            out["version"] = json!(self.version);
        }
        Ok(out)
    }

    pub fn limited(&self) -> bool {
        self.groups.is_some() || self.mode != "direct"
    }
    pub fn allows_group(&self, id: &str) -> bool {
        self.groups
            .as_ref()
            .is_none_or(|list| list.iter().any(|g| g == id))
    }
    pub fn session(&self, id: &str) -> Result<(), String> {
        if self.limited() && !id.starts_with(&self.prefix) {
            return Err("ACCESS_DENIED 权限已变化，请重新打开小窗".into());
        }
        Ok(())
    }
    pub fn route(
        &self,
        method: &str,
        path: &str,
        query: &HashMap<String, String>,
    ) -> Result<(), String> {
        if !self.limited() {
            return Ok(());
        }
        let ok = match method {
            "GET" if self.groups.is_none() => path != "/v1/update/check",
            "GET" => match path {
                "/v1/health"
                | "/v1/access"
                | "/v1/tasks"
                | "/v1/groups"
                | "/v1/handoff"
                | "/v1/duplicates/titles"
                | "/v1/history/notes"
                | "/v1/popup/state" => true,
                "/v1/context" | "/v1/triage" => reads::wants_brief(query),
                "/v1/changes" => query.get("group_id").is_some_and(|g| self.allows_group(g)),
                _ => {
                    path.starts_with("/v1/popup/session/")
                        || path.strip_prefix("/v1/tasks/").is_some_and(|tail| {
                            let id = tail
                                .strip_suffix("/events")
                                .or_else(|| tail.strip_suffix("/notes"))
                                .unwrap_or(tail);
                            id.parse::<i64>().is_ok_and(|n| n > 0)
                        })
                }
            },
            "POST" => match path {
                "/v1/history/find" | "/v1/history/scope" | "/v1/popup" | "/v1/popup/close" => true,
                "/v1/tasks/preview" | "/v1/popup/preview" => self.mode != "read_only",
                "/v1/tasks/batch" | "/v1/handoff" => self.mode == "direct",
                // Only local popup IPC may submit a limited session.
                _ => false,
            },
            _ => false,
        };
        if ok {
            Ok(())
        } else if self.groups.is_some() {
            Err("ACCESS_DENIED 请用 view=brief、组内批量操作或提案，并核对授权模式和任务组".into())
        } else {
            Err(DENIED.into())
        }
    }

    pub fn ops(&self, conn: &Connection, ops: &[AgentBatchOp], review: bool) -> Result<(), String> {
        if self.mode == "read_only" || (!review && self.mode != "direct") {
            return Err(DENIED.into());
        }
        if self.groups.is_none() {
            return Ok(());
        }
        let mut canonical = json!(ops);
        for op in canonical.as_array_mut().ok_or(DENIED)? {
            op["action"] = json!(op["action"]
                .as_str()
                .ok_or(DENIED)?
                .trim()
                .to_ascii_lowercase());
        }
        let ok: bool = conn
            .query_row(
                include_str!("../../../agent/access-ops.sql"),
                [canonical.to_string()],
                |r| r.get(0),
            )
            .map_err(|e| e.to_string())?;
        if !ok {
            return Err("ACCESS_DENIED 操作或关联超出授权组，请在主看板核对".into());
        }
        Ok(())
    }

    pub fn ids(&self, conn: &Connection, ids: &[i64]) -> Result<(), String> {
        if self.groups.is_none() || ids.is_empty() {
            return Ok(());
        }
        let outside: bool = conn.query_row("SELECT EXISTS(SELECT 1 FROM json_each(?) j WHERE NOT EXISTS(
            SELECT 1 FROM tasks t WHERE t.id=j.value AND t.group_uid IN (SELECT value FROM json_each(?))))",
            params![json!(ids).to_string(),json!(self.groups).to_string()], |r| r.get(0)).map_err(|e|e.to_string())?;
        if outside {
            return Err(DENIED.into());
        }
        Ok(())
    }

    pub fn result(&self, conn: &Connection, result: &AgentBatchResult) -> Result<(), String> {
        if self.groups.is_none() {
            return Ok(());
        }
        if !result.created_group_ids.is_empty() {
            return Err(DENIED.into());
        }
        if !result.spawned_tasks.is_empty() {
            return Err("ACCESS_DENIED 周期任务会产生未分组的下一项，请在主看板完成".into());
        }
        let ids: Vec<_> = result
            .created_ids
            .iter()
            .chain(&result.updated_ids)
            .chain(&result.deleted_ids)
            .chain(&result.restored_ids)
            .copied()
            .collect();
        self.ids(conn, &ids)
    }

    pub fn scope(&self, conn: &Connection) -> Result<(), String> {
        if self.groups.is_some() {
            conn.execute_batch(include_str!("../../../agent/access-scope.sql"))
                .map_err(|e| e.to_string())?;
        }
        Ok(())
    }

    // The caller owns a scoped read snapshot. Do not replay cached task text
    // from an earlier version of the board after tasks move between groups.
    pub fn filter_reply(
        &self,
        conn: &Connection,
        mut s: AgentPopupSubmission,
    ) -> Result<AgentPopupSubmission, String> {
        if self.groups.is_some() {
            s.selected_tasks = Db::tasks_by_ids_in(conn, &s.selected_task_ids)?;
            s.applied_tasks = Db::tasks_by_ids_in(conn, &s.applied_task_ids)?;
            s.selected_task_ids = s.selected_tasks.iter().map(|t| t.id).collect();
            s.applied_task_ids = s.applied_tasks.iter().map(|t| t.id).collect();
            let mut stmt = conn
                .prepare_cached("SELECT EXISTS(SELECT 1 FROM tasks WHERE id=?)")
                .map_err(|e| e.to_string())?;
            s.deleted_ids.retain(|id| {
                stmt.query_row([*id], |r| r.get::<_, bool>(0))
                    .unwrap_or(false)
            });
        }
        Ok(s)
    }
}

pub(crate) fn read<T>(
    db: &Db,
    f: impl FnOnce(&Connection) -> Result<T, String>,
) -> Result<T, String> {
    reads::snapshot(db, |conn| {
        Policy::load(conn)?.scope(conn)?;
        f(conn)
    })
}

pub(crate) fn save(db: &Db, settings: Settings) -> Result<Value, String> {
    let mut conn = db.conn.lock().map_err(|e| e.to_string())?;
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|e| e.to_string())?;
    if !matches!(settings.mode.as_str(), "direct" | "read_only" | "propose") {
        return Err("未知接入模式".into());
    }
    if let Some(ids) = &settings.group_ids {
        let mut seen = HashSet::new();
        for group in ids {
            let exists: bool = tx
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM task_groups WHERE uid=?)",
                    [group],
                    |r| r.get(0),
                )
                .map_err(|e| e.to_string())?;
            if !exists || !seen.insert(group) {
                return Err("请重新核对任务组".into());
            }
        }
    }
    let count = tx
        .execute(
            "UPDATE agent_access SET mode=?,group_ids=?,version=lower(hex(randomblob(16)))
        WHERE singleton=1 AND version=?",
            params![
                settings.mode,
                settings.group_ids.map(|ids| json!(ids).to_string()),
                settings.version
            ],
        )
        .map_err(|e| e.to_string())?;
    if count != 1 {
        return Err("接入权限已变化，请重新读取".into());
    }
    tx.commit().map_err(|e| e.to_string())?;
    drop(conn);
    Policy::current(db)?.describe(db, true)
}

pub(super) fn commit(db: &Db, body: &super::BatchOpsApiInput) -> Result<AgentBatchResult, String> {
    let mut conn = db.conn.lock().map_err(|e| e.to_string())?;
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|e| e.to_string())?;
    let access = Policy::load(&tx)?;
    access.ops(&tx, &body.ops, false)?;
    let result = db.commit_in(
        &tx,
        &body.ops,
        body.preconditions.as_ref(),
        body.idempotency_key.as_deref(),
    )?;
    access.result(&tx, &result)?;
    tx.commit().map_err(|e| e.to_string())?;
    Ok(result)
}

pub(crate) fn popup_tasks(
    db: &Db,
    ids: Option<Vec<i64>>,
) -> Result<Vec<crate::models::Task>, String> {
    read(db, |conn| {
        let wanted = if let Some(ids) = ids {
            ids
        } else {
            let mut stmt = conn
                .prepare(
                    "SELECT id FROM tasks WHERE deleted_at IS NULL ORDER BY done,priority DESC,id",
                )
                .map_err(|e| e.to_string())?;
            let rows = stmt
                .query_map([], |r| r.get(0))
                .map_err(|e| e.to_string())?;
            rows.collect::<Result<Vec<i64>, _>>()
                .map_err(|e| e.to_string())?
        };
        Db::tasks_by_ids_in(conn, &wanted)
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent::{dispatch_bridge, parse_target, AgentControl, BridgeRequest};
    use std::{path::PathBuf, sync::Arc};

    fn set(db: &Db, mode: &str, groups: Value) {
        let version = Policy::current(db).unwrap().version;
        save(
            db,
            serde_json::from_value(json!({"mode":mode,"group_ids":groups,"version":version}))
                .unwrap(),
        )
        .unwrap();
    }

    #[test]
    fn deleting_or_restoring_a_source_requires_access_to_affected_copies() {
        let db = Db::open_in_memory().unwrap();
        let fixture: Value =
            serde_json::from_str(include_str!("../../../agent/fixtures/access.json")).unwrap();
        let apply = |ops: Value| {
            db.execute_batch_ops(&serde_json::from_value::<Vec<_>>(ops).unwrap())
                .unwrap()
        };
        let source_group = apply(fixture["setup"].clone()).created_group_ids[0].clone();
        let copy_group = apply(fixture["outside"].clone()).created_group_ids[0].clone();
        let source = db.get_task(3).unwrap().unwrap();
        let copy = apply(json!([{
            "action":"create","title":"新一轮资料","group_id":copy_group,
            "origin_id":source.id,"origin_updated_at":source.updated_at
        }]))
        .created_ids[0];
        let groups = json!([source_group, copy_group]);
        for (action, before, after) in [
            ("delete", Some(source.id), None),
            ("restore", None, Some(source.id)),
        ] {
            let body: crate::agent::BatchOpsApiInput =
                serde_json::from_value(json!({"ops":[{"action":action,"id":source.id}]})).unwrap();
            set(&db, "direct", json!([source_group]));
            assert!(db
                .preview_agent_page(&body.ops, None)
                .is_err_and(|e| e.contains("ACCESS_DENIED")));
            assert!(commit(&db, &body).is_err_and(|e| e.contains("ACCESS_DENIED")));
            assert_eq!(db.get_task(copy).unwrap().unwrap().origin_id, before);

            set(&db, "direct", groups.clone());
            let page = json!(db.preview_agent_page(&body.ops, None).unwrap());
            assert_eq!(page["affected_count"], 2);
            let change = &page["changes"][1];
            assert_eq!(change["id"], copy);
            assert_eq!(change["before"]["origin_id"], json!(before));
            assert_eq!(change["after"]["origin_id"], json!(after));
            commit(&db, &body).unwrap();
            assert_eq!(db.get_task(copy).unwrap().unwrap().origin_id, after);
        }
    }

    #[tokio::test]
    async fn limited_access_filters_evidence_and_rejects_cross_group_writes() {
        let db = Arc::new(Db::open_in_memory().unwrap());
        let agent = Arc::new(AgentControl::new(PathBuf::new()));
        let fixture: Value =
            serde_json::from_str(include_str!("../../../agent/fixtures/access.json")).unwrap();
        let apply = |key: &str| {
            db.execute_batch_ops(&serde_json::from_value::<Vec<_>>(fixture[key].clone()).unwrap())
                .unwrap()
        };
        let group = apply("setup").created_group_ids[0].clone();
        apply("outside");
        let call = |method: &str, target: &str, body: Value| {
            let (path, query) = parse_target(target);
            let req = BridgeRequest {
                method: method.into(),
                path,
                query,
                authorization: String::new(),
                origin: String::new(),
                body: serde_json::to_vec(&body).unwrap(),
            };
            let (db, agent) = (db.clone(), agent.clone());
            async move { dispatch_bridge(&db, &agent, &req).await }
        };
        let get = |path: &str| call("GET", path, Value::Null);
        assert_eq!(get("/v1/access").await.unwrap()["mode"], "direct");
        let groups = json!([group]);
        set(&db, "read_only", groups.clone());
        let tasks = get("/v1/tasks?include_done=true").await.unwrap();
        assert_eq!(tasks["count"], 5);
        assert!(!tasks.to_string().contains("外部"));
        assert_eq!(get("/v1/groups").await.unwrap()["count"], 1);
        assert_eq!(get("/v1/tasks?blocked=true").await.unwrap()["count"], 2);
        assert_eq!(get("/v1/tasks?actionable=true").await.unwrap()["count"], 2);
        assert_eq!(
            get("/v1/tasks/2").await.unwrap()["task"]["plan"]["blocked_outside_scope"],
            true
        );
        assert!(get("/v1/tasks/7").await.is_err());
        assert_eq!(get("/v1/tasks/8/notes").await.unwrap()["count"], 0);
        assert_eq!(get("/v1/history/notes").await.unwrap()["count"], 1);
        let context = get("/v1/context?view=brief").await.unwrap();
        assert_eq!(context["pending_count"], 4);
        assert_eq!(context["ready_count"], 2);
        assert!(!context.to_string().contains("外部"));
        for path in ["/v1/context?group_id=empty", "/v1/triage?group_id=empty"] {
            let empty = get(path).await.unwrap();
            assert_eq!(empty["view"], "brief");
            assert_eq!(empty["pending_count"], 0);
        }
        assert!(get("/v1/context?group_id=%20").await.is_err());
        let history = call("POST", "/v1/history/find", json!({"q":"资料"}))
            .await
            .unwrap();
        assert_eq!(history["count"], 1);
        assert_eq!(history["matches"][0]["id"], 3);
        assert_eq!(popup_tasks(&db, None).unwrap().len(), 5);
        for path in [
            "/v1/events",
            "/v1/stats",
            "/v1/digest",
            "/v1/changes?since=x",
            "/v1/context",
        ] {
            assert!(get(path).await.unwrap_err().1.contains("ACCESS_DENIED"));
        }
        let ops = json!({"ops":[{"action":"update","id":1,"title":"组内核对"}]});
        for (method, path) in [
            ("PATCH", "/v1/tasks/1"),
            ("DELETE", "/v1/tasks/1"),
            ("POST", "/v1/tasks/batch"),
            ("POST", "/v1/popup/submit"),
            ("POST", "/v1/handoff"),
            ("POST", "/v1/tasks/preview"),
            ("PUT", "/v1/ai/config"),
        ] {
            assert_eq!(
                call(method, path, ops.clone()).await.unwrap_err().0,
                "403 Forbidden"
            );
        }
        set(&db, "propose", groups.clone());
        let preview = call("POST", "/v1/tasks/preview", ops.clone())
            .await
            .unwrap();
        assert_eq!(preview["affected_count"], 1);
        assert!(call("POST", "/v1/tasks/batch", ops.clone()).await.is_err());
        assert!(call("POST", "/v1/popup/submit", ops.clone()).await.is_err());
        let proposal = json!({"action":"update","task_id":1,"title":"组内核对"});
        let session_id = format!(
            "{}{}",
            Policy::current(&db).unwrap().prefix,
            uuid::Uuid::new_v4()
        );
        agent.set_popup_payload(
            serde_json::from_value(json!({"session_id":session_id,"mode":"review",
            "proposals":[proposal]}))
            .unwrap(),
        );
        let page = call(
            "POST",
            "/v1/popup/preview",
            json!({"accepted_proposals":[proposal]}),
        )
        .await
        .unwrap();
        let input: crate::models::AgentPopupSubmitInput = serde_json::from_value(json!({"action":"submitted","session_id":session_id,
            "selected_task_ids":[2],"accepted_proposals":[proposal],"preconditions":page["preconditions"]})).unwrap();
        let approved = agent.submit_popup(&db, input.clone()).unwrap();
        assert_eq!(approved.applied_count, 1);
        assert!(
            approved.selected_tasks[0]
                .plan
                .as_ref()
                .unwrap()
                .blocked_outside_scope
        );
        assert_eq!(
            agent.submit_popup(&db, input).unwrap().submitted_at,
            approved.submitted_at
        );
        let session_path = format!("/v1/popup/session/{session_id}");
        assert_eq!(
            get(&session_path).await.unwrap()["result"]["selected_tasks"][0]["plan"]
                ["blocked_outside_scope"],
            true
        );
        set(&db, "direct", groups);
        assert!(get(&session_path).await.is_err());
        for op in fixture["denied"].as_array().unwrap() {
            let body = json!({"ops":[{"action":"update","id":1,"title":"禁止写入"},op]});
            for path in ["/v1/tasks/batch", "/v1/tasks/preview"] {
                let err = call("POST", path, body.clone()).await.unwrap_err();
                assert!(err.1.contains("ACCESS_DENIED"), "{op}: {err:?}");
            }
        }
        assert_eq!(db.get_task(1).unwrap().unwrap().title, "组内核对");
        assert_eq!(db.get_tasks().unwrap().len(), 8);
        let create = json!({"ops":[{"action":"create","title":"组内新增","group_id":group}]});
        assert_eq!(
            call("POST", "/v1/tasks/batch", create).await.unwrap()["applied"],
            1
        );
        set(&db, "read_only", json!([]));
        assert_eq!(get("/v1/tasks").await.unwrap()["count"], 0);
        set(&db, "direct", Value::Null);
        assert_eq!(
            get("/v1/tasks?include_done=true").await.unwrap()["count"],
            9
        );
    }
}
