//! Shared task stages, group membership and independent, mergeable comments.
//! Only explicit note reads and sync/backup carry comment bodies.
use crate::models::*;
use rusqlite::{params, Connection, OptionalExtension, Row};
use uuid::Uuid;

pub const STATUSES: [&str; 6] = [
    "pending",
    "in_progress",
    "waiting",
    "in_review",
    "done",
    "canceled",
];

pub fn status<'a>(
    current: &'a str,
    next: Option<&'a str>,
    done: Option<bool>,
) -> Result<&'a str, String> {
    match next {
        Some(s) if !STATUSES.contains(&s) => Err("无效的任务状态".into()),
        Some(s) if done.is_some_and(|d| d != (s == "done")) => Err("status 与 done 冲突".into()),
        Some(s) => Ok(s),
        None if done == Some(true) => Ok("done"),
        None if done == Some(false) && current == "done" => Ok("pending"),
        None => Ok(current),
    }
}

pub fn validate_note(body: &str, kind: &str) -> Result<(), String> {
    if body.trim().is_empty() || body.chars().count() > 10000 {
        return Err("备注长度应为 1–10000 字".into());
    }
    if !matches!(kind, "progress" | "decision" | "retrospective") {
        return Err("无效的备注类型".into());
    }
    Ok(())
}

fn validate_group(name: &str, goal: &str) -> Result<(), String> {
    if name.trim().is_empty() || name.chars().count() > 100 || goal.chars().count() > 2000 {
        return Err("组名应为 1–100 字，目标最多 2000 字".into());
    }
    Ok(())
}

pub fn create_group(
    conn: &Connection,
    name: &str,
    goal: &str,
    stamp: i64,
    device: &str,
) -> Result<String, String> {
    let name = name.trim();
    validate_group(name, goal)?;
    let uid = Uuid::new_v4().to_string();
    conn.execute(
        "INSERT INTO task_groups(uid,name,goal,updated_at,updated_by) VALUES(?,?,?,?,?)",
        params![uid, name, goal, stamp, device],
    )
    .map_err(|e| e.to_string())?;
    Ok(uid)
}

pub fn archive_group(
    conn: &Connection,
    uid: &str,
    archive: bool,
    stamp: i64,
    device: &str,
) -> Result<(), String> {
    if archive && conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM tasks WHERE group_uid=? AND deleted_at IS NULL AND status NOT IN ('done','canceled'))",
        [uid], |r| r.get::<_,bool>(0)).map_err(|e| e.to_string())? {
        return Err("组内还有未完成任务，无法归档".into());
    }
    let n = conn
        .execute(
            "UPDATE task_groups SET archived_at=?, updated_at=?, updated_by=? WHERE uid=?",
            params![archive.then_some(stamp), stamp, device, uid],
        )
        .map_err(|e| e.to_string())?;
    if n == 0 {
        return Err("任务组不存在".into());
    }
    Ok(())
}

pub fn add_note(
    conn: &Connection,
    id: i64,
    note: &NoteInput,
    author: &str,
    stamp: i64,
    device: &str,
) -> Result<(), String> {
    let body = note.body.trim();
    let kind = note.kind.as_deref().unwrap_or("progress");
    validate_note(body, kind)?;
    let n = conn.execute(
        "INSERT INTO task_comments(uid,task_uid,body,kind,author,reusable,created_at,updated_at,updated_by)
         SELECT ?1,uid,?2,?3,?4,?5,?6,?6,?7 FROM tasks WHERE id=?8 AND deleted_at IS NULL",
        params![Uuid::new_v4().to_string(),body,kind,author,note.reusable,stamp,device,id]
    ).map_err(|e| e.to_string())?;
    if n == 0 {
        return Err("任务不存在或已被删除".into());
    }
    Ok(())
}

pub fn edit_note(
    conn: &Connection,
    id: i64,
    uid: &str,
    version: i64,
    by: &str,
    note: Option<&NoteInput>,
    stamp: i64,
    device: &str,
) -> Result<(), String> {
    let (body, kind, reusable) = if let Some(input) = note {
        let kind = input.kind.as_deref().unwrap_or("progress");
        validate_note(input.body.trim(), kind)?;
        (input.body.trim(), kind, input.reusable)
    } else {
        ("", "progress", false)
    };
    let n = conn.execute(
        "UPDATE task_comments SET body=?,kind=?,reusable=?,updated_at=?,updated_by=?,deleted_at=?
         WHERE uid=? AND task_uid=(SELECT uid FROM tasks WHERE id=? AND deleted_at IS NULL)
           AND (author='user' OR ?6 IS NOT NULL OR (body=?1 AND kind=?2))
           AND deleted_at IS NULL AND updated_at=? AND updated_by=?",
        params![body,kind,reusable,stamp,device,note.is_none().then_some(stamp),uid,id,version,by]
    ).map_err(|e| e.to_string())?;
    if n == 0 {
        return Err("备注已变化、已删除或不属于你，请刷新后重试".into());
    }
    Ok(())
}

