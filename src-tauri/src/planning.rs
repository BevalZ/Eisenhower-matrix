//! Task relationships and transactional validation, mirrored in agent/planning.mjs.
use crate::models::{StoredLinks, Task, TaskLinkPatch, TaskPlan, TaskRef};
use rusqlite::{params, Connection, OptionalExtension, Row};
use std::collections::{BTreeSet, HashMap, HashSet};

const EDGES: &str = include_str!("../../agent/task-edges.sql");

pub fn read_links(row: &Row<'_>, index: usize) -> rusqlite::Result<Option<StoredLinks>> {
    let Some(json) = row.get::<_, Option<String>>(index)? else {
        return Ok(None);
    };
    serde_json::from_str(&json).map(Some).map_err(|e| {
        rusqlite::Error::FromSqlConversionFailure(index, rusqlite::types::Type::Text, Box::new(e))
    })
}

pub fn encode(links: Option<&StoredLinks>) -> Result<Option<String>, String> {
    links
        .filter(|v| {
            v.parent_uid.is_some() || !v.depends_on_uids.is_empty() || !v.related_uids.is_empty()
        })
        .map(serde_json::to_string)
        .transpose()
        .map_err(|e| e.to_string())
}

fn save(
    conn: &Connection,
    id: i64,
    links: &StoredLinks,
    stamp: i64,
    device: &str,
) -> Result<(), String> {
    conn.prepare_cached(
        "UPDATE tasks SET links = ?1, updated_at = ?2, updated_by = ?3 WHERE id = ?4",
    )
    .map_err(|e| e.to_string())?
    .execute(params![encode(Some(links))?, stamp, device, id])
    .map_err(|e| e.to_string())?;
    Ok(())
}

impl TaskLinkPatch {
    pub fn changed(&self) -> bool {
        self.parent_id.is_some() || self.depends_on_ids.is_some() || self.related_ids.is_some()
    }

    pub fn register(&self, refs: &mut HashMap<String, i64>, id: i64) -> Result<(), String> {
        if let Some(key) = &self.alias {
            if !(1..=64).contains(&key.len())
                || !key
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
                || refs.insert(key.clone(), id).is_some()
            {
                return Err("ref 必须是本批唯一的 1–64 位字母、数字、下划线或短横线".into());
            }
        }
        Ok(())
    }

    /// Called inside the task transaction. The target must already exist (or have
    /// been created earlier in this batch). Validate the final graph before commit.
    pub fn write(
        &self,
        conn: &Connection,
        id: i64,
        refs: &HashMap<String, i64>,
        stamp: i64,
        device: &str,
    ) -> Result<(), String> {
        if !self.changed() {
            return Ok(());
        }
        let (uid, old) = conn
            .query_row(
                "SELECT uid, links FROM tasks WHERE id = ?1 AND deleted_at IS NULL",
                [id],
                |row| Ok((row.get::<_, String>(0)?, read_links(row, 1)?)),
            )
            .map_err(|e| e.to_string())?;
        let mut links = old.unwrap_or_default();
        let mut lookup = conn
            .prepare_cached("SELECT uid FROM tasks WHERE id = ?1 AND deleted_at IS NULL")
            .map_err(|e| e.to_string())?;
        let mut resolve = |value: &TaskRef| -> Result<String, String> {
            let other = match value {
                TaskRef::Id(id) => Some(*id),
                TaskRef::Alias(key) => key.strip_prefix('@').and_then(|k| refs.get(k)).copied(),
            }
            .filter(|id| (1..=9_007_199_254_740_991).contains(id))
            .ok_or("关联任务必须是有效 ID 或本批前面已创建的 @ref")?;
            if other == id {
                return Err("任务不能关联自己".into());
            }
            lookup
                .query_row([other], |row| row.get(0))
                .optional()
                .map_err(|e| e.to_string())?
                .ok_or_else(|| format!("关联任务 #{other} 不存在或已被删除"))
        };
        if let Some(parent) = &self.parent_id {
            links.parent_uid = parent.as_ref().map(&mut resolve).transpose()?;
        }
        if let Some(deps) = &self.depends_on_ids {
            let values = deps
                .iter()
                .map(&mut resolve)
                .collect::<Result<BTreeSet<_>, _>>()?;
            links.depends_on_uids = values.into_iter().collect();
        }
        if let Some(related) = &self.related_ids {
            let mut wanted = related
                .iter()
                .map(&mut resolve)
                .collect::<Result<BTreeSet<_>, _>>()?;
            // Related links are symmetric. Keep an existing incoming edge if
            // selected, otherwise remove it using the same write stamp.
            let mut stmt = conn
                .prepare_cached(
                    "SELECT id, uid, links FROM tasks WHERE links IS NOT NULL
                 AND EXISTS (SELECT 1 FROM json_each(links, '$.related_uids') WHERE value = ?1)",
                )
                .map_err(|e| e.to_string())?;
            let incoming = stmt
                .query_map([&uid], |row| {
                    Ok((
                        row.get::<_, i64>(0)?,
                        row.get::<_, String>(1)?,
                        read_links(row, 2)?.unwrap_or_default(),
                    ))
                })
                .map_err(|e| e.to_string())?
                .collect::<Result<Vec<_>, _>>()
                .map_err(|e| e.to_string())?;
            for (other, key, mut prev) in incoming {
                if wanted.remove(&key) {
                    continue;
                }
                prev.related_uids.retain(|other_uid| other_uid != &uid);
                save(conn, other, &prev, stamp, device)?;
            }
            links.related_uids = wanted.into_iter().collect();
        }
        save(conn, id, &links, stamp, device)?;
        conn.execute(
            "INSERT OR REPLACE INTO settings (key, value) VALUES ('links_changed_at', ?1)",
            [stamp.to_string()],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }
}

#[derive(Default)]
struct Node {
    plan: TaskPlan,
    successors: Vec<i64>,
    remaining: usize,
}

#[derive(Default)]
struct Graph {
    nodes: HashMap<i64, Node>,
    // Include hidden edges for numbering, but keep them out of visible plans.
    parents: HashMap<i64, (i64, i64)>,
}

impl Graph {
    fn display_id(&self, mut id: i64) -> Result<String, String> {
        let mut slots = Vec::new();
        while let Some(&(parent, slot)) = self.parents.get(&id) {
            if slots.len() >= self.parents.len() {
                return Err("父子层级不能形成循环".into());
            }
            slots.push(slot.to_string());
            id = parent;
        }
        slots.push(id.to_string());
        slots.reverse();
        Ok(slots.join("."))
    }
}

fn unique(ids: &mut Vec<i64>) {
    ids.sort_unstable();
    ids.dedup();
}

/// In the residual graph every node has an unresolved prerequisite. Walk until
/// one repeats, dropping the tail so only actual cycle members are reported.
fn cycle_message(nodes: &HashMap<i64, Node>, refs: Option<&HashMap<String, i64>>) -> String {
    let mut id = *nodes
        .iter()
        .filter(|(_, n)| n.remaining > 0)
        .map(|(key, _)| key)
        .min()
        .unwrap();
    let mut seen = HashMap::new();
    let mut path = Vec::new();
    let start = loop {
        if let Some(&start) = seen.get(&id) {
            break start;
        }
        seen.insert(id, path.len());
        path.push(id);
        id = *nodes[&id]
            .plan
            .blocked_by_ids
            .iter()
            .find(|other| nodes[other].remaining > 0)
            .unwrap();
    };
    let aliases: HashMap<_, _> = refs
        .into_iter()
        .flatten()
        .map(|(name, &key)| (key, name))
        .collect();
    let mut cycle = path[start..]
        .iter()
        .take(12)
        .map(|key| match aliases.get(key) {
            Some(name) => format!("@{name}"),
            None => format!("#{key}"),
        })
        .collect::<Vec<_>>();
    if path.len() - start > 12 {
        cycle.push("…".into());
    }
    cycle.push(cycle[0].clone());
    format!(
        "前置任务与父子层级不能形成循环，等待顺序为 {}",
        cycle.join(" → ")
    )
}

// Resolve direct links only. Validation includes tombstones so restoring a
// deleted task or reopening a completed one cannot introduce a cycle.
fn graph(
    conn: &Connection,
    validate: bool,
    refs: Option<&HashMap<String, i64>>,
    ids: Option<&[i64]>,
) -> Result<Graph, String> {
    let mut nodes = HashMap::<i64, Node>::new();
    let mut parents = HashMap::new();
    let sql = if ids.is_some() { include_str!("../../agent/scoped-edges.sql") } else { EDGES };
    let mut stmt = conn.prepare_cached(sql).map_err(|e| e.to_string())?;
    let params = ids.map(|v| serde_json::json!(v).to_string());
    let mut rows = stmt.query(rusqlite::params_from_iter(params)).map_err(|e| e.to_string())?;
    while let Some(row) = rows.next().map_err(|e| e.to_string())? {
        let from = row.get::<_, i64>(0).map_err(|e| e.to_string())?;
        let to = row.get::<_, i64>(1).map_err(|e| e.to_string())?;
        if !validate {
            if let Some(slot) = row.get::<_, Option<i64>>(6).map_err(|e| e.to_string())? {
                parents.insert(from, (to, slot));
            }
            if row.get::<_, bool>(4).map_err(|e| e.to_string())? {
                continue;
            }
        }
        if from == to {
            return Err("任务不能关联自己".into());
        }
        let waiting = validate || row.get::<_, bool>(2).map_err(|e| e.to_string())?;
        match row.get::<_, String>(3).map_err(|e| e.to_string())?.as_str() {
            "external" => nodes.entry(from).or_default().plan.blocked_outside_scope = true,
            "parent" => {
                nodes.entry(from).or_default().plan.parent_id = Some(to);
                let parent = &mut nodes.entry(to).or_default().plan;
                parent.child_ids.push(from);
                if waiting {
                    parent.blocked_by_ids.push(from);
                }
            }
            "dependency" => {
                let task = &mut nodes.entry(from).or_default().plan;
                task.depends_on_ids.push(to);
                if waiting {
                    task.blocked_by_ids.push(to);
                    if row.get::<_,bool>(5).map_err(|e|e.to_string())? {
                        task.canceled_dependency_ids.push(to);
                    }
                }
                nodes.entry(to).or_default().plan.dependent_ids.push(from);
            }
            _ => {
                nodes.entry(from).or_default().plan.related_ids.push(to);
                nodes.entry(to).or_default().plan.related_ids.push(from);
            }
        }
    }
    for item in nodes.values_mut() {
        let plan = &mut item.plan;
        unique(&mut plan.child_ids);
        unique(&mut plan.depends_on_ids);
        unique(&mut plan.dependent_ids);
        unique(&mut plan.related_ids);
        unique(&mut plan.blocked_by_ids);
        unique(&mut plan.canceled_dependency_ids);
    }
    if !validate {
        return Ok(Graph { nodes, parents });
    }

    let mut order = Vec::new();
    let mut edges = Vec::new();
    for (&id, item) in &mut nodes {
        edges.extend(item.plan.blocked_by_ids.iter().map(|&other| (other, id)));
        item.remaining = item.plan.blocked_by_ids.len();
        if item.remaining == 0 {
            order.push(id);
        }
    }
    for (other, id) in edges {
        nodes.get_mut(&other).unwrap().successors.push(id);
    }
    // Iterative topological traversal avoids recursion limits on long chains.
    let mut cursor = 0;
    while cursor < order.len() {
        let id = order[cursor];
        for next in std::mem::take(&mut nodes.get_mut(&id).unwrap().successors) {
            let item = nodes.get_mut(&next).unwrap();
            item.remaining -= 1;
            if item.remaining == 0 {
                order.push(next);
            }
        }
        cursor += 1;
    }
    if order.len() != nodes.len() {
        return Err(cycle_message(&nodes, refs));
    }
    Ok(Graph { nodes, parents })
}

pub fn validate(conn: &Connection) -> Result<(), String> {
    graph(conn, true, None, None).map(|_| ())
}

pub fn validate_batch(conn: &Connection, refs: &HashMap<String, i64>) -> Result<(), String> {
    graph(conn, true, Some(refs), None).map(|_| ())
}

pub fn attach<'a>(
    conn: &Connection,
    tasks: impl IntoIterator<Item = &'a mut Task>,
) -> Result<(), String> {
    let mut tasks = tasks.into_iter().peekable();
    if tasks.peek().is_none() {
        return Ok(());
    }
    if tasks.size_hint().1.is_some_and(|n| n <= 100) {
        let selected: Vec<_> = tasks.collect();
        let ids: Vec<_> = selected.iter().map(|task| task.id).collect();
        let fill = plan_reader(conn, Some(&ids))?;
        for task in selected { fill(task)?; }
        return Ok(());
    }
    let fill = plan_reader(conn, None)?;
    for task in tasks {
        fill(task)?;
    }
    Ok(())
}