/// Apply metadata inside the same transaction as task fields and links.
pub fn apply_fields(
    conn: &Connection,
    id: i64,
    patch: &WorkspacePatch,
    next: &str,
    new_group: Option<&str>,
    stamp: i64,
    device: &str,
) -> Result<(), String> {
    if let Some(target) = patch.target_id {
        let ok = conn.query_row("SELECT EXISTS(SELECT 1 FROM tasks WHERE id=? AND updated_at=?
            AND deleted_at IS NULL AND status NOT IN ('done','canceled'))",
            params![target,patch.target_updated_at],|r|r.get::<_,bool>(0)).map_err(|e|e.to_string())?;
        if !ok { return Err("拆分目标已变化，请重新预演".into()); }
    }
    if patch.group_id.is_none()
        && patch.archived.is_none()
        && patch.status.is_none()
        && patch.origin_id.is_none()
        && patch.target_id.is_none()
    {
        return Ok(());
    }
    let (old_group, old_archive): (Option<String>, Option<i64>) = conn
        .query_row(
            "SELECT group_uid, archived_at FROM tasks WHERE id=?",
            [id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .map_err(|e| e.to_string())?;
    let group = match &patch.group_id {
        Some(Some(key)) if key == "@new" => Some(new_group.ok_or("请先创建任务组")?),
        Some(key) => key.as_deref(),
        None => old_group.as_deref(),
    };
    let closed = matches!(next, "done" | "canceled");
    if let Some(uid) = group {
        let archived: bool = conn
            .query_row(
                "SELECT archived_at IS NOT NULL FROM task_groups WHERE uid=?",
                [uid],
                |r| r.get(0),
            )
            .optional()
            .map_err(|e| e.to_string())?
            .ok_or("任务组不存在")?;
        if archived && (!closed || group != old_group.as_deref()) {
            return Err("请先恢复已归档的任务组或移出该组".into());
        }
    }
    if patch.archived == Some(true) && !closed {
        return Err("仅可归档已完成或已取消的任务".into());
    }
    let archived_at = if !closed || patch.archived == Some(false) {
        None
    } else {
        old_archive.or_else(|| patch.archived.filter(|&v| v).map(|_| stamp))
    };
    let origin: Option<String> = match patch.origin_id {
        Some(source) => Some(conn.query_row(
            "SELECT uid FROM tasks WHERE id=? AND status='done' AND deleted_at IS NULL AND updated_at=?",
            params![source,patch.origin_updated_at.ok_or("缺少来源版本")?], |r| r.get(0))
            .optional().map_err(|e| e.to_string())?.ok_or("来源任务已变化，请重新预演")?),
        None => None,
    };
    if origin.is_some() || patch.target_id.is_some() {
        let duplicate = conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM tasks t JOIN tasks other ON t.id=?1
             WHERE other.id<>t.id AND other.deleted_at IS NULL AND other.status<>'canceled'
             AND lower(trim(other.title))=lower(trim(t.title))
             AND ((?2 IS NOT NULL AND json_extract(other.links,'$.parent_uid')=(SELECT uid FROM tasks WHERE id=?2))
               OR (?2 IS NULL AND ?3 IS NOT NULL AND other.group_uid=?3)))",
            params![id,patch.target_id,group],|r|r.get::<_,bool>(0)).map_err(|e|e.to_string())?;
        if duplicate { return Err("目标中已有同名步骤，请重新预演".into()); }
    }
    if old_group.as_deref() != group || archived_at != old_archive || origin.is_some() {
        conn.execute("UPDATE tasks SET group_uid=?, archived_at=?, origin_uid=COALESCE(?,origin_uid), updated_at=?,updated_by=? WHERE id=?",
            params![group,archived_at,origin,stamp,device,id]).map_err(|e| e.to_string())?;
    }
    Ok(())
}

fn read_comment(r: &Row<'_>) -> rusqlite::Result<TaskComment> {
    Ok(TaskComment {
        uid: r.get(0)?,
        task_uid: r.get(1)?,
        body: r.get(2)?,
        kind: r.get(3)?,
        author: r.get(4)?,
        reusable: r.get(5)?,
        created_at: r.get(6)?,
        updated_at: r.get(7)?,
        updated_by: r.get(8)?,
        deleted_at: r.get(9)?,
    })
}