/// Resolve one graph per read snapshot, even when filters need several batches.
pub(crate) fn plan_reader(conn: &Connection, ids: Option<&[i64]>) -> Result<impl Fn(&mut Task) -> Result<(), String>, String> {
    let plans = graph(conn, false, None, ids)?;
    Ok(move |task: &mut Task| {
        task.plan = plans.nodes.get(&task.id).map(|node| node.plan.clone());
        if plans.parents.contains_key(&task.id) {
            task.display_id = plans.display_id(task.id)?;
        }
        Ok(())
    })
}

/// Only incoming UIDs need an index: an outgoing link is visible on the
/// changed row itself. Keep tombstones and unresolved UIDs for later restores.
/// Never cache plans, priorities or completion state.
#[derive(Default)]
pub struct LinkTargets {
    generation: u64,
    links_changed_at: i64,
    data_version: i64,
    uids: HashSet<String>,
}

impl LinkTargets {
    /// Called inside the board's read transaction. Local link writes update
    /// links_changed_at, bulk replacements advance generation, and SQLite's
    /// data_version catches commits from other connections, including old clients.
    pub fn changed_since(
        &mut self,
        conn: &Connection,
        generation: u64,
        since: i64,
    ) -> rusqlite::Result<bool> {
        let links_changed_at = conn
            .prepare_cached(
                "SELECT CAST(value AS INTEGER) FROM settings WHERE key = 'links_changed_at'",
            )?
            .query_row([], |r| r.get::<_, i64>(0))
            .optional()?
            .unwrap_or(0);
        // The last link may have been removed, so checking current edges is insufficient.
        if links_changed_at > since {
            return Ok(true);
        }
        let data_version = conn
            .prepare_cached("PRAGMA data_version")?
            .query_row([], |r| r.get::<_, i64>(0))?;
        if self.generation != generation
            || self.links_changed_at != links_changed_at
            || self.data_version != data_version
        {
            let mut stmt = conn.prepare_cached(
                "SELECT links FROM tasks INDEXED BY idx_tasks_links WHERE links IS NOT NULL",
            )?;
            let mut uids = HashSet::new();
            for row in stmt.query_map([], |row| read_links(row, 0))? {
                if let Some(links) = row? {
                    uids.extend(links.parent_uid);
                    uids.extend(links.depends_on_uids);
                    uids.extend(links.related_uids);
                }
            }
            *self = Self {
                generation,
                links_changed_at,
                data_version,
                uids,
            };
        }
        if self.uids.is_empty() {
            return Ok(false);
        }
        let mut stmt = conn.prepare_cached(
            "SELECT uid, links IS NOT NULL FROM tasks INDEXED BY idx_tasks_updated_at
             WHERE updated_at > ?1",
        )?;
        let mut rows = stmt.query([since])?;
        while let Some(row) = rows.next()? {
            if row.get::<_, bool>(1)? || self.uids.contains(&row.get::<_, String>(0)?) {
                return Ok(true);
            }
        }
        Ok(false)
    }
}

pub fn blocked(task: &Task) -> bool {
    task.plan
        .as_ref()
        .is_some_and(|p| p.blocked_outside_scope || !p.blocked_by_ids.is_empty())
}

#[derive(serde::Serialize)]
pub struct Preview {
    pub preconditions: crate::batch_guard::Preconditions,
    preview: bool,
    provisional_ids: Vec<i64>,
    affected_count: usize,
    direct_count: usize,
    unlocked_count: usize,
    offset: usize,
    next_cursor: Option<String>,
    changes: Vec<Change>,
}

#[derive(serde::Serialize)]
struct Change {
    id: i64,
    title: String,
    before: Option<PreviewState>,
    after: Option<PreviewState>,
}

#[derive(serde::Serialize)]
struct PreviewState {
    display_id: String,
    status: String,
    actionable: bool,
    note_count: i64,
    group_id: Option<String>,
    archived: bool,
    origin_id: Option<i64>,
    state: &'static str,
    quadrant: i64,
    priority: f64,
    due_at: Option<i64>,
    plan: Option<TaskPlan>,
}

impl From<&Task> for PreviewState {
    fn from(t: &Task) -> Self {
        Self {
            display_id: t.display_id.clone(),
            status: t.status.clone(),
            actionable: t.actionable(),
            note_count: t.note_count,
            group_id: t.group_id.clone(),
            archived: t.archived_at.is_some() || t.group_archived_at.is_some(),
            origin_id:t.origin_id,
            state: if t.status=="canceled" { "canceled" } else if t.done {
                "done"
            } else if blocked(t) {
                "blocked"
            } else {
                "ready"
            },
            quadrant: t.quadrant,
            priority: t.priority,
            due_at: t.due_at,
            plan: t.plan.clone(),
        }
    }
}