const NOTES: &str = "SELECT uid,task_uid,body,kind,author,reusable,created_at,updated_at,updated_by,deleted_at FROM task_comments";

pub fn notes(
    conn: &Connection,
    id: i64,
    reusable: bool,
    limit: i64,
    offset: i64,
) -> Result<Vec<TaskComment>, String> {
    let mut stmt = conn
        .prepare_cached(&format!(
            "{NOTES}
        WHERE task_uid=(SELECT uid FROM tasks WHERE id=? AND deleted_at IS NULL)
        AND deleted_at IS NULL AND (NOT ? OR reusable=1)
        ORDER BY created_at DESC,uid LIMIT ? OFFSET ?"
        ))
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(params![id, reusable, limit, offset], read_comment)
        .map_err(|e| e.to_string())?;
    rows.collect::<Result<_, _>>().map_err(|e| e.to_string())
}

pub fn groups(conn: &Connection, since: i64) -> Result<Vec<TaskGroup>, String> {
    let mut stmt = conn
        .prepare_cached(
            "SELECT uid,name,goal,archived_at,updated_at,updated_by
        FROM task_groups WHERE updated_at>? ORDER BY updated_at DESC,uid",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([since], |r| {
            Ok(TaskGroup {
                uid: r.get(0)?,
                name: r.get(1)?,
                goal: r.get(2)?,
                archived_at: r.get(3)?,
                updated_at: r.get(4)?,
                updated_by: r.get(5)?,
            })
        })
        .map_err(|e| e.to_string())?;
    rows.collect::<Result<_, _>>().map_err(|e| e.to_string())
}

pub fn snapshot(conn: &Connection, since: i64, backup: bool) -> Result<WorkspaceData, String> {
    let mut stmt = conn.prepare_cached(&format!("{NOTES} WHERE updated_at>? AND
        (NOT ? OR (deleted_at IS NULL AND EXISTS(SELECT 1 FROM tasks WHERE uid=task_uid AND deleted_at IS NULL)))"))
        .map_err(|e|e.to_string())?;
    let rows = stmt
        .query_map(params![since, backup], read_comment)
        .map_err(|e| e.to_string())?;
    Ok(WorkspaceData {
        groups: groups(conn, since)?,
        comments: rows.collect::<Result<_, _>>().map_err(|e| e.to_string())?,
    })
}

// Merge each entity independently. Adding a comment must never win a task title edit.
pub fn merge(conn: &Connection, data: &WorkspaceData) -> Result<usize, String> {
    let mut changed = 0;
    for g in &data.groups {
        validate_group(&g.name, &g.goal)?;
        if g.uid.is_empty() || g.updated_at <= 0 {
            return Err("任务组数据无效".into());
        }
        changed += conn.prepare_cached("INSERT INTO task_groups(uid,name,goal,archived_at,updated_at,updated_by)
            VALUES(?,?,?,?,?,?) ON CONFLICT(uid) DO UPDATE SET name=excluded.name,goal=excluded.goal,
            archived_at=excluded.archived_at,updated_at=excluded.updated_at,updated_by=excluded.updated_by
            WHERE (excluded.updated_at,excluded.updated_by) > (task_groups.updated_at,task_groups.updated_by)")
            .map_err(|e|e.to_string())?.execute(params![g.uid,g.name,g.goal,g.archived_at,g.updated_at,g.updated_by]).map_err(|e|e.to_string())?;
    }
    for n in &data.comments {
        if n.deleted_at.is_none() {
            validate_note(&n.body, &n.kind)?;
        }
        if n.uid.is_empty()
            || n.task_uid.is_empty()
            || n.created_at <= 0
            || n.updated_at < n.created_at
        {
            return Err("备注数据无效".into());
        }
        changed += conn.prepare_cached("INSERT INTO task_comments(uid,task_uid,body,kind,author,reusable,created_at,updated_at,updated_by,deleted_at)
            VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(uid) DO UPDATE SET body=excluded.body,kind=excluded.kind,
            reusable=excluded.reusable,updated_at=excluded.updated_at,updated_by=excluded.updated_by,deleted_at=excluded.deleted_at
            WHERE task_comments.task_uid=excluded.task_uid AND task_comments.author=excluded.author
            AND (excluded.updated_at,excluded.updated_by) > (task_comments.updated_at,task_comments.updated_by)")
            .map_err(|e|e.to_string())?.execute(params![n.uid,n.task_uid,n.body,n.kind,n.author,n.reusable,n.created_at,n.updated_at,n.updated_by,n.deleted_at])
            .map_err(|e|e.to_string())?;
    }
    Ok(changed)
}