pub fn preview_changes(
    before: Vec<Task>,
    after: Vec<Task>,
    result: crate::models::AgentBatchResult,
    mut preconditions: crate::batch_guard::Preconditions,
    page: crate::batch_guard::PreviewPage,
) -> Result<Preview, String> {
    let previous: HashMap<_, _> = before.into_iter().map(|t| (t.id, t)).collect();
    let projected: HashMap<_, _> = after.into_iter().map(|t| (t.id, t)).collect();
    let touched: std::collections::HashSet<_> = result
        .created_ids
        .iter()
        .chain(&result.updated_ids)
        .chain(&result.deleted_ids)
        .chain(&result.restored_ids)
        .copied()
        .collect();
    let mut ids = previous
        .keys()
        .chain(projected.keys())
        .copied()
        .collect::<BTreeSet<_>>()
        .into_iter()
        .filter(|id| {
            touched.contains(id)
                || match (previous.get(id), projected.get(id)) {
                    (Some(a), Some(b)) => {
                        a.display_id != b.display_id
                            || a.origin_id != b.origin_id
                            || a.plan != b.plan
                            || a.group_archived_at != b.group_archived_at
                    }
                    _ => true,
                }
        })
        .collect::<Vec<_>>();
    ids.sort_by_key(|id| !touched.contains(id));
    let affected_count = ids.len();
    let next_cursor = page.finish(&mut preconditions, affected_count)?;
    let direct_count = ids.iter().filter(|id| touched.contains(*id)).count();
    let unlocked_count = ids.iter().filter(|id| {
        previous.get(*id).is_some_and(|t| blocked(t) && !t.done && t.status != "canceled")
            && projected.get(*id).is_some_and(Task::actionable)
    }).count();
    let changes = ids
        .into_iter()
        .skip(page.offset)
        .take(40)
        .map(|id| {
            let old = previous.get(&id);
            let next = projected.get(&id);
            Change {
                id,
                title: next.or(old).unwrap().title.clone(),
                before: old.map(PreviewState::from),
                after: next.map(|task| {
                    let mut state = PreviewState::from(task);
                    if state.group_id.is_some() && state.group_id.as_ref() == result.created_group_ids.first() {
                        state.group_id = Some("@new".into());
                    }
                    state
                }),
            }
        })
        .collect();
    Ok(Preview {
        preconditions,
        preview: true,
        provisional_ids: result
            .created_ids
            .into_iter()
            .chain(result.spawned_tasks.iter().map(|t| t.id))
            .collect(),
        affected_count,
        direct_count,
        unlocked_count,
        offset: page.offset,
        next_cursor,
        changes,
    })
}
