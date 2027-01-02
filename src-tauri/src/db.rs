use rusqlite::{params, Connection, OptionalExtension, Row};
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::atomic::{AtomicI64, AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use chrono::{Datelike, Duration, Local, NaiveDate, NaiveTime, TimeZone, Utc};

use crate::models::*;
use crate::planning;
use crate::workspace;
use crate::batch_guard::{self, Preconditions};

/// Board order for every task query: unfinished first, then higher priority, ties by id.
const TASK_ORDER: &str = "ORDER BY done ASC, priority DESC, id ASC";

const TASK_COLUMNS: &str = include_str!("../../agent/task-columns.sql");

// ORDER BY alone can make SQLite walk every active task (or every tombstone)
// to avoid sorting. A delta should visit and sort only the changed rows.
// Notes, group archives and the availability of a historical source can change
// a card without changing that task's own timestamp. Fetch only affected IDs.
const DELTA_ROWS: &str = "FROM tasks WHERE deleted_at IS NULL AND id IN (
    SELECT id FROM tasks INDEXED BY idx_tasks_updated_at WHERE updated_at > ?1 AND deleted_at IS NULL
    UNION SELECT t.id FROM task_comments c INDEXED BY idx_comments_updated
        CROSS JOIN tasks t ON t.uid = c.task_uid WHERE c.updated_at > ?1
    UNION SELECT t.id FROM task_groups g INDEXED BY idx_groups_updated
        CROSS JOIN tasks t ON t.group_uid = g.uid WHERE g.updated_at > ?1
    UNION SELECT t.id FROM tasks s INDEXED BY idx_tasks_updated_at
        CROSS JOIN tasks t ON t.origin_uid = s.uid WHERE s.updated_at > ?1
)";
const DELTA_REMOVED: &str = "SELECT id FROM tasks INDEXED BY idx_tasks_updated_at
                            WHERE updated_at > ?1 AND deleted_at IS NOT NULL ORDER BY id";

pub fn read_task(row: &Row<'_>) -> rusqlite::Result<Task> {
    let id = row.get::<_, i64>(0)?;
    Ok(Task {
        id,
        display_id: id.to_string(),
        title: row.get(1)?,
        description: row.get(2)?,
        quadrant: row.get(3)?,
        priority: row.get(4)?,
        importance_score: row.get(5)?,
        urgency_score: row.get(6)?,
        done: row.get::<_, i64>(7)? != 0,
        created_at: row.get(8)?,
        completed_at: row.get(9)?,
        due_at: row.get(10)?,
        recurrence: row.get(11)?,
        status: row.get(12)?,
        group_id: row.get(13)?,
        note_count: row.get(14)?,
        archived_at: row.get(15)?,
        updated_at: row.get(16)?,
        group_archived_at: row.get(17)?,
        origin_id: row.get(18)?,
        has_origin: row.get(19)?,
        plan: None,
    })
}

pub struct Db {
    pub conn: Mutex<Connection>,
    /// Bumped when the task table is rewritten in bulk (import, WebDAV restore, peer merge).
    /// Incremental readers compare it and fall back to a full snapshot when it moved.
    generation: AtomicU64,
    /// Highest `updated_at` this process has handed out or seen in the table. Local writes take
    /// a value above it, so a row written after a reader's watermark always has a larger stamp
    /// and no incremental read can miss it (the wall clock can lag a burst of writes).
    last_stamp: AtomicI64,
    /// Cached device identifier from `settings` to avoid querying SQLite on every write.
    device_id_cache: OnceLock<String>,
    link_targets: Mutex<planning::LinkTargets>,
}

impl Db {
    /// `path` is resolved by the caller: the desktop keeps its historical `dirs` location so
    /// an existing install still finds its tasks, while mobile uses the app's private data
    /// directory (resolved through Tauri, which knows the Android package).
    pub fn open(path: PathBuf) -> Result<Self, String> {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        let conn = Connection::open(&path).map_err(|e| e.to_string())?;
        let _ = conn.busy_timeout(std::time::Duration::from_secs(5));
        for pragma in [
            "PRAGMA journal_mode = WAL;",
            "PRAGMA synchronous = NORMAL;",
            "PRAGMA temp_store = MEMORY;",
            "PRAGMA cache_size = -16000;",
        ] {
            let _ = conn.execute_batch(pragma);
        }
        let db = Db {
            conn: Mutex::new(conn),
            generation: AtomicU64::new(1),
            last_stamp: AtomicI64::new(0),
            device_id_cache: OnceLock::new(),
            link_targets: Default::default(),
        };
        db.migrate()?;
        Ok(db)
    }

    #[cfg(test)]
    pub fn open_in_memory() -> Result<Self, String> {
        let conn = Connection::open_in_memory().map_err(|e| e.to_string())?;
        let db = Db {
            conn: Mutex::new(conn),
            generation: AtomicU64::new(1),
            last_stamp: AtomicI64::new(0),
            device_id_cache: OnceLock::new(),
            link_targets: Default::default(),
        };
        db.migrate()?;
        Ok(db)
    }

    fn device_id_with_conn(&self, conn: &Connection) -> Result<&str, String> {
        if let Some(id) = self.device_id_cache.get() {
            return Ok(id.as_str());
        }
        let id = device_id_locked(conn)?;
        Ok(self.device_id_cache.get_or_init(|| id).as_str())
    }

    fn generation(&self) -> u64 {
        self.generation.load(Ordering::SeqCst)
    }

    /// A cursor taken before this call must not be trusted afterwards.
    fn bump_generation(&self) {
        self.generation.fetch_add(1, Ordering::SeqCst);
    }

    /// Timestamp for a local write: the wall clock, or one tick past the highest stamp already
    /// used so consecutive writes never share a value with an older row.
    fn next_stamp(&self, now: i64) -> i64 {
        let mut seen = self.last_stamp.load(Ordering::SeqCst);
        loop {
            let next = if now > seen { now } else { seen + 1 };
            match self.last_stamp.compare_exchange_weak(seen, next, Ordering::SeqCst, Ordering::SeqCst)
            {
                Ok(_) => return next,
                Err(actual) => seen = actual,
            }
        }
    }

    /// Fold the table's own maximum back into the counter, after rows arrived with timestamps
    /// from another device (whose clock may be ahead of this one).
    fn reseed_stamp(&self, conn: &Connection) -> Result<(), String> {
        self.last_stamp.fetch_max(watermark_of(conn)?, Ordering::SeqCst);
        Ok(())
    }

    fn migrate(&self) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "CREATE TABLE IF NOT EXISTS tasks (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                title TEXT NOT NULL,
                description TEXT NOT NULL DEFAULT '',
                quadrant INTEGER NOT NULL,
                priority REAL NOT NULL DEFAULT 50,
                importance_score REAL NOT NULL DEFAULT 2.5,
                urgency_score REAL NOT NULL DEFAULT 2.5,
                done INTEGER NOT NULL DEFAULT 0,
                created_at INTEGER NOT NULL,
                completed_at INTEGER
            )",
            [],
        )
        .map_err(|e| e.to_string())?;

        conn.execute(
            "CREATE TABLE IF NOT EXISTS settings (
                key TEXT PRIMARY KEY,
                value TEXT NOT NULL
            )",
            [],
        )
        .map_err(|e| e.to_string())?;

        conn.execute(
            "CREATE TABLE IF NOT EXISTS feedback (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                task_title TEXT NOT NULL DEFAULT '',
                ai_importance REAL NOT NULL,
                ai_urgency REAL NOT NULL,
                ai_quadrant INTEGER NOT NULL,
                user_importance REAL NOT NULL,
                user_urgency REAL NOT NULL,
                user_quadrant INTEGER NOT NULL,
                created_at INTEGER NOT NULL
            )",
            [],
        )
        .map_err(|e| e.to_string())?;

        conn.execute(
            "CREATE TABLE IF NOT EXISTS sync_peers (
                device_id TEXT PRIMARY KEY,
                last_local_watermark INTEGER NOT NULL DEFAULT 0,
                last_remote_watermark INTEGER NOT NULL DEFAULT 0,
                last_local_generation INTEGER NOT NULL DEFAULT 0,
                last_sync_at INTEGER NOT NULL DEFAULT 0
            )",
            [],
        )
        .map_err(|e| e.to_string())?;

        conn.execute(
            "CREATE TABLE IF NOT EXISTS task_events (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                task_id INTEGER NOT NULL,
                kind TEXT NOT NULL,
                old_value TEXT,
                new_value TEXT,
                created_at INTEGER NOT NULL
            )",
            [],
        )
        .map_err(|e| e.to_string())?;
        conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_task_events_task_id ON task_events(task_id, created_at DESC)",
            [],
        )
        .map_err(|e| e.to_string())?;
        conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_task_events_kind_time ON task_events(kind, created_at DESC)",
            [],
        )
        .map_err(|e| e.to_string())?;

        ensure_sync_columns(&conn)?;
        conn.execute_batch(include_str!("../../agent/workspace.sql")).map_err(|e|e.to_string())?;
        prune_tombstones(&conn)?;
        let prune_cutoff = Utc::now().timestamp_millis() - 180 * 86_400_000;
        let _ = conn.execute(
            "DELETE FROM task_events WHERE created_at < ?1",
            params![prune_cutoff],
        );
        // Rows loaded from disk may carry stamps from an earlier run or another device.
        self.reseed_stamp(&conn)?;
        Ok(())
    }

    // ---- Settings ----

    // API key / WebDAV password: see secrets.rs (OS credential store).

    pub fn get_setting(&self, key: &str) -> Result<Option<String>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare_cached("SELECT value FROM settings WHERE key = ?1")
            .map_err(|e| e.to_string())?;
        stmt.query_row(params![key], |row| row.get(0))
            .optional()
            .map_err(|e| e.to_string())
    }

    pub fn set_setting(&self, key: &str, value: &str) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare_cached(
                "INSERT INTO settings (key, value) VALUES (?1, ?2)
                 ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            )
            .map_err(|e| e.to_string())?;
        stmt.execute(params![key, value]).map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn delete_setting(&self, key: &str) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare_cached("DELETE FROM settings WHERE key = ?1")
            .map_err(|e| e.to_string())?;
        stmt.execute(params![key]).map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn get_all_settings(&self) -> Result<HashMap<String, String>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare_cached("SELECT key, value FROM settings")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)))
            .map_err(|e| e.to_string())?;
        let mut map = HashMap::new();
        for row in rows {
            let (k, v) = row.map_err(|e| e.to_string())?;
            map.insert(k, v);
        }
        Ok(map)
    }

    pub fn set_settings_batch(&self, pairs: &[(&str, &str)]) -> Result<(), String> {
        if pairs.is_empty() {
            return Ok(());
        }
        let mut conn = self.conn.lock().map_err(|e| e.to_string())?;
        let tx = conn.transaction().map_err(|e| e.to_string())?;
        let mut stmt = tx
            .prepare_cached(
                "INSERT INTO settings (key, value) VALUES (?1, ?2)
                 ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            )
            .map_err(|e| e.to_string())?;
        for &(key, value) in pairs {
            stmt.execute(params![key, value]).map_err(|e| e.to_string())?;
        }
        drop(stmt);
        tx.commit().map_err(|e| e.to_string())
    }

    // ---- Backup / Restore ----

    pub fn export_all(&self) -> Result<String, String> {
        let (tasks, workspace, previous_child_slots) = {
            let mut conn = self.conn.lock().map_err(|e| e.to_string())?;
            let tx = conn.transaction().map_err(|e| e.to_string())?;
            (
                backup_tasks(&tx)?,
                workspace::snapshot(&tx, 0, true)?,
                previous_child_slots(&tx)?,
            )
        };
        let backup = BackupData {
            workspace,
            previous_child_slots,
            version: 2,
            exported_at: Utc::now().timestamp_millis(),
            tasks,
        };
        serde_json::to_string_pretty(&backup).map_err(|e| e.to_string())
    }

    pub fn import_all(&self, json: &str) -> Result<usize, String> {
        let backup: BackupData = serde_json::from_str(json).map_err(|e| format!("JSON 解析失败: {}", e))?;
        self.import_backup(&backup)
    }

    /// Overwrites local tasks with a WebDAV file in either format (see `parse_webdav_backup`).
    /// Tombstones are kept so a later merge can't resurrect deleted tasks. Returns visible tasks.
    #[allow(dead_code)]
    pub fn restore_webdav(&self, json: &str) -> Result<usize, String> {
        let (backup, _) = parse_webdav_backup(json)?;
        self.restore_webdav_parsed(&backup, &self.webdav_restore_version()?)
    }

    pub fn webdav_restore_version(&self) -> Result<String, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        restore_version(&conn)
    }

    pub fn restore_webdav_parsed(
        &self,
        backup: &BackupData,
        expected_version: &str,
    ) -> Result<usize, String> {
        self.replace_backup(backup, Some(expected_version))?;
        Ok(backup.tasks.iter().filter(|t| t.deleted_at.is_none()).count())
    }

    fn import_backup(&self, backup: &BackupData) -> Result<usize, String> {
        self.replace_backup(backup, None)
    }

    fn replace_backup(
        &self,
        backup: &BackupData,
        expected_version: Option<&str>,
    ) -> Result<usize, String> {
        if backup.version != 1 && backup.version != 2 {
            return Err(format!("不支持的备份版本: {}", backup.version));
        }
        let mut seen_ids = std::collections::HashSet::new();
        let mut seen_uids = std::collections::HashSet::new();
        for task in &backup.tasks {
            if !seen_ids.insert(task.id) {
                return Err(format!("备份中存在重复任务 id: {}", task.id));
            }
            if !task.uid.trim().is_empty() && !seen_uids.insert(task.uid.trim()) {
                return Err(format!("备份中存在重复任务 uid: {}", task.uid));
            }
            validate_text(&task.title, &task.description)?;
            validate_quadrant(task.quadrant)?;
            validate_priority(task.priority)?;
            validate_due(task.due_at)?;
            normalize_recurrence(task.recurrence.as_deref())?;
            validate_import_times(task)?;
            validate_unit_score("重要性", task.importance_score)?;
            validate_unit_score("紧急性", task.urgency_score)?;
        }
        let mut conn = self.conn.lock().map_err(|e| e.to_string())?;
        // Reserve the writer before checking, including against standalone Agent connections.
        let tx = conn
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
            .map_err(|e| e.to_string())?;
        if let Some(expected) = expected_version {
            if restore_version(&tx)? != expected {
                return Err("本机数据已变化，已停止覆盖并保留本机修改。请先检查任务，再重新确认恢复。".into());
            }
        }
        let device = self.device_id_with_conn(&tx)?;
        let now = Utc::now().timestamp_millis();
        tx.execute_batch("DELETE FROM task_events; DELETE FROM task_comments; DELETE FROM task_groups; DELETE FROM batch_receipts; DELETE FROM agent_reviews;").map_err(|e|e.to_string())?;
        workspace::merge(&tx,&backup.workspace)?;
        tx.execute("DELETE FROM tasks", params![]).map_err(|e| e.to_string())?;
        tx.execute("DELETE FROM sync_peers", params![]).map_err(|e| e.to_string())?;
        bump_webdav_revision(&tx)?;
        tx.execute("DELETE FROM task_child_slots", []).map_err(|e| e.to_string())?;

        // Reserve explicit suffixes before any insert trigger can take them.
        // Older backups get the same ID order as the initial SQLite migration.
        let mut tasks: Vec<_> = backup.tasks.iter().collect();
        tasks.sort_unstable_by_key(|t| t.id);
        for task in &tasks {
            reserve_child_slot(
                &tx,
                task.links.as_ref(),
                task.uid.trim(),
                task.workspace.child_slot,
            )?;
        }
        for old in &backup.previous_child_slots {
            if seen_uids.contains(old.parent_uid.as_str())
                && seen_uids.contains(old.child_uid.as_str())
            {
                reserve_slot(&tx, &old.parent_uid, &old.child_uid, old.slot)?;
            }
        }
        let mut insert = tx.prepare_cached(
            "INSERT INTO tasks (id, title, description, quadrant, priority,
             importance_score, urgency_score, done, created_at, completed_at,
             uid, updated_at, updated_by, deleted_at, due_at, recurrence, links)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17)"
        ).map_err(|e| e.to_string())?;
        for t in tasks {
            let uid = if t.uid.trim().is_empty() {
                uuid::Uuid::new_v4().to_string()
            } else {
                t.uid.trim().to_string()
            };
            let updated_at = if t.updated_at > 0 { t.updated_at } else { now };
            let updated_by = if t.updated_by.trim().is_empty() { device } else { t.updated_by.as_str() };
            let recurrence = normalize_recurrence(t.recurrence.as_deref())?;
            insert.execute(
                params![
                    t.id, t.title, t.description, t.quadrant, t.priority,
                    t.importance_score, t.urgency_score, t.done as i64,
                    t.created_at, t.completed_at, uid, updated_at, updated_by, t.deleted_at,
                    t.due_at, recurrence, planning::encode(t.links.as_ref())?
                ],

            )
            .map_err(|e| e.to_string())?;
            write_stored(&tx,&uid,t.done,&t.workspace)?;
        }
        let count = backup.tasks.len();
        drop(insert);
        planning::validate(&tx)?;
        tx.execute_batch("UPDATE agent_store SET epoch=lower(hex(randomblob(16)));
            DELETE FROM agent_changes;
            INSERT INTO agent_changes(kind,uid) VALUES ('reset','');").map_err(|e|e.to_string())?;
        tx.execute("DELETE FROM settings WHERE key = 'links_changed_at'", []).map_err(|e| e.to_string())?;
        tx.commit().map_err(|e| e.to_string())?;
        // The table was replaced wholesale with rows that keep their original `updated_at`,
        // so incremental readers could otherwise miss older rows: force a full snapshot, and
        // fold the restored stamps back into the counter local writes build on.
        self.bump_generation();
        self.reseed_stamp(&conn)?;
        Ok(count)
    }

    // ---- Tasks ----

    pub fn get_tasks(&self) -> Result<Vec<Task>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        visible_tasks(&conn, None)
    }

    /// Pending (unfinished, non-deleted) tasks in board order, using the active partial index.
    pub fn get_pending_tasks(&self) -> Result<Vec<Task>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare_cached(&format!(
                "SELECT {TASK_COLUMNS} FROM tasks WHERE deleted_at IS NULL AND done = 0 AND status <> 'canceled' {TASK_ORDER}"
            ))
            .map_err(|e| e.to_string())?;
        let mapped = stmt
            .query_map(params![], read_task)
            .map_err(|e| e.to_string())?;
        let mut tasks = mapped.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())?;
        planning::attach(&conn, &mut tasks)?;
        Ok(tasks)
    }

    /// Fetch non-deleted tasks matching `ids`, preserving the caller's ordering under a single lock.
    pub fn get_tasks_by_ids(&self, ids: &[i64]) -> Result<Vec<Task>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        Self::tasks_by_ids_in(&conn, ids)
    }

    pub(crate) fn tasks_by_ids_in(conn:&Connection,ids:&[i64])->Result<Vec<Task>,String>{
        if ids.is_empty() { return Ok(Vec::new()); }
        const CHUNK_SIZE: usize = 500;
        let mut by_id = HashMap::with_capacity(ids.len());
        for chunk in ids.chunks(CHUNK_SIZE) {
            let placeholders = std::iter::repeat("?")
                .take(chunk.len())
                .collect::<Vec<_>>()
                .join(", ");
            let sql = format!(
                "SELECT {TASK_COLUMNS} FROM tasks WHERE deleted_at IS NULL AND id IN ({placeholders})"
            );
            let mut stmt = conn.prepare(&sql).map_err(|e| e.to_string())?;
            let rows = stmt
                .query_map(rusqlite::params_from_iter(chunk.iter()), read_task)
                .map_err(|e| e.to_string())?;
            for row in rows {
                let task = row.map_err(|e| e.to_string())?;
                by_id.insert(task.id, task);
            }
        }
        planning::attach(&conn, by_id.values_mut())?;
        Ok(ids
            .iter()
            .filter_map(|id| by_id.get(id).cloned())
            .collect())
    }

    /// What changed since `watermark`, for the frontend's incremental refresh.
    ///
    /// A missing watermark or a generation change answers with the whole board (`full: true`),
    /// which is also what a first load gets. Otherwise only rows written after the watermark
    /// come back, plus the ids of tasks that were deleted. A change to a linked task also
    /// requires a full read because a neighbor’s visible links or waiting state can change.
    ///
    /// The comparison is strictly greater than the watermark, which only holds because local
    /// writes take a stamp above everything already stored (`next_stamp`) instead of the raw
    /// clock: a burst of writes inside one millisecond can therefore never hide behind an
    /// equal timestamp.
    pub fn get_tasks_delta(
        &self,
        generation: Option<u64>,
        watermark: Option<i64>,
    ) -> Result<TaskDelta, String> {
        let mut conn = self.conn.lock().map_err(|e| e.to_string())?;
        // Keep the cursor, link metadata and rows on one snapshot even if the
        // standalone bridge commits a change while this read is in progress.
        let conn = conn.transaction().map_err(|e| e.to_string())?;
        let current = self.generation();
        let latest = watermark_of(&conn)?;
        if let Some(since) = watermark.filter(|&v| v >= 0 && generation == Some(current)) {
            let changed = latest > since;
            let linked = changed
                && self
                    .link_targets
                    .lock()
                    .map_err(|e| e.to_string())?
                    .changed_since(&conn, current, since)
                    .map_err(|e| e.to_string())?;
            if !linked {
                return Ok(TaskDelta {
                    generation: current,
                    watermark: latest.max(since),
                    full: false,
                    tasks: if changed {
                        visible_tasks(&conn, Some(since))?
                    } else {
                        Vec::new()
                    },
                    removed: if changed {
                        removed_since(&conn, since)?
                    } else {
                        Vec::new()
                    },
                });
            }
        }
        Ok(TaskDelta {
            generation: current,
            watermark: latest.max(watermark.unwrap_or(0)),
            full: true,
            tasks: visible_tasks(&conn, None)?,
            removed: Vec::new(),
        })
    }

    pub fn create_task(&self, input: &TaskInput) -> Result<Task, String> {
        self.create_tasks_batch(std::slice::from_ref(input))?
            .pop().ok_or_else(|| "未创建任务".to_string())
    }

    /// Create multiple tasks atomically in a single transaction.
    /// Validates every input before acquiring the database lock so an error writes nothing.
    pub fn create_tasks_batch(&self, inputs: &[TaskInput]) -> Result<Vec<Task>, String> {
        if inputs.is_empty() {
            return Ok(Vec::new());
        }
        let mut validated = Vec::with_capacity(inputs.len());
        for input in inputs {
            validated.push(validate_task_input(input)?);
        }
        let mut conn = self.conn.lock().map_err(|e| e.to_string())?;
        let tx = conn.transaction().map_err(|e| e.to_string())?;
        let device = self.device_id_with_conn(&tx)?;
        self.reseed_stamp(&tx)?;
        let base_now = Utc::now().timestamp_millis();
        let mut insert = tx
            .prepare_cached(
                "INSERT INTO tasks
                    (title, description, quadrant, priority, importance_score, urgency_score, done, created_at,
                     uid, updated_at, updated_by, due_at, recurrence)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, 0, ?7, ?8, ?9, ?10, ?11, ?12)",
            )
            .map_err(|e| e.to_string())?;
        let mut created = Vec::with_capacity(inputs.len());
        let mut refs = HashMap::new();
        for (input, (title, recurrence)) in inputs.iter().zip(validated.into_iter()) {
            let now = self.next_stamp(base_now);
            let uid = uuid::Uuid::new_v4().to_string();
            insert
                .execute(params![
                    title,
                    input.description,
                    input.quadrant,
                    input.priority,
                    input.importance_score,
                    input.urgency_score,
                    now,
                    uid,
                    now,
                    device,
                    input.due_at,
                    recurrence
                ])
                .map_err(|e| e.to_string())?;
            let id = tx.last_insert_rowid();
            let status = workspace::status("pending",input.workspace.status.as_deref(),Some(false))?;
            if status != "pending" {
                tx.execute("UPDATE tasks SET status=? WHERE id=?",params![status,id]).map_err(|e|e.to_string())?;
            }
            workspace::apply_fields(&tx,id,&input.workspace,status,None,now,device)?;
            input.links.write(&tx, id, &refs, now, device)?;
            input.links.register(&mut refs, id)?;
            created.push(Task {
                status: status.into(), group_id: input.workspace.group_id.clone().flatten(), note_count: 0,
                archived_at: None, group_archived_at: None, updated_at: now,
                origin_id: input.workspace.origin_id, has_origin: input.workspace.origin_id.is_some(),
                plan: None,
                id,
                display_id: id.to_string(),
                title: title.to_string(),
                description: input.description.clone(),
                quadrant: input.quadrant,
                priority: input.priority,
                importance_score: input.importance_score,
                urgency_score: input.urgency_score,
                done: false,
                created_at: now,
                completed_at: None,
                due_at: input.due_at,
                recurrence,
            });
        }
        drop(insert);
        if inputs.iter().any(|i| i.links.changed()) {
            planning::validate_batch(&tx, &refs)?;
            planning::attach(&tx, &mut created)?;
        }
        tx.commit().map_err(|e| e.to_string())?;
        Ok(created)
    }

    pub fn update_task(&self, input: &TaskUpdate) -> Result<(), String> {
        let title = input.title.trim();
        if title.is_empty() {
            return Err("任务标题不能为空".into());
        }
        self.execute_batch_ops(&[AgentBatchOp {
            action: "update".into(),
            id: Some(input.id),
            title: Some(title.into()),
            description: Some(input.description.clone()),
            quadrant: Some(input.quadrant),
            priority: Some(input.priority),
            due_at: Some(input.due_at),
            recurrence: Some(input.recurrence.clone()),
            workspace: input.workspace.clone(),
            links: input.links.clone(),
            ..Default::default()
        }])?;
        Ok(())
    }

    /// Flip a task's completion status. When transitioning `false -> true` on a recurring task,
    /// atomically creates the next occurrence (deduplicated via a deterministic uid) and returns it.
    pub fn toggle_done(&self, id: i64) -> Result<Option<Task>, String> {
        self.set_done_inner(id, None)
    }

    pub fn get_task(&self, id: i64) -> Result<Option<Task>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let sql = format!(
            "SELECT {TASK_COLUMNS} FROM tasks WHERE id = ?1 AND deleted_at IS NULL"
        );
        let mut task = conn.query_row(&sql, params![id], read_task)
            .optional().map_err(|e| e.to_string())?;
        planning::attach(&conn, task.iter_mut())?;
        Ok(task)
    }

    /// Idempotently set a task's completion status. Returns the newly generated next occurrence
    /// if a recurring task transitioned `false -> true` and no duplicate occurrence exists yet.
    #[cfg(test)]
    pub fn set_done(&self, id: i64, done: bool) -> Result<Option<Task>, String> {
        self.set_done_inner(id, Some(done))
    }

    fn set_done_inner(&self, id: i64, explicit_target: Option<bool>) -> Result<Option<Task>, String> {
        let mut conn = self.conn.lock().map_err(|e| e.to_string())?;
        let tx = conn.transaction().map_err(|e| e.to_string())?;
        let done = tx.query_row("SELECT done FROM tasks WHERE id=? AND deleted_at IS NULL",
            [id], |r|r.get::<_,bool>(0)).optional().map_err(|e|e.to_string())?.ok_or("任务不存在或已被删除")?;
        let op = AgentBatchOp { action:"complete".into(), id:Some(id),
            done:Some(explicit_target.unwrap_or(!done)), ..Default::default() };
        self.reseed_stamp(&tx)?;
        let result = Self::stage_ops(&tx, self.device_id_with_conn(&tx)?, &[op], |now| now, |now| self.next_stamp(now))?;
        tx.commit().map_err(|e|e.to_string())?;
        Ok(result.spawned_tasks.into_iter().next())
    }

    pub fn delete_task(&self, id: i64) -> Result<(), String> {
        self.delete_tasks_batch(&[id]).map(|_| ())
    }

    /// Apply a drag-and-drop reorder atomically: either every row moves or none does.
    pub fn reorder_tasks(&self, moves: &[TaskMove]) -> Result<(), String> {
        if moves.is_empty() {
            return Ok(());
        }
        if moves.len() > 5000 {
            return Err("一次移动的任务过多".into());
        }
        for m in moves {
            validate_quadrant(m.quadrant)?;
            validate_priority(m.priority)?;
        }
        let mut conn = self.conn.lock().map_err(|e| e.to_string())?;
        let tx = conn.transaction().map_err(|e| e.to_string())?;
        self.reseed_stamp(&tx)?;
        let now = self.next_stamp(Utc::now().timestamp_millis());
        let device = self.device_id_with_conn(&tx)?;
        let mut get_q = tx
            .prepare_cached("SELECT quadrant FROM tasks WHERE id = ?1 AND deleted_at IS NULL")
            .map_err(|e| e.to_string())?;
        let mut update = tx.prepare_cached(
            "UPDATE tasks
             SET quadrant = ?1, priority = ?2,
                 updated_at = ?3, updated_by = ?4
             WHERE id = ?5 AND deleted_at IS NULL"
        ).map_err(|e| e.to_string())?;
        let mut moved_events: Vec<(i64, i64, i64)> = Vec::new();
        for m in moves {
            let old_q: Option<i64> = get_q
                .query_row(params![m.id], |r| r.get(0))
                .optional()
                .map_err(|e| e.to_string())?;
            let changed = update
                .execute(
                    params![m.quadrant, m.priority, now, device, m.id],
                )
                .map_err(|e| e.to_string())?;
            if changed == 0 {
                return Err("任务不存在或已被删除，请刷新后重试".into());
            }
            if let Some(prev_q) = old_q {
                if prev_q != m.quadrant {
                    moved_events.push((m.id, prev_q, m.quadrant));
                }
            }
        }
        drop(get_q);
        drop(update);
        for (tid, old_q, new_q) in moved_events {
            let old_s = old_q.to_string();
            let new_s = new_q.to_string();
            let _ = record_task_event(&tx, tid, "quadrant_moved", Some(&old_s), Some(&new_s), now);
        }
        tx.commit().map_err(|e| e.to_string())
    }

    /// Soft-delete a batch of tasks atomically; returns the IDs actually deleted so the UI can undo.
    pub fn delete_tasks_batch(&self, ids: &[i64]) -> Result<Vec<i64>, String> {
        if ids.is_empty() {
            return Ok(Vec::new());
        }
        if ids.len() > 5000 {
            return Err("一次删除的任务过多".into());
        }
        let mut conn = self.conn.lock().map_err(|e| e.to_string())?;
        let tx = conn.transaction().map_err(|e| e.to_string())?;
        self.reseed_stamp(&tx)?;
        let now = self.next_stamp(Utc::now().timestamp_millis());
        let device = self.device_id_with_conn(&tx)?;
        let mut deleted = Vec::new();
        {
            let mut update = tx
                .prepare_cached(
                    "UPDATE tasks
                     SET deleted_at = ?1,
                         updated_at = ?1,
                         updated_by = ?2
                     WHERE id = ?3 AND deleted_at IS NULL",
                )
                .map_err(|e| e.to_string())?;
            for &id in ids {
                let changed = update
                    .execute(params![now, device, id])
                    .map_err(|e| e.to_string())?;
                if changed > 0 {
                    deleted.push(id);
                }
            }
        }
        tx.commit().map_err(|e| e.to_string())?;
        Ok(deleted)
    }

    /// Soft-delete all finished tasks; returns their ids so the UI can undo.
    pub fn clear_done(&self) -> Result<Vec<i64>, String> {
        let mut conn = self.conn.lock().map_err(|e| e.to_string())?;
        let tx = conn.transaction().map_err(|e| e.to_string())?;
        let ids: Vec<i64> = {
            let mut stmt = tx
                .prepare("SELECT id FROM tasks WHERE done = 1 AND deleted_at IS NULL")
                .map_err(|e| e.to_string())?;
            let rows = stmt
                .query_map([], |row| row.get::<_, i64>(0))
                .map_err(|e| e.to_string())?;
            rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())?
        };
        if ids.is_empty() {
            return Ok(ids);
        }
        self.reseed_stamp(&tx)?;
        let now = self.next_stamp(Utc::now().timestamp_millis());
        let device = self.device_id_with_conn(&tx)?;
        tx.execute(
            "UPDATE tasks
             SET deleted_at = ?1,
                 updated_at = ?1,
                 updated_by = ?2
             WHERE done = 1 AND deleted_at IS NULL",
            params![now, device],
        )
        .map_err(|e| e.to_string())?;
        tx.commit().map_err(|e| e.to_string())?;
        Ok(ids)
    }

    /// Undo a delete. Clearing the tombstone with a newer timestamp also propagates to peers.
    pub fn restore_tasks(&self, ids: &[i64]) -> Result<usize, String> {
        if ids.len() > 5000 {
            return Err("一次恢复的任务过多".into());
        }
        let mut conn = self.conn.lock().map_err(|e| e.to_string())?;
        let tx = conn.transaction().map_err(|e| e.to_string())?;
        self.reseed_stamp(&tx)?;
        let now = self.next_stamp(Utc::now().timestamp_millis());
        let device = self.device_id_with_conn(&tx)?;
        let mut restored = 0usize;
        let mut update = tx.prepare_cached(
            "UPDATE tasks
             SET deleted_at = NULL,
                 updated_at = ?1,
                 updated_by = ?2
             WHERE id = ?3 AND deleted_at IS NOT NULL"
        ).map_err(|e| e.to_string())?;
        for &id in ids {
            restored += update
                .execute(
                    params![now, device, id],
                )
                .map_err(|e| e.to_string())?;
        }
        drop(update);
        tx.commit().map_err(|e| e.to_string())?;
        Ok(restored)
    }

    // ---- Stats ----

    /// Finished tasks stay in the statistics after "清除已完成" (a tombstone keeps
    /// done/completed_at), so clearing the board does not wipe completion history.
    /// Deleted unfinished tasks are dropped: they were abandoned, not pending.
    pub fn get_stats(&self) -> Result<StatsSummary, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;

        // One grouped pass covers the totals and every quadrant. A cleared task keeps its row
        // as a finished tombstone, so it still counts; an abandoned unfinished task does not.
        let mut by_quadrant = std::collections::HashMap::new();
        let (mut total, mut done) = (0i64, 0i64);
        {
            let mut stmt = conn
                .prepare(
                    "SELECT quadrant, COUNT(*), COALESCE(SUM(done), 0)
                     FROM tasks
                     WHERE (deleted_at IS NULL OR done = 1) AND status <> 'canceled'
                     GROUP BY quadrant",
                )
                .map_err(|e| e.to_string())?;
            let rows = stmt
                .query_map([], |row| {
                    Ok((
                        row.get::<_, i64>(0)?,
                        row.get::<_, i64>(1)?,
                        row.get::<_, i64>(2)?,
                    ))
                })
                .map_err(|e| e.to_string())?;
            for row in rows {
                let (q, qtotal, qdone) = row.map_err(|e| e.to_string())?;
                total += qtotal;
                done += qdone;
                by_quadrant.insert(q, QuadrantStat { total: qtotal, done: qdone });
            }
        }
        for q in 1..=4i64 {
            by_quadrant.entry(q).or_insert(QuadrantStat { total: 0, done: 0 });
        }
        let pending = total - done;
        let rate = if total > 0 { done as f64 / total as f64 } else { 0.0 };

        // Last 7 local days. A calendar day is not always 86_400_000 ms, so bucket by date
        // rather than by fixed offsets. The same rows also answer the weekly review.
        let today = Local::now().date_naive();
        let first = today - chrono::Duration::days(6);
        let week_start = local_midnight_ms(first)?;
        let mut per_day = [0i64; 7];
        let mut week_by_quadrant: std::collections::HashMap<i64, i64> =
            (1..=4i64).map(|q| (q, 0i64)).collect();
        {
            let mut stmt = conn
                .prepare(
                    "SELECT quadrant, completed_at
                     FROM tasks
                     WHERE done = 1 AND completed_at IS NOT NULL AND completed_at >= ?1",
                )
                .map_err(|e| e.to_string())?;
            let rows = stmt
                .query_map(params![week_start], |row| {
                    Ok((row.get::<_, i64>(0)?, row.get::<_, i64>(1)?))
                })
                .map_err(|e| e.to_string())?;
            for row in rows {
                let (q, completed_at) = row.map_err(|e| e.to_string())?;
                *week_by_quadrant.entry(q).or_insert(0) += 1;
                if let Some(dt) = Local.timestamp_millis_opt(completed_at).single() {
                    let offset = (dt.date_naive() - first).num_days();
                    if (0..7).contains(&offset) {
                        per_day[offset as usize] += 1;
                    }
                }
            }
        }
        let recent_completed = (0..7)
            .map(|i| {
                let date = first + chrono::Duration::days(i);
                DailyCount {
                    date: date.format("%m-%d").to_string(),
                    count: per_day[i as usize],
                }
            })
            .collect();

        let overdue: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM tasks
                 WHERE done = 0 AND deleted_at IS NULL AND status <> 'canceled' AND due_at IS NOT NULL AND due_at < ?1",
                params![Utc::now().timestamp_millis()],
                |r| r.get(0),
            )
            .map_err(|e| e.to_string())?;

        Ok(StatsSummary {
            total,
            done,
            pending,
            completion_rate: rate,
            by_quadrant,
            recent_completed,
            week_by_quadrant,
            overdue,
        })
    }

    // ---- AI Learning / Feedback ----

    pub fn record_feedback(
        &self,
        task_title: &str,
        ai_importance: f64,
        ai_urgency: f64,
        ai_quadrant: i64,
        user_importance: f64,
        user_urgency: f64,
        user_quadrant: i64,
    ) -> Result<(), String> {
        validate_quadrant(ai_quadrant)?;
        validate_quadrant(user_quadrant)?;
        validate_unit_score("AI 重要性", ai_importance)?;
        validate_unit_score("AI 紧急性", ai_urgency)?;
        validate_unit_score("用户重要性", user_importance)?;
        validate_unit_score("用户紧急性", user_urgency)?;
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "INSERT INTO feedback
                (task_title, ai_importance, ai_urgency, ai_quadrant,
                 user_importance, user_urgency, user_quadrant, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            params![
                task_title, ai_importance, ai_urgency, ai_quadrant,
                user_importance, user_urgency, user_quadrant,
                Utc::now().timestamp_millis()
            ],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    /// Get calibration bias from accumulated feedback.
    /// Returns (importance_bias, urgency_bias) — how much to shift future AI scores.
    pub fn get_calibration_bias(&self) -> Result<(f64, f64), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let (_, _, imp_bias, urg_bias) = feedback_summary(&conn)?;
        Ok((imp_bias, urg_bias))
    }

    pub fn get_learning_stats(&self) -> Result<LearningStats, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        // Count, accuracy numerator, and both averages come from a single pass over feedback.
        let (total, correct, imp_bias, urg_bias) = feedback_summary(&conn)?;
        let accuracy = if total > 0 {
            correct as f64 / total as f64
        } else {
            1.0
        };

        let mut stmt = conn
            .prepare_cached(
                "SELECT id, task_title, ai_importance, ai_urgency, ai_quadrant,
                        user_importance, user_urgency, user_quadrant, created_at
                 FROM feedback ORDER BY created_at DESC LIMIT 10",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(params![], |row| {
                Ok(FeedbackRecord {
                    id: row.get(0)?,
                    task_title: row.get(1)?,
                    ai_importance: row.get(2)?,
                    ai_urgency: row.get(3)?,
                    ai_quadrant: row.get(4)?,
                    user_importance: row.get(5)?,
                    user_urgency: row.get(6)?,
                    user_quadrant: row.get(7)?,
                    created_at: row.get(8)?,
                })
            })
            .map_err(|e| e.to_string())?;
        let mut recent = Vec::new();
        for row in rows {
            recent.push(row.map_err(|e| e.to_string())?);
        }

        Ok(LearningStats {
            total_corrections: total,
            importance_bias: imp_bias,
            urgency_bias: urg_bias,
            accuracy_rate: accuracy,
            recent_corrections: recent,
        })
    }

    /// Remove all stored AI classification feedback rows and return how many were cleared.
    pub fn clear_feedback(&self) -> Result<usize, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute("DELETE FROM feedback", [])
            .map_err(|e| e.to_string())
    }

    /// Compact summary for the floating ball badge & tooltip (overdue/Q1 counts + top 3 tasks).
    pub fn get_ball_summary(&self) -> Result<BallSummary, String> {
        let mut conn = self.conn.lock().map_err(|e| e.to_string())?;
        let tx = conn.transaction().map_err(|e| e.to_string())?;
        let now = Utc::now().timestamp_millis();
        // The ball displays counts and three titles. It does not need a link graph.
        let (total_pending, q1_pending, overdue) = tx
            .query_row(
                "SELECT COUNT(*), COUNT(*) FILTER (WHERE quadrant = 1),
                        COUNT(*) FILTER (WHERE due_at < ?1)
                 FROM tasks WHERE done = 0 AND deleted_at IS NULL AND status <> 'canceled'",
                [now],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .map_err(|e| e.to_string())?;
        let mut stmt = tx.prepare_cached(&format!(
            "SELECT {TASK_COLUMNS} FROM tasks WHERE done = 0 AND deleted_at IS NULL AND status <> 'canceled'
             ORDER BY (due_at IS NOT NULL AND due_at < ?1) DESC, quadrant, priority DESC, id LIMIT 3"
        )).map_err(|e| e.to_string())?;
        let top_tasks = stmt.query_map([now], read_task)
            .map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())?;
        Ok(BallSummary {
            q1_pending,
            overdue,
            total_pending,
            top_tasks,
        })
    }

    /// Build the Daily Triage snapshot (overdue, due today, urgent promotions, Q1 top 5).
    pub fn get_triage(&self) -> Result<TriageSummary, String> {
        let pending = self.get_pending_tasks()?;
        let now_local = Local::now();
        let now = now_local.timestamp_millis();
        let today = now_local.date_naive();
        let midnight = NaiveTime::from_hms_opt(0, 0, 0).unwrap();
        let today_start = local_datetime_ms(today, midnight).unwrap_or(now);
        let today_end = today
            .succ_opt()
            .and_then(|d| local_datetime_ms(d, midnight))
            .unwrap_or(today_start + 86_400_000);
        let soon_window = 48 * 3_600_000i64;

        let mut overdue = Vec::new();
        let mut due_today = Vec::new();
        let mut promote_candidates = Vec::new();
        let mut q1_focus = Vec::new();
        let mut actionable_ids = HashSet::new();

        for task in pending {
            if task.quadrant == 1 && q1_focus.len() < 5 {
                q1_focus.push(task.clone());
            }
            let Some(due_at) = task.due_at else { continue };
            let is_overdue = due_at < now;
            let is_soon = due_at - now <= soon_window;
            if is_overdue {
                actionable_ids.insert(task.id);
                overdue.push(task.clone());
            } else if due_at >= today_start && due_at < today_end {
                actionable_ids.insert(task.id);
                due_today.push(task.clone());
            }
            if (is_overdue || is_soon) && (task.quadrant == 2 || task.quadrant == 4) {
                actionable_ids.insert(task.id);
                let suggested_quadrant = if task.quadrant == 2 { 1 } else { 3 };
                promote_candidates.push(TriagePromotion {
                    task,
                    suggested_quadrant,
                });
            }
        }

        overdue.sort_by_key(|t| t.due_at.unwrap_or(0));
        due_today.sort_by_key(|t| t.due_at.unwrap_or(0));

        Ok(TriageSummary {
            generated_at: now,
            overdue,
            due_today,
            promote_candidates,
            q1_focus,
            total_actionable: actionable_ids.len(),
        })
    }

    /// Return soft-deleted tasks (most recently deleted first) so Agent can inspect trash and restore.
    pub fn get_deleted_tasks(&self) -> Result<Vec<Task>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare_cached(&format!(
                "SELECT {TASK_COLUMNS} FROM tasks WHERE deleted_at IS NOT NULL ORDER BY deleted_at DESC, id DESC"
            ))
            .map_err(|e| e.to_string())?;
        let mapped = stmt
            .query_map(params![], read_task)
            .map_err(|e| e.to_string())?;
        let mut tasks = mapped.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())?;
        planning::attach(&conn, &mut tasks)?;
        Ok(tasks)
    }

    /// Return both active and soft-deleted tasks for Agent queries with `include_deleted=true`.
    pub fn get_tasks_including_deleted(&self) -> Result<Vec<Task>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare_cached(&format!("SELECT {TASK_COLUMNS} FROM tasks {TASK_ORDER}"))
            .map_err(|e| e.to_string())?;
        let mapped = stmt
            .query_map(params![], read_task)
            .map_err(|e| e.to_string())?;
        let mut tasks = mapped.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())?;
        planning::attach(&conn, &mut tasks)?;
        Ok(tasks)
    }

    /// Deep multi-dimensional analytics over a configurable window for Agent reporting and diagnosis.
    pub fn get_analytics(&self, window_days: i64, stale_days: i64) -> Result<AnalyticsSummary, String> {
        let window_days = window_days.clamp(1, 365);
        let stale_days = stale_days.clamp(1, 365);
        let now_local = Local::now();
        let now = now_local.timestamp_millis();
        let today = now_local.date_naive();
        let first_day = today - Duration::days(window_days - 1);
        let window_start = local_midnight_ms(first_day)?;
        let prev_first_day = first_day - Duration::days(window_days);
        let prev_start = local_midnight_ms(prev_first_day)?;
        let stale_cutoff = now - stale_days * 86_400_000;

        let mut daily_created = vec![0i64; window_days as usize];
        let mut daily_completed = vec![0i64; window_days as usize];
        let mut weekday_completed = [0i64; 7];

        let mut created_in_window = 0i64;
        let mut completed_in_window = 0i64;
        let mut prev_created_in_window = 0i64;
        let mut prev_completed_in_window = 0i64;
        let mut on_time_total = 0i64;
        let mut on_time_count = 0i64;
        let mut recurring_active_count = 0i64;
        let mut recurring_completed_in_window = 0i64;
        let mut deleted_count = 0i64;

        let mut all_cycles: Vec<f64> = Vec::new();
        let mut q_pending = [0i64; 5];
        let mut q_overdue = [0i64; 5];
        let mut q_created = [0i64; 5];
        let mut q_completed = [0i64; 5];
        let mut q_cycle_sum = [0.0f64; 5];
        let mut q_cycle_cnt = [0i64; 5];
        // (pending, overdue, created_in_window, completed_in_window, cycle_sum, cycle_cnt)
        let mut tag_map: HashMap<String, (i64, i64, i64, i64, f64, i64)> = HashMap::new();
        let mut pending_by_id: HashMap<i64, Task> = HashMap::new();
        let mut stale_tasks: Vec<StaleTaskInfo> = Vec::new();

        let mut postpone_events_in_window = 0i64;
        let mut q2_to_q1_escalations_in_window = 0i64;
        let mut reopen_events_in_window = 0i64;
        // task_id -> (postpone_count, move_count, reopen_count, last_event_at)
        let mut proc_map: HashMap<i64, (i64, i64, i64, i64)> = HashMap::new();

        {
            let conn = self.conn.lock().map_err(|e| e.to_string())?;
            {
                let mut stmt = conn
                    .prepare_cached(&format!(
                        "SELECT {TASK_COLUMNS}, deleted_at FROM tasks"
                    ))
                    .map_err(|e| e.to_string())?;
                let rows = stmt
                    .query_map(params![], |row| {
                        let task = read_task(row)?;
                        let deleted_at: Option<i64> = row.get("deleted_at")?;
                        Ok((task, deleted_at))
                    })
                    .map_err(|e| e.to_string())?;

                for item in rows {
                    let (task, deleted_at) = item.map_err(|e| e.to_string())?;
                    let is_deleted = deleted_at.is_some();
                    if is_deleted {
                        deleted_count += 1;
                    }
                    // Unfinished deleted tasks are abandoned trash; keep finished tombstones in history stats.
                    if task.status == "canceled" || (is_deleted && !task.done) {
                        continue;
                    }

                    let qi = usize::try_from(task.quadrant).ok().filter(|&q| (1..=4).contains(&q));
                    let tags = extract_tags(&task.title, &task.description);

                    if !task.done && !is_deleted {
                        let is_overdue = task.due_at.is_some_and(|d| d < now);
                        if let Some(q) = qi {
                            q_pending[q] += 1;
                            if is_overdue {
                                q_overdue[q] += 1;
                            }
                        }
                        for tag in &tags {
                            let entry = tag_map.entry(tag.clone()).or_insert((0, 0, 0, 0, 0.0, 0));
                            entry.0 += 1;
                            if is_overdue {
                                entry.1 += 1;
                            }
                        }
                        if task.recurrence.as_deref().is_some_and(|r| !r.is_empty()) {
                            recurring_active_count += 1;
                        }
                        if task.created_at <= stale_cutoff {
                            let age_days = ((now - task.created_at) / 86_400_000).max(0);
                            stale_tasks.push(StaleTaskInfo {
                                task: task.clone(),
                                age_days,
                            });
                        }
                        pending_by_id.insert(task.id, task.clone());
                    }

                    if task.created_at >= window_start {
                        created_in_window += 1;
                        if let Some(q) = qi {
                            q_created[q] += 1;
                        }
                        for tag in &tags {
                            let entry = tag_map.entry(tag.clone()).or_insert((0, 0, 0, 0, 0.0, 0));
                            entry.2 += 1;
                        }
                        if let Some(dt) = Local.timestamp_millis_opt(task.created_at).single() {
                            let offset = (dt.date_naive() - first_day).num_days();
                            if offset >= 0 && offset < window_days {
                                daily_created[offset as usize] += 1;
                            }
                        }
                    } else if task.created_at >= prev_start {
                        prev_created_in_window += 1;
                    }

                    if task.done {
                        if let Some(done_at) = task.completed_at {
                            if done_at >= window_start {
                                completed_in_window += 1;
                                if let Some(q) = qi {
                                    q_completed[q] += 1;
                                }
                                if task.recurrence.as_deref().is_some_and(|r| !r.is_empty()) {
                                    recurring_completed_in_window += 1;
                                }
                                if let Some(dt) = Local.timestamp_millis_opt(done_at).single() {
                                    let offset = (dt.date_naive() - first_day).num_days();
                                    if offset >= 0 && offset < window_days {
                                        daily_completed[offset as usize] += 1;
                                    }
                                    let wd = dt.weekday().num_days_from_monday() as usize;
                                    if wd < 7 {
                                        weekday_completed[wd] += 1;
                                    }
                                }
                                let cycle_hrs = if done_at >= task.created_at {
                                    let hrs = (done_at - task.created_at) as f64 / 3_600_000.0;
                                    all_cycles.push(hrs);
                                    if let Some(q) = qi {
                                        q_cycle_sum[q] += hrs;
                                        q_cycle_cnt[q] += 1;
                                    }
                                    Some(hrs)
                                } else {
                                    None
                                };
                                for tag in &tags {
                                    let entry = tag_map.entry(tag.clone()).or_insert((0, 0, 0, 0, 0.0, 0));
                                    entry.3 += 1;
                                    if let Some(hrs) = cycle_hrs {
                                        entry.4 += hrs;
                                        entry.5 += 1;
                                    }
                                }
                                if let Some(due_at) = task.due_at {
                                    on_time_total += 1;
                                    if done_at <= due_at {
                                        on_time_count += 1;
                                    }
                                }
                            } else if done_at >= prev_start {
                                prev_completed_in_window += 1;
                            }
                        }
                    }
                }
            }

            {
                let mut ev_stmt = conn
                    .prepare_cached(
                        "SELECT task_id, kind, old_value, new_value, created_at FROM task_events",
                    )
                    .map_err(|e| e.to_string())?;
                let ev_rows = ev_stmt
                    .query_map(params![], |row| {
                        Ok((
                            row.get::<_, i64>(0)?,
                            row.get::<_, String>(1)?,
                            row.get::<_, Option<String>>(2)?,
                            row.get::<_, Option<String>>(3)?,
                            row.get::<_, i64>(4)?,
                        ))
                    })
                    .map_err(|e| e.to_string())?;

                for item in ev_rows {
                    let (task_id, kind, old_val, new_val, created_at) =
                        item.map_err(|e| e.to_string())?;
                    if created_at >= window_start {
                        match kind.as_str() {
                            "due_postponed" => postpone_events_in_window += 1,
                            "reopened" => reopen_events_in_window += 1,
                            "quadrant_moved" => {
                                if old_val.as_deref() == Some("2") && new_val.as_deref() == Some("1") {
                                    q2_to_q1_escalations_in_window += 1;
                                }
                            }
                            _ => {}
                        }
                    }
                    if pending_by_id.contains_key(&task_id) {
                        let entry = proc_map.entry(task_id).or_insert((0, 0, 0, 0));
                        match kind.as_str() {
                            "due_postponed" => entry.0 += 1,
                            "quadrant_moved" => entry.1 += 1,
                            "reopened" => entry.2 += 1,
                            _ => {}
                        }
                        if created_at > entry.3 {
                            entry.3 = created_at;
                        }
                    }
                }
            }
        }

        let avg_cycle_hours = if all_cycles.is_empty() {
            None
        } else {
            let avg = all_cycles.iter().sum::<f64>() / all_cycles.len() as f64;
            Some((avg * 10.0).round() / 10.0)
        };
        let median_cycle_hours = if all_cycles.is_empty() {
            None
        } else {
            all_cycles.sort_by(|a, b| a.total_cmp(b));
            let mid = all_cycles.len() / 2;
            let med = if all_cycles.len() % 2 == 1 {
                all_cycles[mid]
            } else {
                (all_cycles[mid - 1] + all_cycles[mid]) / 2.0
            };
            Some((med * 10.0).round() / 10.0)
        };
        let on_time_rate = if on_time_total > 0 {
            Some(((on_time_count as f64 / on_time_total as f64) * 1000.0).round() / 1000.0)
        } else {
            None
        };

        let mut best_streak_days = 0i64;
        let mut run = 0i64;
        for &c in &daily_completed {
            if c > 0 {
                run += 1;
                if run > best_streak_days {
                    best_streak_days = run;
                }
            } else {
                run = 0;
            }
        }
        let mut current_streak_days = 0i64;
        let mut idx = daily_completed.len();
        if idx > 0 && daily_completed[idx - 1] == 0 {
            idx -= 1;
        }
        while idx > 0 && daily_completed[idx - 1] > 0 {
            current_streak_days += 1;
            idx -= 1;
        }

        let mut by_quadrant = HashMap::new();
        for q in 1..=4usize {
            let avg_q = if q_cycle_cnt[q] > 0 {
                Some(((q_cycle_sum[q] / q_cycle_cnt[q] as f64) * 10.0).round() / 10.0)
            } else {
                None
            };
            by_quadrant.insert(
                q as i64,
                QuadrantAnalytics {
                    pending: q_pending[q],
                    overdue: q_overdue[q],
                    created_in_window: q_created[q],
                    completed_in_window: q_completed[q],
                    avg_cycle_hours: avg_q,
                },
            );
        }

        let mut by_tag: Vec<TagAnalytics> = tag_map
            .into_iter()
            .map(|(tag, (pending, overdue, created, completed, sum, cnt))| TagAnalytics {
                tag,
                pending,
                overdue,
                created_in_window: created,
                completed_in_window: completed,
                avg_cycle_hours: if cnt > 0 {
                    Some(((sum / cnt as f64) * 10.0).round() / 10.0)
                } else {
                    None
                },
            })
            .collect();
        by_tag.sort_by(|a, b| {
            (b.pending + b.completed_in_window)
                .cmp(&(a.pending + a.completed_in_window))
                .then_with(|| b.pending.cmp(&a.pending))
                .then_with(|| a.tag.cmp(&b.tag))
        });
        by_tag.truncate(30);

        let mut procrastination_tasks: Vec<ProcrastinationTaskInfo> = proc_map
            .into_iter()
            .filter_map(|(task_id, (postpone_count, move_count, reopen_count, last_event_at))| {
                if postpone_count + move_count + reopen_count == 0 {
                    return None;
                }
                pending_by_id.remove(&task_id).map(|task| ProcrastinationTaskInfo {
                    task,
                    postpone_count,
                    move_count,
                    reopen_count,
                    last_event_at,
                })
            })
            .collect();
        procrastination_tasks.sort_by(|a, b| {
            let a_score = a.postpone_count * 3 + a.reopen_count * 2 + a.move_count;
            let b_score = b.postpone_count * 3 + b.reopen_count * 2 + b.move_count;
            b_score
                .cmp(&a_score)
                .then_with(|| b.last_event_at.cmp(&a.last_event_at))
                .then_with(|| a.task.id.cmp(&b.task.id))
        });
        procrastination_tasks.truncate(15);

        let daily_series: Vec<DailyTrend> = (0..window_days)
            .map(|offset| {
                let d = first_day + Duration::days(offset);
                DailyTrend {
                    date: d.format("%Y-%m-%d").to_string(),
                    created: daily_created[offset as usize],
                    completed: daily_completed[offset as usize],
                }
            })
            .collect();

        stale_tasks.sort_by(|a, b| {
            b.age_days
                .cmp(&a.age_days)
                .then_with(|| a.task.quadrant.cmp(&b.task.quadrant))
                .then_with(|| a.task.id.cmp(&b.task.id))
        });
        stale_tasks.truncate(20);
        {
            let conn = self.conn.lock().map_err(|e| e.to_string())?;
            planning::attach(&conn, stale_tasks.iter_mut().map(|s| &mut s.task)
                .chain(procrastination_tasks.iter_mut().map(|s| &mut s.task)))?;
        }

        Ok(AnalyticsSummary {
            generated_at: now,
            window_days,
            stale_days,
            created_in_window,
            completed_in_window,
            net_backlog_delta: created_in_window - completed_in_window,
            prev_created_in_window,
            prev_completed_in_window,
            avg_cycle_hours,
            median_cycle_hours,
            on_time_total,
            on_time_count,
            on_time_rate,
            current_streak_days,
            best_streak_days,
            weekday_completed,
            recurring_active_count,
            recurring_completed_in_window,
            deleted_count,
            postpone_events_in_window,
            q2_to_q1_escalations_in_window,
            reopen_events_in_window,
            by_quadrant,
            by_tag,
            daily_series,
            stale_tasks,
            procrastination_tasks,
        })
    }

    /// Return recent behavior events (postpones, quadrant moves, reopens) for a single task.
    pub fn get_task_events(&self, task_id: i64, limit: usize) -> Result<Vec<TaskEventRecord>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        Self::task_events_in(&conn, task_id, limit)
    }

    pub(crate) fn task_events_in(conn: &Connection, task_id: i64, limit: usize) -> Result<Vec<TaskEventRecord>, String> {
        let cap = limit.clamp(1, 200) as i64;
        let mut stmt = conn
            .prepare_cached(
                "SELECT id, task_id, kind, old_value, new_value, created_at
                 FROM task_events
                 WHERE task_id = ?1
                 ORDER BY created_at DESC, id DESC
                 LIMIT ?2",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(params![task_id, cap], |row| {
                Ok(TaskEventRecord {
                    id: row.get(0)?,
                    task_id: row.get(1)?,
                    kind: row.get(2)?,
                    old_value: row.get(3)?,
                    new_value: row.get(4)?,
                    created_at: row.get(5)?,
                })
            })
            .map_err(|e| e.to_string())?;
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())
    }

    /// Token-efficient condensed daily or weekly digest for Agent briefings and automation.
    pub fn get_digest(&self, period: &str, days_override: Option<i64>) -> Result<DigestSnapshot, String> {
        let norm_period = if period.trim().eq_ignore_ascii_case("weekly") {
            "weekly"
        } else {
            "daily"
        };
        let window_days = days_override
            .unwrap_or(if norm_period == "weekly" { 7 } else { 1 })
            .clamp(1, 365);

        let analytics = self.get_analytics(window_days, 7)?;
        let learning_full = self.get_learning_stats().unwrap_or(LearningStats {
            total_corrections: 0,
            importance_bias: 0.0,
            urgency_bias: 0.0,
            accuracy_rate: 1.0,
            recent_corrections: Vec::new(),
        });

        let to_brief = |t: &Task| DigestTaskBrief {
            id: t.id,
            display_id: t.display_id.clone(),
            title: t.title.clone(),
            quadrant: t.quadrant,
            due_at: t.due_at,
            recurrence: t.recurrence.clone(),
            tags: extract_tags(&t.title, &t.description),
        };

        let now = analytics.generated_at;
        let today = Local.timestamp_millis_opt(now).single().ok_or("无效日期")?.date_naive();
        let midnight = local_midnight_ms(today.succ_opt().ok_or("无效日期")?)?;
        let start = local_midnight_ms(today - Duration::days(window_days - 1))?;
        let (overdue, due_today, promote_candidates_count, cards, n_focus) = {
            let mut conn = self.conn.lock().map_err(|e| e.to_string())?;
            let tx = conn.transaction().map_err(|e| e.to_string())?;
            let (overdue, due_today, promote, focus, completed): (i64,i64,usize,String,String) = tx
                .query_row(include_str!("../../agent/digest.sql"), params![now, midnight, start],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)))
                .map_err(|e| e.to_string())?;
            let mut ids: Vec<i64> = serde_json::from_str(&focus).map_err(|e|e.to_string())?;
            let n = ids.len();
            ids.extend(serde_json::from_str::<Vec<i64>>(&completed).map_err(|e|e.to_string())?);
            (overdue, due_today, promote, Self::tasks_by_ids_in(&tx, &ids)?, n)
        };
        let focus_top = cards.iter().take(n_focus).map(to_brief).collect();
        let completed_highlights = cards.iter().skip(n_focus).map(to_brief).collect();

        let total_pending: i64 = analytics.by_quadrant.values().map(|q| q.pending).sum();
        let summary = DigestSummaryMetrics {
            pending: total_pending,
            overdue,
            due_today,
            created_in_window: analytics.created_in_window,
            completed_in_window: analytics.completed_in_window,
            prev_completed_in_window: analytics.prev_completed_in_window,
            net_backlog_delta: analytics.net_backlog_delta,
            on_time_rate: analytics.on_time_rate,
            current_streak_days: analytics.current_streak_days,
            postpone_events_in_window: analytics.postpone_events_in_window,
            q2_to_q1_escalations_in_window: analytics.q2_to_q1_escalations_in_window,
        };

        let risk_watch = DigestRiskWatch {
            stale_top: analytics.stale_tasks.into_iter().take(5).collect(),
            procrastination_top: analytics.procrastination_tasks.into_iter().take(5).collect(),
            promote_candidates_count,
        };

        let top_tags = analytics.by_tag.into_iter().take(8).collect();
        let learning = AgentLearningSummary {
            total_corrections: learning_full.total_corrections,
            accuracy_rate: learning_full.accuracy_rate,
            importance_bias: learning_full.importance_bias,
            urgency_bias: learning_full.urgency_bias,
        };

        Ok(DigestSnapshot {
            generated_at: analytics.generated_at,
            period: norm_period.to_string(),
            window_days,
            summary,
            focus_top,
            completed_highlights,
            risk_watch,
            top_tags,
            learning,
        })
    }

    /// Atomically execute up to 100 mixed Agent mutations in a single SQLite transaction.
    pub fn execute_batch_ops(&self, ops: &[AgentBatchOp]) -> Result<AgentBatchResult, String> {
        self.commit_batch(ops, None, None)
    }

    pub fn commit_batch(
        &self,
        ops: &[AgentBatchOp],
        expected: Option<&Preconditions>,
        key: Option<&str>,
    ) -> Result<AgentBatchResult, String> {
        let mut conn = self.conn.lock().map_err(|e| e.to_string())?;
        let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
            .map_err(|e| e.to_string())?;
        let result = self.commit_in(&tx, ops, expected, key)?;
        tx.commit().map_err(|e| e.to_string())?;
        Ok(result)
    }

    // Also used by popup decisions, whose local summary must commit with the tasks.
    pub(crate) fn commit_in(&self, tx:&Connection, ops:&[AgentBatchOp],
        expected:Option<&Preconditions>, key:Option<&str>) -> Result<AgentBatchResult,String> {
        // Acquire the SQLite write lock before checking for a receipt. A retry
        // must win over stale versions caused by its own earlier commit.
        let receipt = key.map(|k| (k, batch_guard::fingerprint(ops)));
        if let Some((key, request)) = &receipt {
            if let Some(result) = batch_guard::lookup(&tx, key, request)? {
                return Ok(result);
            }
        }
        let projected_at = if let Some(expected) = expected {
            expected.verify(tx, batch_guard::preconditions(tx, ops)?)?
        } else { None };
        let device = self.device_id_with_conn(&tx)?;
        self.reseed_stamp(&tx)?;
        let result = Self::stage_ops(&tx, device, ops, |now| projected_at.unwrap_or(now), |now| self.next_stamp(now))?;
        if let Some((key, request)) = receipt {
            batch_guard::remember(tx, key, &request, &result)?;
        }
        Ok(result)
    }

    /// Run the very same writes and validation, then roll back before returning.
    pub fn preview_batch_ops(&self, ops: &[AgentBatchOp]) -> Result<planning::Preview, String> {
        self.preview_page(ops, None)
    }

    pub fn preview_page(&self, ops: &[AgentBatchOp], cursor: Option<&str>) -> Result<planning::Preview, String> {
        let mut conn = self.conn.lock().map_err(|e| e.to_string())?;
        let tx = conn.transaction().map_err(|e| e.to_string())?;
        Self::preview_in(&tx, ops, cursor, self.last_stamp.load(Ordering::SeqCst), None)
    }

    pub(crate) fn preview_agent_page(&self, ops: &[AgentBatchOp], cursor: Option<&str>) -> Result<planning::Preview, String> {
        let mut conn = self.conn.lock().map_err(|e| e.to_string())?;
        let tx = conn.transaction().map_err(|e|e.to_string())?;
        let policy = crate::agent::access::Policy::load(&tx)?;
        Self::preview_in(&tx, ops, cursor, self.last_stamp.load(Ordering::SeqCst), Some(&policy))
    }

    fn preview_in(tx: &Connection, ops: &[AgentBatchOp], cursor: Option<&str>, mut stamp: i64,
        access: Option<&crate::agent::access::Policy>) -> Result<planning::Preview, String> {
        if let Some(policy) = access { policy.ops(tx, ops, true)?; }
        let preconditions = batch_guard::preconditions(tx, ops)?;
        let mut page = batch_guard::PreviewPage::new(&tx, &preconditions, cursor, false)?;
        // A pure score patch cannot affect other plans. Keep the full
        // comparison for any operation which might alter relationships.
        let only = match ops {
            [op] if op.action == "update" && op.priority.is_some() && op.done.is_none()
                && op.workspace.status.is_none() && op.workspace.archived.is_none()
                && op.workspace.group_id.is_none() && op.workspace.origin_id.is_none()
                && op.workspace.target_id.is_none() && op.workspace.note.is_none()
                && op.title.is_none() && op.description.is_none() && op.tags.is_none()
                && op.quadrant.is_none() && op.importance_score.is_none() && op.urgency_score.is_none()
                && op.recurrence.is_none() && op.due_at.is_none() && !op.links.changed()
                && op.links.alias.is_none() => op.id,
            _ => None,
        };
        let before = preview_tasks(&tx,only)?;
        // Rollback covers SQLite, but the real writer's monotonic clock is
        // in memory. Repeated simulations must not advance it.
        let result = Self::stage_ops(&tx, "preview", ops, |_| page.recurrence_time(), |now| {
            stamp = now.max(stamp.saturating_add(1));
            stamp
        })?;
        if let Some(policy) = access { policy.result(tx, &result)?; }
        let after = preview_tasks(tx,only)?;
        planning::preview_changes(before, after, result, preconditions, page)
    }

    fn stage_ops(
        tx: &Connection,
        device: &str,
        ops: &[AgentBatchOp],
        mut recurrence_time: impl FnMut(i64) -> i64,
        mut stamp: impl FnMut(i64) -> i64,
    ) -> Result<AgentBatchResult, String> {
        if ops.is_empty() {
            return Err("ops 不能为空".into());
        }
        if ops.len() > 100 {
            return Err("单次批量操作不能超过 100 条".into());
        }

        let mut created_ids: Vec<i64> = Vec::new();
        let mut updated_ids: Vec<i64> = Vec::new();
        let mut deleted_ids: Vec<i64> = Vec::new();
        let mut restored_ids: Vec<i64> = Vec::new();
        let mut spawned_tasks: Vec<Task> = Vec::new();
        let mut refs = HashMap::new();

        let mut created_group_ids = Vec::new();
        // A historical parent can also name a descendant as a prerequisite.
        // Resolve only these forward dependencies after all IDs are available.
        let create_only = ops.iter().all(|op| matches!(op.action.as_str(), "create" | "create_group"));
        let mut deferred_deps = Vec::new();
        for op in ops {
            if let Some(version) = op.workspace.expected_updated_at {
                let current: Option<i64> = tx.query_row("SELECT updated_at FROM tasks WHERE id=? AND deleted_at IS NULL",
                    [op.id.or(op.task_id)], |r|r.get(0)).optional().map_err(|e| e.to_string())?;
                if current != Some(version) { return Err("任务已变化，请刷新后重新预演".into()); }
            }
        }
        for (idx, op) in ops.iter().enumerate() {
            let action = op.action.trim().to_ascii_lowercase();
            if action != "create" && op.links.alias.is_some() {
                return Err("只有 create 操作可以声明 ref".into());
            }
            if matches!(action.as_str(), "delete" | "restore") && op.links.changed() {
                return Err("删除或恢复时不能同时设置任务关系，请单独使用 update".into());
            }
            let target_id = op.id.or(op.task_id);
            let wall_now = Utc::now().timestamp_millis();

            let patch = &op.workspace;
            if patch.origin_id.is_some() && action != "create" { return Err("仅创建任务时可指定来源".into()); }
            if patch.note.is_some() && action != "add_note" { return Err("请用 add_note 添加备注".into()); }
            match action.as_str() {
                "create_group" => {
                    if !created_group_ids.is_empty() { return Err("每批最多新建一个任务组".into()); }
                    created_group_ids.push(workspace::create_group(tx,op.title.as_deref().unwrap_or(""),
                        op.description.as_deref().unwrap_or(""),stamp(wall_now),device)?);
                }
                "archive_group" => workspace::archive_group(tx,patch.group_id.as_ref().and_then(|g|g.as_deref()).ok_or("缺少 group_id")?,
                    patch.archived.unwrap_or(true),stamp(wall_now),device)?,
                "add_note" => {
                    let id = target_id.ok_or("缺少任务 id")?;
                    let note = patch.note.as_ref().ok_or("缺少 note")?;
                    workspace::add_note(tx,id,note,"agent",stamp(wall_now),device)?;
                    updated_ids.push(id);
                }
                "create" => {
                    let raw_title = op
                        .title
                        .as_deref()
                        .unwrap_or("")
                        .trim();
                    if raw_title.is_empty() {
                        return Err(format!("第 {} 项 create 缺少 title", idx + 1));
                    }
                    let desc = op.description.as_deref().unwrap_or("");
                    let final_title = match op.tags.as_deref() {
                        Some(tags) if !tags.is_empty() => append_tags_to_title(raw_title, desc, tags),
                        _ => raw_title.to_string(),
                    };
                    let (quadrant, importance, urgency, priority) = agent_task_scores(
                        op.quadrant, op.priority, op.importance_score, op.urgency_score,
                    );
                    let due_at = op.due_at.flatten();
                    let rec_raw = op.recurrence.as_ref().and_then(|o| o.as_deref());
                    validate_text(&final_title, desc)?;
                    validate_quadrant(quadrant)?;
                    validate_priority(priority)?;
                    validate_due(due_at)?;
                    let recurrence = normalize_recurrence(rec_raw)?;

                    let now = stamp(wall_now);
                    let uid = uuid::Uuid::new_v4().to_string();
                    tx.execute(
                        "INSERT INTO tasks
                            (title, description, quadrant, priority, importance_score, urgency_score,
                             done, created_at, uid, updated_at, updated_by, due_at, recurrence)
                         VALUES (?1, ?2, ?3, ?4, ?5, ?6, 0, ?7, ?8, ?9, ?10, ?11, ?12)",
                        params![
                            final_title,
                            desc,
                            quadrant,
                            priority,
                            importance,
                            urgency,
                            now,
                            uid,
                            now,
                            device,
                            due_at,
                            recurrence
                        ],
                    )
                    .map_err(|e| e.to_string())?;
                    let id = tx.last_insert_rowid();
                    let forward = create_only && patch.origin_id.is_some()
                        && op.links.depends_on_ids.iter().flatten().any(|dep| {
                            matches!(dep, TaskRef::Alias(name)
                                if name.strip_prefix('@').is_some_and(|key| !refs.contains_key(key)))
                        });
                    if forward {
                        let mut immediate = op.links.clone();
                        let later = TaskLinkPatch {
                            depends_on_ids: immediate.depends_on_ids.take(),
                            ..Default::default()
                        };
                        deferred_deps.push((id, now, later));
                        immediate.write(tx, id, &refs, now, device)?;
                    } else {
                        op.links.write(tx, id, &refs, now, device)?;
                    }
                    op.links.register(&mut refs, id)?;
                    let status = workspace::status("pending",patch.status.as_deref(),Some(false))?;
                    if status != "pending" {
                        tx.execute("UPDATE tasks SET status=? WHERE id=?",params![status,id]).map_err(|e|e.to_string())?;
                    }
                    workspace::apply_fields(tx,id,patch,status,created_group_ids.last().map(String::as_str),now,device)?;
                    created_ids.push(id);
                }
                "update" | "move" | "complete" | "set_status" | "move_to_group" => {
                    if action == "set_status" && patch.status.is_none() { return Err("缺少 status".into()); }
                    if action == "move_to_group" && patch.group_id.is_none() { return Err("缺少 group_id".into()); }
                    let id = target_id
                        .ok_or_else(|| format!("第 {} 项 {action} 缺少 id", idx + 1))?;
                    let existing: (
                        String,
                        String,
                        i64,
                        f64,
                        f64,
                        f64,
                        i64,
                        String,
                        Option<i64>,
                        Option<String>,
                        String,
                    ) = tx
                        .query_row(
                            "SELECT title, description, quadrant, priority, importance_score, urgency_score,
                                    done, uid, due_at, recurrence, status
                             FROM tasks WHERE id = ?1 AND deleted_at IS NULL",
                            params![id],
                            |r| {
                                Ok((
                                    r.get(0)?,
                                    r.get(1)?,
                                    r.get(2)?,
                                    r.get(3)?,
                                    r.get(4)?,
                                    r.get(5)?,
                                    r.get(6)?,
                                    r.get(7)?,
                                    r.get(8)?,
                                    r.get(9)?,
                                    r.get(10)?,
                                ))
                            },
                        )
                        .optional()
                        .map_err(|e| e.to_string())?
                        .ok_or_else(|| format!("第 {} 项任务 #{id} 不存在或已被删除", idx + 1))?;

                    let base_title = op.title.as_deref().map(str::trim).filter(|s| !s.is_empty()).unwrap_or(&existing.0);
                    let new_desc = op.description.as_deref().unwrap_or(&existing.1);
                    let new_title = match op.tags.as_deref() {
                        Some(tags) if !tags.is_empty() => append_tags_to_title(base_title, new_desc, tags),
                        _ => base_title.to_string(),
                    };
                    let new_q = op.quadrant.unwrap_or(existing.2);
                    let new_p = op.priority.unwrap_or(existing.3);
                    let new_due = op.due_at.unwrap_or(existing.8);
                    let new_rec = match &op.recurrence {
                        Some(opt) => normalize_recurrence(opt.as_deref())?,
                        None => existing.9.clone(),
                    };

                    validate_text(&new_title, new_desc)?;
                    validate_quadrant(new_q)?;
                    validate_priority(new_p)?;
                    validate_due(new_due)?;

                    let now = stamp(wall_now);
                    let needs_fields = new_title != existing.0
                        || new_desc != existing.1
                        || new_q != existing.2
                        || (new_p - existing.3).abs() > f64::EPSILON
                        || new_due != existing.8
                        || new_rec != existing.9;
                    if needs_fields {
                        tx.execute(
                            "UPDATE tasks
                             SET title = ?1, description = ?2, quadrant = ?3, priority = ?4, due_at = ?5,
                                 recurrence = ?6, updated_at = ?7, updated_by = ?8
                             WHERE id = ?9 AND deleted_at IS NULL",
                            params![new_title, new_desc, new_q, new_p, new_due, new_rec, now, device, id],
                        )
                        .map_err(|e| e.to_string())?;
                        if existing.2 != new_q {
                            let old_s = existing.2.to_string();
                            let new_s = new_q.to_string();
                            let _ = record_task_event(tx, id, "quadrant_moved", Some(&old_s), Some(&new_s), now);
                        }
                        if let (Some(prev_due), Some(next_due)) = (existing.8, new_due) {
                            if next_due > prev_due {
                                let old_s = prev_due.to_string();
                                let new_s = next_due.to_string();
                                let _ = record_task_event(tx, id, "due_postponed", Some(&old_s), Some(&new_s), now);
                            }
                        }
                    }

                    op.links.write(tx, id, &refs, now, device)?;
                    let target_done = if action == "complete" {
                        Some(op.done.unwrap_or(true))
                    } else {
                        op.done
                    };
                    let next = workspace::status(&existing.10,patch.status.as_deref(),target_done)?;
                    let changing = next != existing.10;
                    let mut fields = patch.clone();
                    if changing { fields.status = Some(next.to_string()); }
                    workspace::apply_fields(tx,id,&fields,next,created_group_ids.last().map(String::as_str),now,device)?;
                    if changing {
                            let cur_done = existing.6 != 0;
                            let done_flag = next == "done";
                            let done_stamp = stamp(wall_now);
                            let completed_at = done_flag.then_some(done_stamp);
                            tx.execute(
                                "UPDATE tasks SET done=?, completed_at=?, updated_at=?, updated_by=?, status=? WHERE id=?",
                                params![done_flag,completed_at,done_stamp,device,next,id],
                            ).map_err(|e|e.to_string())?;
                            record_task_event(tx,id,"status_changed",Some(&existing.10),Some(next),done_stamp)?;
                            if cur_done && !done_flag {
                                let _ = record_task_event(tx, id, "reopened", Some("1"), Some("0"), done_stamp);
                            } else if !cur_done && done_flag {
                                if let Ok(Some(rec)) = normalize_recurrence(new_rec.as_deref()) {
                                    if let Some(next_due_at) = next_recurrence_due_at(new_due, &rec, recurrence_time(wall_now)) {
                                        let next_uid = deterministic_recurrence_uid(&existing.7, next_due_at);
                                        let exists: Option<i64> = tx
                                            .query_row(
                                                "SELECT 1 FROM tasks WHERE uid = ?1 LIMIT 1",
                                                params![next_uid],
                                                |r| r.get(0),
                                            )
                                            .optional()
                                            .map_err(|e| e.to_string())?;
                                        if exists.is_none() {
                                            let next_stamp = stamp(wall_now);
                                            tx.execute(
                                                "INSERT INTO tasks
                                                    (title, description, quadrant, priority, importance_score, urgency_score,
                                                     done, created_at, uid, updated_at, updated_by, due_at, recurrence)
                                                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, 0, ?7, ?8, ?9, ?10, ?11, ?12)",
                                                params![
                                                    new_title,
                                                    new_desc,
                                                    new_q,
                                                    new_p,
                                                    existing.4,
                                                    existing.5,
                                                    next_stamp,
                                                    next_uid,
                                                    next_stamp,
                                                    device,
                                                    Some(next_due_at),
                                                    Some(rec.clone())
                                                ],
                                            )
                                            .map_err(|e| e.to_string())?;
                                            let next_id = tx.last_insert_rowid();
                                            spawned_tasks.push(Task {
                                                status:"pending".into(), group_id:None, note_count:0, archived_at:None,
                                                group_archived_at:None, updated_at:next_stamp,origin_id:None, has_origin:false,
                                                plan: None,
                                                id: next_id,
                                                display_id: next_id.to_string(),
                                                title: new_title,
                                                description: new_desc.to_string(),
                                                quadrant: new_q,
                                                priority: new_p,
                                                importance_score: existing.4,
                                                urgency_score: existing.5,
                                                done: false,
                                                created_at: next_stamp,
                                                completed_at: None,
                                                due_at: Some(next_due_at),
                                                recurrence: Some(rec),
                                            });
                                        }
                                    }
                                }
                            }
                    }

                    updated_ids.push(id);
                }
                "delete" => {
                    let id = target_id
                        .ok_or_else(|| format!("第 {} 项 delete 缺少 id", idx + 1))?;
                    let now = stamp(wall_now);
                    let changed = tx
                        .execute(
                            "UPDATE tasks SET deleted_at = ?1, updated_at = ?1, updated_by = ?2
                             WHERE id = ?3 AND deleted_at IS NULL",
                            params![now, device, id],
                        )
                        .map_err(|e| e.to_string())?;
                    if changed == 0 {
                        return Err(format!("第 {} 项任务 #{id} 不存在或已被删除", idx + 1));
                    }
                    deleted_ids.push(id);
                }
                "restore" => {
                    let id = target_id
                        .ok_or_else(|| format!("第 {} 项 restore 缺少 id", idx + 1))?;
                    let now = stamp(wall_now);
                    let changed = tx
                        .execute(
                            "UPDATE tasks SET deleted_at = NULL, updated_at = ?1, updated_by = ?2
                             WHERE id = ?3 AND deleted_at IS NOT NULL",
                            params![now, device, id],
                        )
                        .map_err(|e| e.to_string())?;
                    if changed == 0 {
                        return Err(format!("第 {} 项任务 #{id} 不在回收站中", idx + 1));
                    }
                    restored_ids.push(id);
                }
                other => {
                    return Err(format!("第 {} 项不支持的操作类型: {other}", idx + 1));
                }
            }
        }

        for (id, now, links) in deferred_deps {
            links.write(tx, id, &refs, now, device)?;
        }
        if ops.iter().any(|op| op.links.changed()) {
            planning::validate_batch(tx, &refs)?;
        }
        Ok(AgentBatchResult {
            ok: true,
            applied: ops.len(),
            created_ids,
            updated_ids,
            deleted_ids,
            restored_ids,
            spawned_tasks,
            created_group_ids,
        })
    }

    pub fn device_id(&self) -> Result<String, String> {
        if let Some(id) = self.device_id_cache.get() {
            return Ok(id.clone());
        }
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        self.device_id_with_conn(&conn).map(str::to_string)
    }

    pub fn sync_port(&self) -> Result<u16, String> {
        match self.get_setting("sync_port")? {
            Some(value) => parse_sync_port(&value),
            None => Ok(47321),
        }
    }

    /// An empty `secret` keeps the saved one, so the settings page can save a new port (or
    /// start listening) without the user having to type the shared secret again. The secret
    /// itself is never sent to the UI unasked.
    pub fn save_sync_config(&self, secret: &str, port: u16) -> Result<(), String> {
        let secret = secret.trim();
        if !(1024..=65535).contains(&port) {
            return Err("端口需要在 1024 到 65535 之间".into());
        }
        if secret.is_empty() {
            self.require_sync_secret()?;
            return self.set_setting("sync_port", &port.to_string());
        }
        if secret.len() < 8 || secret.len() > 128 {
            return Err("同步密钥需要 8 到 128 位".into());
        }
        if !secret.bytes().all(|byte| (0x21..=0x7e).contains(&byte)) {
            return Err("同步密钥只能使用英文字母、数字和符号".into());
        }
        self.set_setting("sync_secret", secret)?;
        self.set_setting("sync_port", &port.to_string())
    }

    pub fn require_sync_secret(&self) -> Result<String, String> {
        let secret = self.get_setting("sync_secret")?.unwrap_or_default();
        if secret.len() < 8 || secret.len() > 128 {
            return Err("请先在两端设置相同的同步密钥（8-128 位）".into());
        }
        Ok(secret)
    }

    /// Whether a usable sync secret is saved, without handing the value out.
    pub fn sync_secret_configured(&self) -> Result<bool, String> {
        Ok(self.require_sync_secret().is_ok())
    }

    // ---- AI config that travels with sync ----
    //
    // 换设备时不必重新填 Key：AI 配置随同步载荷一起走（默认开启）。
    // 密钥是明文，会落在 WebDAV 文件里，因此可以在设置里关掉。

    pub fn sync_ai_key_enabled(&self) -> Result<bool, String> {
        Ok(self.get_setting("sync_ai_key")?.as_deref() != Some("0"))
    }

    pub fn set_sync_ai_key(&self, enabled: bool) -> Result<(), String> {
        self.set_setting("sync_ai_key", if enabled { "1" } else { "0" })
    }

    /// (provider, base_url, model, saved_at) —— 本机当前的 AI 配置。
    pub fn ai_config_snapshot(&self) -> Result<(String, String, String, i64), String> {
        let settings = self.get_all_settings()?;
        Ok(ai_config_snapshot_from_map(&settings))
    }

    /// 记下「AI 配置是什么时候在这台设备上保存的」，同步时用来比较新旧。
    pub fn mark_ai_saved(&self) -> Result<(), String> {
        self.set_setting("ai_saved_at", &Utc::now().timestamp_millis().to_string())
    }

    /// 用同步过来的 AI 配置覆盖本机：只有对端更新（`saved_at` 更大）才生效。
    /// 本机已保存任意 key 或有效配置且 `remote.saved_at <= local_saved` 时绝不覆盖。
    /// 返回是否真的改了本机配置。
    pub fn adopt_remote_ai(&self, remote: &SyncAiSettings) -> Result<bool, String> {
        let settings = self.get_all_settings()?;
        let (_local_provider, local_base, local_model, local_saved) =
            ai_config_snapshot_from_map(&settings);
        let local_has_any_key = has_secret_setting_in_map(&settings, "api_key")
            || has_secret_setting_in_map(&settings, "openai_api_key")
            || has_secret_setting_in_map(&settings, "anthropic_api_key");
        let has_local = local_saved > 0
            || local_has_any_key
            || !local_base.trim().is_empty()
            || !local_model.trim().is_empty();
        if has_local && remote.saved_at <= local_saved {
            return Ok(false);
        }
        let remote_provider = remote.provider.trim();
        if remote_provider.is_empty() && remote.api_key.is_none() {
            return Ok(false);
        }
        let remote_base_url = remote.base_url.trim();
        let remote_model = remote.model.trim();
        let remote_capabilities = remote.capabilities.trim();

        let mut updates: Vec<(String, String)> = Vec::with_capacity(7);
        if !remote_provider.is_empty() {
            updates.push(("ai_provider".into(), remote_provider.into()));
        }
        if !remote_base_url.is_empty() || !remote_provider.is_empty() {
            updates.push(("ai_base_url".into(), remote_base_url.into()));
        }
        if !remote_model.is_empty() || !remote_provider.is_empty() {
            updates.push(("ai_model".into(), remote_model.into()));
        }
        if !remote_capabilities.is_empty() || !remote_provider.is_empty() {
            updates.push(("ai_capabilities".into(), remote_capabilities.into()));
        }
        let target_provider = if !remote_provider.is_empty() {
            remote_provider.to_string()
        } else {
            let mut merged = settings;
            for (k, v) in &updates {
                merged.insert(k.clone(), v.clone());
            }
            ai_config_snapshot_from_map(&merged).0
        };
        let normalized_provider = match target_provider.to_lowercase().as_str() {
            "openai" | "openai-compatible" | "openai_compatible" | "ollama" | "deepseek"
            | "vllm" | "local" | "custom" => Some("openai"),
            "anthropic" | "claude" => Some("anthropic"),
            "jevai" | "typesafe" | "systemone" => Some("jevai"),
            _ => None,
        };
        if let Some(provider) = normalized_provider {
            if !remote_base_url.is_empty() || !remote_provider.is_empty() {
                updates.push((
                    format!("ai_profile_{provider}_base_url"),
                    remote_base_url.into(),
                ));
            }
            if !remote_model.is_empty() || !remote_provider.is_empty() {
                updates.push((
                    format!("ai_profile_{provider}_model"),
                    remote_model.into(),
                ));
            }
        }
        if remote.saved_at > 0 {
            updates.push(("ai_saved_at".into(), remote.saved_at.to_string()));
        }
        let pairs: Vec<(&str, &str)> = updates
            .iter()
            .map(|(k, v)| (k.as_str(), v.as_str()))
            .collect();
        self.set_settings_batch(&pairs)?;
        Ok(true)
    }

    pub fn sync_snapshot(&self) -> Result<Vec<SyncTask>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        sync_tasks(&conn)
    }

    /// Read the versions used by a conditional GET without loading the board.
    pub fn webdav_version(&self) -> Result<(i64, i64), String> {
        let mut conn = self.conn.lock().map_err(|e| e.to_string())?;
        let tx = conn.transaction().map_err(|e| e.to_string())?;
        Ok((watermark_of(&tx)?, webdav_revision(&tx)?))
    }

    /// Tasks, tombstones, groups, notes and the cursor must describe the same
    /// SQLite snapshot, even when the standalone Agent writes on another connection.
    pub fn webdav_snapshot(&self, ai: SyncAiSettings) -> Result<(SyncEnvelope, i64), String> {
        let device_id = self.device_id()?;
        let mut conn = self.conn.lock().map_err(|e| e.to_string())?;
        let tx = conn.transaction().map_err(|e| e.to_string())?;
        let envelope = SyncEnvelope {
            device_id,
            tasks: sync_tasks(&tx)?,
            workspace: workspace::snapshot(&tx, 0, false)?,
            schema: SYNC_SCHEMA,
            ai: Some(ai),
            watermark: watermark_of(&tx)?,
            since: None,
            full: true,
            delta_supported: true,
        };
        Ok((envelope, webdav_revision(&tx)?))
    }

    /// Incremental sync slice: every task (including tombstones) with `updated_at > since`.
    pub fn sync_snapshot_since(&self, since: i64) -> Result<Vec<SyncTask>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        sync_tasks_since(&conn, since)
    }

    pub fn sync_workspace(&self, since:i64) -> Result<WorkspaceData,String> {
        let conn = self.conn.lock().map_err(|e|e.to_string())?;
        workspace::snapshot(&conn,since,false)
    }

    pub fn groups(&self) -> Result<Vec<TaskGroup>,String> {
        let conn = self.conn.lock().map_err(|e|e.to_string())?;
        workspace::groups(&conn,0)
    }

    pub fn notes(&self,id:i64,reusable:bool,limit:i64,offset:i64) -> Result<Vec<TaskComment>,String> {
        let conn = self.conn.lock().map_err(|e|e.to_string())?;
        workspace::notes(&conn,id,reusable,limit,offset)
    }

    pub fn reference_notes(&self,limit:i64,offset:i64)->Result<Vec<serde_json::Value>,String>{
        let conn=self.conn.lock().map_err(|e|e.to_string())?;
        let mut stmt=conn.prepare_cached(include_str!("../../agent/reusable-notes.sql")).map_err(|e|e.to_string())?;
        let rows=stmt.query_map(params![limit,offset],|r| Ok(serde_json::json!({
            "task_id":r.get::<_,i64>(0)?,"body":r.get::<_,String>(1)?,"reusable":true
        }))).map_err(|e|e.to_string())?;
        rows.collect::<Result<_,_>>().map_err(|e|e.to_string())
    }

    pub fn save_note(&self,id:i64,edit:Option<(String,i64,String)>,note:Option<NoteInput>)->Result<(),String>{
        let mut conn = self.conn.lock().map_err(|e|e.to_string())?;
        let tx = conn.transaction().map_err(|e|e.to_string())?;
        self.reseed_stamp(&tx)?;
        let stamp = self.next_stamp(Utc::now().timestamp_millis());
        let device = self.device_id_with_conn(&tx)?;
        match edit {
            Some((uid,version,by))=>workspace::edit_note(&tx,id,&uid,version,&by,note.as_ref(),stamp,device)?,
            None=>workspace::add_note(&tx,id,note.as_ref().ok_or("缺少备注")?,"user",stamp,device)?,
        }
        tx.commit().map_err(|e|e.to_string())
    }

    pub fn sync_watermark(&self) -> Result<i64, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        watermark_of(&conn)
    }

    pub fn sync_generation(&self) -> u64 {
        self.generation()
    }

    pub fn tombstone_pruned_before(&self) -> Result<i64, String> {
        Ok(self
            .get_setting("tombstone_pruned_before")?
            .and_then(|v| v.parse::<i64>().ok())
            .unwrap_or(0))
    }

    pub fn get_peer_cursor(&self, peer_device_id: &str) -> Result<Option<SyncPeerCursor>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare_cached(
                "SELECT device_id, last_local_watermark, last_remote_watermark,
                        last_local_generation, last_sync_at
                 FROM sync_peers WHERE device_id = ?1",
            )
            .map_err(|e| e.to_string())?;
        stmt.query_row(params![peer_device_id], |row| {
            Ok(SyncPeerCursor {
                device_id: row.get(0)?,
                last_local_watermark: row.get(1)?,
                last_remote_watermark: row.get(2)?,
                last_local_generation: row.get::<_, i64>(3)?.max(0) as u64,
                last_sync_at: row.get(4)?,
            })
        })
        .optional()
        .map_err(|e| e.to_string())
    }

    pub fn save_peer_cursor(&self, cursor: &SyncPeerCursor) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare_cached(
                "INSERT INTO sync_peers
                    (device_id, last_local_watermark, last_remote_watermark,
                     last_local_generation, last_sync_at)
                 VALUES (?1, ?2, ?3, ?4, ?5)
                 ON CONFLICT(device_id) DO UPDATE SET
                    last_local_watermark = excluded.last_local_watermark,
                    last_remote_watermark = excluded.last_remote_watermark,
                    last_local_generation = excluded.last_local_generation,
                    last_sync_at = excluded.last_sync_at",
            )
            .map_err(|e| e.to_string())?;
        stmt.execute(params![
            cursor.device_id,
            cursor.last_local_watermark,
            cursor.last_remote_watermark,
            cursor.last_local_generation as i64,
            cursor.last_sync_at
        ])
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    /// `remote_schema` < 1 means the peer predates due dates and sends none, so an
    /// update from it must not clear the local `due_at`.
    /// `remote_schema` < 2 means the peer predates recurring tasks, so it must not
    /// clear the local `recurrence`.
    /// Schema 3 treats missing links as an explicit clear. A legacy peer
    /// omitting that field preserves local links.
    ///
    /// The payload is merged in slices: a long history (thousands of tombstones) used to be
    /// rejected outright, which left two devices unable to sync at all, and one transaction
    /// over every row would hold the write lock for the whole merge.
    pub fn merge_remote(&self, incoming: &[SyncTask], remote_schema: u32) -> Result<usize, String> {
        self.merge_workspace(incoming,remote_schema,&WorkspaceData::default())
    }

    pub fn merge_workspace(&self,incoming:&[SyncTask],remote_schema:u32,workspace:&WorkspaceData)->Result<usize,String>{
        /// Must stay above the row count of any realistic history; the real size guard is
        /// the sync payload limit in the HTTP layer.
        const MAX_INCOMING: usize = 200_000;
        /// Rows per transaction.
        const MERGE_CHUNK: usize = 2_000;

        let keep_local_due = remote_schema < 1;
        let keep_local_recurrence = remote_schema < 2;
        if incoming.len() > MAX_INCOMING {
            return Err(format!("一次同步的任务不能超过 {MAX_INCOMING} 条"));
        }
        for task in incoming {
            validate_sync_task(task)?;
        }
        let incoming = newest_by_uid(incoming);
        let mut applied = 0usize;
        // A graph rewrite may move an edge across chunk boundaries. Validate it
        // as a unit so a cycle cannot leave half the incoming links committed.
        let has_workspace = !workspace.comments.is_empty() || !workspace.groups.is_empty();
        let chunk_size = if has_workspace || incoming.iter().any(|t| t.links.is_some()) {
            incoming.len().max(1)
        } else { MERGE_CHUNK };
        // Notes can arrive without any task edits. Use a single transaction
        // whenever a payload includes workspace entities.
        let empty = (has_workspace && incoming.is_empty()).then_some(&incoming[..]);
        for chunk in incoming.chunks(chunk_size).chain(empty) {
            // Release the mutex between transactions so foreground task commands can run.
            let mut conn = self.conn.lock().map_err(|e| e.to_string())?;
            let tx = conn.transaction().map_err(|e| e.to_string())?;
            let before = applied;
            if has_workspace { applied += workspace::merge(&tx,workspace)?; }
            // Only winning changes can reserve numbers. Reserve them all before
            // allocating fallbacks so a collision cannot displace a later sibling.
            let mut changes = Vec::with_capacity(chunk.len());
            for &remote in chunk {
                let local = tx
                    .prepare_cached("SELECT updated_at, updated_by FROM tasks WHERE uid = ?1")
                    .map_err(|e| e.to_string())?
                    .query_row(
                        params![remote.uid],
                        |row| Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?)),
                    )
                    .optional()
                    .map_err(|e| e.to_string())?;
                if local.as_ref().is_some_and(|(at, by)|
                    (remote.updated_at, remote.updated_by.as_str()) <= (*at, by.as_str())) {
                    continue;
                }
                reserve_child_slot(
                    &tx,
                    remote.links.as_ref(),
                    &remote.uid,
                    remote.workspace.child_slot,
                )?;
                changes.push((remote, local.is_none()));
            }
            for (remote, is_new) in changes {
                let normalized_rec = normalize_recurrence(remote.recurrence.as_deref())?;
                if is_new {
                    tx.prepare_cached(
                        "INSERT INTO tasks
                            (title, description, quadrant, priority, importance_score, urgency_score,
                             done, created_at, completed_at, uid, updated_at, updated_by, deleted_at, due_at, recurrence, links)
                         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16)"
                    ).map_err(|e| e.to_string())?.execute(
                        params![
                            remote.title, remote.description, remote.quadrant, remote.priority,
                            remote.importance_score, remote.urgency_score, remote.done as i64,
                            remote.created_at, remote.completed_at, remote.uid, remote.updated_at,
                            remote.updated_by, remote.deleted_at, remote.due_at, normalized_rec,
                            planning::encode(remote.links.as_ref())?
                        ],
                    )
                    .map_err(|e| e.to_string())?;
                } else {
                    tx.prepare_cached(
                        "UPDATE tasks
                         SET title = ?1, description = ?2, quadrant = ?3, priority = ?4,
                             importance_score = ?5, urgency_score = ?6, done = ?7,
                             created_at = ?8, completed_at = ?9, updated_at = ?10,
                             updated_by = ?11, deleted_at = ?12,
                             due_at = CASE WHEN ?14 THEN due_at ELSE ?15 END,
                             recurrence = CASE WHEN ?16 THEN recurrence ELSE ?17 END,
                             links = CASE WHEN ?18 THEN links ELSE ?19 END
                         WHERE uid = ?13"
                    ).map_err(|e| e.to_string())?.execute(
                        params![
                            remote.title, remote.description, remote.quadrant, remote.priority,
                            remote.importance_score, remote.urgency_score, remote.done as i64,
                            remote.created_at, remote.completed_at, remote.updated_at,
                            remote.updated_by, remote.deleted_at, remote.uid,
                            keep_local_due, remote.due_at, keep_local_recurrence, normalized_rec,
                            remote_schema < 3 && remote.links.is_none(), planning::encode(remote.links.as_ref())?
                        ],

                    )
                    .map_err(|e| e.to_string())?;
                }
                if remote.workspace.status.is_some() {
                    write_stored(&tx,&remote.uid,remote.done,&remote.workspace)?;
                }
                applied += 1;
            }
            planning::validate(&tx)?;
            if applied > before {
                bump_webdav_revision(&tx)?;
            }
            tx.commit().map_err(|e| e.to_string())?;
        }
        if applied > 0 {
            // Merged rows keep the peer's (possibly older) timestamps, so a cursor held by the
            // frontend cannot describe them: hand out a full snapshot instead. The peer's clock
            // may also be ahead of ours, so the counter has to follow the table.
            self.bump_generation();
            let conn = self.conn.lock().map_err(|e| e.to_string())?;
            self.reseed_stamp(&conn)?;
        }
        Ok(applied)
    }
}

fn preview_tasks(conn:&Connection,only:Option<i64>)->Result<Vec<Task>,String>{
    let Some(id)=only else{return visible_tasks(conn,None)};
    let mut stmt=conn.prepare_cached(&format!("SELECT {TASK_COLUMNS} FROM tasks WHERE id=? AND deleted_at IS NULL"))
        .map_err(|e|e.to_string())?;
    let mut rows:Vec<_>=stmt.query_row([id],read_task).optional().map_err(|e|e.to_string())?.into_iter().collect();
    planning::attach(conn,&mut rows)?;
    Ok(rows)
}

/// Tasks in board order, optionally only those written after `since`.
fn visible_tasks(conn: &Connection, since: Option<i64>) -> Result<Vec<Task>, String> {
    let rows = match since {
        Some(_) => DELTA_ROWS,
        None => "FROM tasks WHERE deleted_at IS NULL",
    };
    let mut stmt = conn
        .prepare_cached(&format!("SELECT {TASK_COLUMNS} {rows} {TASK_ORDER}"))
        .map_err(|e| e.to_string())?;
    let mapped = match since {
        Some(value) => stmt.query_map(params![value], read_task),
        None => stmt.query_map(params![], read_task),
    }
    .map_err(|e| e.to_string())?;
    let mut tasks = mapped.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())?;
    // Link edits already force a full board. Indirectly refreshed rows can
    // have unchanged links, which must survive a note-only or group-only delta.
    if since.is_none_or(|cursor| tasks.iter().any(|t| t.updated_at <= cursor)) {
        planning::attach(conn, &mut tasks)?;
    }
    Ok(tasks)
}

/// Ids of tasks tombstoned after `since`; the board drops them without a full reload.
fn removed_since(conn: &Connection, since: i64) -> Result<Vec<i64>, String> {
    let mut stmt = conn
        .prepare_cached(DELTA_REMOVED)
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(params![since], |row| row.get::<_, i64>(0))
        .map_err(|e| e.to_string())?;
    rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())
}

// Imports and peer merges can add older rows without raising MAX(updated_at).
// Persist this revision in their transaction so even a restart or a concurrent
// WebDAV upload cannot mark those rows as already sent.
fn bump_webdav_revision(conn: &Connection) -> Result<(), String> {
    conn.execute(
        "INSERT INTO settings(key, value) VALUES ('webdav_revision', '1')
         ON CONFLICT(key) DO UPDATE SET value = value + 1",
        [],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

// The change log also tracks notes, groups and edits with older timestamps.
// Keep the revision opaque across IPC so JS never rounds a SQLite sequence.
fn restore_version(conn: &Connection) -> Result<String, String> {
    conn.query_row("SELECT epoch || ':' || rev FROM agent_revision", [], |row| row.get(0))
        .map_err(|e| e.to_string())
}

fn webdav_revision(conn: &Connection) -> Result<i64, String> {
    conn.query_row(
        "SELECT CAST(value AS INTEGER) FROM settings WHERE key = 'webdav_revision'",
        [],
        |row| row.get(0),
    )
    .optional()
    .map(|value| value.unwrap_or_default())
    .map_err(|e| e.to_string())
}

/// Largest `updated_at` in the table, tombstones included: the cursor for the next delta.
fn watermark_of(conn: &Connection) -> Result<i64, String> {
    conn.prepare_cached("SELECT MAX(COALESCE((SELECT MAX(updated_at) FROM tasks),0),
        COALESCE((SELECT MAX(updated_at) FROM task_groups),0),COALESCE((SELECT MAX(updated_at) FROM task_comments),0))")
        .map_err(|e| e.to_string())?
        .query_row([], |row| row.get(0))
        .map_err(|e| e.to_string())
}

fn ensure_sync_columns(conn: &Connection) -> Result<(), String> {
    let columns = task_columns(conn)?;
    for (column, ddl) in [
        ("uid", "uid TEXT"),
        ("updated_at", "updated_at INTEGER NOT NULL DEFAULT 0"),
        ("updated_by", "updated_by TEXT NOT NULL DEFAULT ''"),
        ("deleted_at", "deleted_at INTEGER"),
        ("due_at", "due_at INTEGER"),
        ("recurrence", "recurrence TEXT"),
        ("links", "links TEXT"),
        ("status", "status TEXT NOT NULL DEFAULT 'pending'"),
        ("group_uid", "group_uid TEXT"),
        ("archived_at", "archived_at INTEGER"),
        ("origin_uid", "origin_uid TEXT"),
    ] {
        if !columns.contains(column) {
            conn.execute(&format!("ALTER TABLE tasks ADD COLUMN {ddl}"), [])
                .map_err(|e| e.to_string())?;
        }
    }
    let missing: Vec<(i64, i64)> = {
        let mut stmt = conn
            .prepare("SELECT id, created_at FROM tasks WHERE uid IS NULL OR uid = ''")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |row| Ok((row.get::<_, i64>(0)?, row.get::<_, i64>(1)?)))
            .map_err(|e| e.to_string())?;
        rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())?
    };
    for (id, created_at) in missing {
        conn.execute(
            "UPDATE tasks SET uid = ?1, updated_at = CASE WHEN updated_at = 0 THEN ?2 ELSE updated_at END WHERE id = ?3",
            params![uuid::Uuid::new_v4().to_string(), created_at, id],
        )
        .map_err(|e| e.to_string())?;
    }
    // Only a database without the unique index can hold duplicate uids (a hand-edited or
    // half-migrated file). Re-mint them up front: creating the index would otherwise fail
    // and `Db::open` would abort before the window ever appears.
    if !has_index(conn, "idx_tasks_uid")? {
        for id in duplicate_uid_rows(conn)? {
            conn.execute(
                "UPDATE tasks SET uid = ?1 WHERE id = ?2",
                params![uuid::Uuid::new_v4().to_string(), id],
            )
            .map_err(|e| e.to_string())?;
        }
    }
    conn.execute(
        "CREATE UNIQUE INDEX IF NOT EXISTS idx_tasks_uid ON tasks(uid)",
        [],
    )
    .map_err(|e| e.to_string())?;
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_tasks_links ON tasks(id) WHERE links IS NOT NULL", [],
    ).map_err(|e| e.to_string())?;
    // Statistics scan by completion date and quadrant; keep those off a full table scan.
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_tasks_done_completed ON tasks(done, completed_at)",
        [],
    )
    .map_err(|e| e.to_string())?;
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_tasks_quadrant ON tasks(quadrant, done)",
        [],
    )
    .map_err(|e| e.to_string())?;
    // Match the board query without sorting all active rows or scanning retained history.
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_tasks_active_order
         ON tasks(done ASC, priority DESC, id ASC) WHERE deleted_at IS NULL",
        [],
    )
    .map_err(|e| e.to_string())?;
    // Incremental delta queries & watermark lookup scan by updated_at.
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_tasks_updated_at ON tasks(updated_at)",
        [],
    )
    .map_err(|e| e.to_string())?;
    // Overdue task count / filter query.
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_tasks_overdue
         ON tasks(due_at) WHERE done = 0 AND deleted_at IS NULL AND due_at IS NOT NULL",
        [],
    )
    .map_err(|e| e.to_string())?;
    // Recent feedback list ordered newest first.
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_feedback_created_at ON feedback(created_at DESC)",
        [],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

/// Finished tasks cleared from the board keep their row as a tombstone: the statistics count
/// them and peers learn about the deletion from it. An abandoned unfinished task is neither
/// (see `get_stats`), so its tombstone is only kept long enough that a device which has been
/// offline since the deletion cannot resurrect it by syncing its own copy back.
const TOMBSTONE_RETENTION_DAYS: i64 = 180;

fn prune_tombstones(conn: &Connection) -> Result<(), String> {
    let cutoff = Utc::now().timestamp_millis() - TOMBSTONE_RETENTION_DAYS * 24 * 60 * 60 * 1000;
    let deleted = conn
        .execute(
            "DELETE FROM tasks WHERE done = 0 AND deleted_at IS NOT NULL AND deleted_at < ?1",
            params![cutoff],
        )
        .map_err(|e| e.to_string())?;
    if deleted > 0 {
        let prev: i64 = conn
            .query_row(
                "SELECT value FROM settings WHERE key = 'tombstone_pruned_before'",
                [],
                |row| row.get::<_, String>(0),
            )
            .optional()
            .map_err(|e| e.to_string())?
            .and_then(|v| v.parse::<i64>().ok())
            .unwrap_or(0);
        let next_bound = prev.max(cutoff);
        conn.execute(
            "INSERT INTO settings (key, value) VALUES ('tombstone_pruned_before', ?1)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            params![next_bound.to_string()],
        )
        .map_err(|e| e.to_string())?;
    }
    Ok(())
}

fn has_index(conn: &Connection, name: &str) -> Result<bool, String> {
    let found: Option<i64> = conn
        .query_row(
            "SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = ?1",
            params![name],
            |row| row.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    Ok(found.is_some())
}

/// Ids of every row whose uid repeats an earlier one (newest `updated_at` wins, oldest is
/// re-minted). Empty unless the table actually holds duplicates.
fn duplicate_uid_rows(conn: &Connection) -> Result<Vec<i64>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT id, uid FROM tasks
             WHERE uid IS NOT NULL AND uid != ''
             ORDER BY updated_at DESC, id ASC",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |row| Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?)))
        .map_err(|e| e.to_string())?;
    let mut seen = std::collections::HashSet::new();
    let mut duplicates = Vec::new();
    for row in rows {
        let (id, uid) = row.map_err(|e| e.to_string())?;
        if !seen.insert(uid) {
            duplicates.push(id);
        }
    }
    Ok(duplicates)
}

fn task_columns(conn: &Connection) -> Result<HashSet<String>, String> {
    let mut stmt = conn
        .prepare("PRAGMA table_info(tasks)")
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |row| row.get::<_, String>(1))
        .map_err(|e| e.to_string())?;
    let mut columns = HashSet::new();
    for name in rows {
        columns.insert(name.map_err(|e| e.to_string())?);
    }
    Ok(columns)
}

fn has_secret_setting_in_map(map: &HashMap<String, String>, name: &str) -> bool {
    map.get(&format!("{name}_set")).map(String::as_str) == Some("1")
        || map.get(name).is_some_and(|v| !v.trim().is_empty())
}

fn ai_config_snapshot_from_map(map: &HashMap<String, String>) -> (String, String, String, i64) {
    let raw_provider = map.get("ai_provider").map(String::as_str);
    let base_url = map.get("ai_base_url").cloned().unwrap_or_default();
    let model = map.get("ai_model").cloned().unwrap_or_default();
    let provider = match raw_provider.map(str::trim).filter(|s| !s.is_empty()) {
        Some(p) => p.to_string(),
        None => {
            let jevai_set = has_secret_setting_in_map(map, "api_key");
            let openai_set = has_secret_setting_in_map(map, "openai_api_key");
            let anthropic_set = has_secret_setting_in_map(map, "anthropic_api_key");
            let url_l = base_url.to_lowercase();
            let model_l = model.to_lowercase();
            if url_l.contains("anthropic.com") || model_l.starts_with("claude-") {
                "anthropic".into()
            } else if url_l.contains("typesafe.ai")
                || url_l.contains("/systemone")
                || model_l.starts_with("jev-")
            {
                "jevai".into()
            } else if jevai_set && !openai_set && !anthropic_set && base_url.trim().is_empty() {
                "jevai".into()
            } else if anthropic_set && !openai_set && base_url.trim().is_empty() {
                "anthropic".into()
            } else {
                "openai".into()
            }
        }
    };
    let saved_at = map
        .get("ai_saved_at")
        .and_then(|value| value.parse::<i64>().ok())
        .unwrap_or(0);
    (provider, base_url, model, saved_at)
}

fn validate_task_input<'a>(input: &'a TaskInput) -> Result<(&'a str, Option<String>), String> {
    let title = input.title.trim();
    if title.is_empty() {
        return Err("任务标题不能为空".into());
    }
    validate_text(title, &input.description)?;
    validate_quadrant(input.quadrant)?;
    validate_priority(input.priority)?;
    validate_due(input.due_at)?;
    let recurrence = normalize_recurrence(input.recurrence.as_deref())?;
    validate_unit_score("重要性", input.importance_score)?;
    validate_unit_score("紧急性", input.urgency_score)?;
    Ok((title, recurrence))
}

fn device_id_locked(conn: &Connection) -> Result<String, String> {
    let existing: Option<String> = conn
        .query_row(
            "SELECT value FROM settings WHERE key = 'device_id'",
            [],
            |row| row.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    if let Some(id) = existing {
        if !id.is_empty() {
            return Ok(id);
        }
    }
    let id = uuid::Uuid::new_v4().to_string();
    conn.execute(
        "INSERT INTO settings (key, value) VALUES ('device_id', ?1)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        params![id],
    )
    .map_err(|e| e.to_string())?;
    Ok(id)
}

fn parse_sync_port(value: &str) -> Result<u16, String> {
    let port: u16 = value.parse().map_err(|_| "同步端口无效".to_string())?;
    if !(1024..=65535).contains(&port) {
        return Err("端口需要在 1024 到 65535 之间".into());
    }
    Ok(port)
}

fn write_stored(conn:&Connection,uid:&str,done:bool,w:&StoredWorkspace)->Result<(),String>{
    let status = workspace::status("pending",w.status.as_deref(),Some(done))?;
    if w.archived_at.is_some() && !matches!(status,"done"|"canceled") { return Err("进行中的任务不可归档".into()); }
    conn.prepare_cached("UPDATE tasks SET status=?,group_uid=?,archived_at=?,origin_uid=? WHERE uid=?")
        .map_err(|e|e.to_string())?.execute(params![status,w.group_uid,w.archived_at,w.origin_uid,uid]).map_err(|e|e.to_string())?;
    Ok(())
}

// Current suffixes travel with the task in both snapshot formats. Always
// read them from the live mapping, even when a peer sent a different hint.
const SNAPSHOT_COLUMNS: &str = "uid, title, description, quadrant, priority, importance_score,
    urgency_score, done, created_at, completed_at, updated_at, updated_by, deleted_at, due_at,
    recurrence, links, status, group_uid, archived_at, origin_uid,
    CASE WHEN links IS NOT NULL THEN (
        SELECT slot FROM task_child_slots
        WHERE parent_uid = json_extract(tasks.links, '$.parent_uid') AND child_uid = tasks.uid
    ) END AS child_slot";

fn reserve_child_slot(
    conn: &Connection,
    links: Option<&StoredLinks>,
    uid: &str,
    slot: Option<i64>,
) -> Result<(), String> {
    if let (Some(parent), Some(slot)) = (links.and_then(|l| l.parent_uid.as_deref()), slot) {
        reserve_slot(conn, parent, uid, slot)?;
    }
    Ok(())
}

fn reserve_slot(conn: &Connection, parent: &str, child: &str, slot: i64) -> Result<(), String> {
    // Ignore unusable hints and keep ample headroom for max(slot) + 1
    // in SQLite and for exact integer values in the Node bridge.
    if parent.is_empty()
        || child.is_empty()
        || parent == child
        || !(1..=i64::from(u32::MAX)).contains(&slot)
    {
        return Ok(());
    }
    // Both unique constraints matter: keep a child's existing number and
    // never evict a sibling. The normal triggers allocate any missing number.
    conn.prepare_cached(
        "INSERT INTO task_child_slots (parent_uid, child_uid, slot)
         VALUES (?1, ?2, ?3) ON CONFLICT DO NOTHING",
    )
    .map_err(|e| e.to_string())?
    .execute(params![parent, child, slot])
    .map_err(|e| e.to_string())?;
    Ok(())
}

fn previous_child_slots(conn: &Connection) -> Result<Vec<ChildSlot>, String> {
    // Only back up past relationships between tasks included in this export.
    let mut stmt = conn
        .prepare(
            "SELECT s.parent_uid, s.child_uid, s.slot FROM task_child_slots s
             JOIN tasks p ON p.uid = s.parent_uid AND p.deleted_at IS NULL
             JOIN tasks c ON c.uid = s.child_uid AND c.deleted_at IS NULL
             WHERE json_extract(c.links, '$.parent_uid') IS NOT s.parent_uid",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |row| {
            Ok(ChildSlot {
                parent_uid: row.get(0)?,
                child_uid: row.get(1)?,
                slot: row.get(2)?,
            })
        })
        .map_err(|e| e.to_string())?;
    rows.collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())
}

fn backup_task(id: i64, t: SyncTask) -> BackupTask {
    BackupTask {
        id,
        title: t.title,
        description: t.description,
        quadrant: t.quadrant,
        priority: t.priority,
        importance_score: t.importance_score,
        urgency_score: t.urgency_score,
        done: t.done,
        created_at: t.created_at,
        completed_at: t.completed_at,
        uid: t.uid,
        updated_at: t.updated_at,
        updated_by: t.updated_by,
        deleted_at: t.deleted_at,
        due_at: t.due_at,
        recurrence: t.recurrence,
        workspace: t.workspace,
        links: t.links,
    }
}

fn backup_tasks(conn: &Connection) -> Result<Vec<BackupTask>, String> {
    let sql = format!("SELECT {SNAPSHOT_COLUMNS}, id FROM tasks WHERE deleted_at IS NULL");
    let mut stmt = conn.prepare(&sql).map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |row| {
            Ok(backup_task(row.get("id")?, read_sync_task(row)?))
        })
        .map_err(|e| e.to_string())?;
    rows.collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())
}

fn sync_tasks(conn: &Connection) -> Result<Vec<SyncTask>, String> {
    let mut stmt = conn
        .prepare_cached(&format!("SELECT {SNAPSHOT_COLUMNS} FROM tasks"))
        .map_err(|e| e.to_string())?;
    let rows = stmt.query_map([], read_sync_task).map_err(|e| e.to_string())?;
    rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())
}

fn sync_tasks_since(conn: &Connection, since: i64) -> Result<Vec<SyncTask>, String> {
    let mut stmt = conn
        .prepare_cached(&format!(
            "SELECT {SNAPSHOT_COLUMNS} FROM tasks WHERE updated_at > ?1 ORDER BY updated_at ASC, id ASC"
        ))
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(params![since], read_sync_task)
        .map_err(|e| e.to_string())?;
    rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())
}

/// Parses a WebDAV file once for restore, returning both the `BackupData` and any bundled AI config.
pub fn parse_webdav_backup(json: &str) -> Result<(BackupData, Option<SyncAiSettings>), String> {
    if let Ok(envelope) = serde_json::from_str::<SyncEnvelope>(json) {
        let ai = envelope.ai;
        let backup = BackupData {
            version: 2,
            exported_at: Utc::now().timestamp_millis(),
            workspace: envelope.workspace,
            previous_child_slots: Vec::new(),
            tasks: envelope
                .tasks
                .into_iter()
                .enumerate()
                .map(|(i, t)| backup_task(i as i64 + 1, t))
                .collect(),
        };
        return Ok((backup, ai));
    }
    let backup: BackupData =
        serde_json::from_str(json).map_err(|e| format!("WebDAV 文件解析失败: {}", e))?;
    Ok((backup, None))
}

/// Reads a WebDAV file for merging: `None` (file missing) is an empty remote, a
/// `SyncEnvelope` is used as-is, and a legacy `BackupData` upload is merged at
/// schema 0 because older builds may not have written `due_at`. Legacy tasks
/// without a uid can't be matched to local ones and are skipped.
pub fn parse_webdav_payload(
    json: Option<&str>,
) -> Result<(Vec<SyncTask>, u32, Option<SyncAiSettings>, WorkspaceData), String> {
    let Some(json) = json else {
        return Ok((Vec::new(), SYNC_SCHEMA, None,WorkspaceData::default()));
    };
    if let Ok(envelope) = serde_json::from_str::<SyncEnvelope>(json) {
        return Ok((envelope.tasks, envelope.schema, envelope.ai,envelope.workspace));
    }
    let mut backup: BackupData =
        serde_json::from_str(json).map_err(|e| format!("WebDAV 文件解析失败: {}", e))?;
    // Legacy uploads have local IDs but no suffixes. Match import_backup
    // when such a file is merged instead of restored wholesale.
    backup.tasks.sort_unstable_by_key(|t| t.id);
    let tasks = backup
        .tasks
        .into_iter()
        .filter(|t| !t.uid.trim().is_empty())
        .map(|t| SyncTask {
            uid: t.uid.trim().to_string(),
            title: t.title,
            description: t.description,
            quadrant: t.quadrant,
            priority: t.priority,
            importance_score: t.importance_score,
            urgency_score: t.urgency_score,
            done: t.done,
            created_at: t.created_at,
            completed_at: t.completed_at,
            updated_at: if t.updated_at > 0 { t.updated_at } else { t.created_at },
            updated_by: t.updated_by,
            deleted_at: t.deleted_at,
            due_at: t.due_at,
            recurrence: t.recurrence,
            workspace: t.workspace,
            links: t.links,
        })
        .collect();
    Ok((tasks, 0, None,backup.workspace))
}

fn read_sync_task(row: &rusqlite::Row<'_>) -> rusqlite::Result<SyncTask> {
    Ok(SyncTask {
        uid: row.get(0)?,
        title: row.get(1)?,
        description: row.get(2)?,
        quadrant: row.get(3)?,
        priority: row.get(4)?,
        importance_score: row.get(5)?,
        urgency_score: row.get(6)?,
        done: row.get::<_, i64>(7)? != 0,
        created_at: row.get(8)?,
        completed_at: row.get(9)?,
        updated_at: row.get(10)?,
        updated_by: row.get(11)?,
        deleted_at: row.get(12)?,
        due_at: row.get(13)?,
        recurrence: row.get(14)?,
        links: planning::read_links(row, 15)?,
        workspace: StoredWorkspace {
            status: row.get(16)?,
            group_uid: row.get(17)?,
            archived_at: row.get(18)?,
            origin_uid: row.get(19)?,
            child_slot: row.get(20)?,
        },
    })
}

fn newest_by_uid(incoming: &[SyncTask]) -> Vec<&SyncTask> {
    // One payload can carry 5000 rows; scanning the winners per row would be O(n²) string
    // comparisons on every sync round, so index them by uid instead.
    let mut at_by_uid: std::collections::HashMap<&str, usize> = std::collections::HashMap::new();
    let mut chosen: Vec<&SyncTask> = Vec::new();
    for task in incoming {
        match at_by_uid.get(task.uid.as_str()) {
            Some(&at) => {
                if remote_wins(chosen[at], task) {
                    chosen[at] = task;
                }
            }
            None => {
                at_by_uid.insert(task.uid.as_str(), chosen.len());
                chosen.push(task);
            }
        }
    }
    chosen
}

fn remote_wins(local: &SyncTask, remote: &SyncTask) -> bool {
    match remote.updated_at.cmp(&local.updated_at) {
        std::cmp::Ordering::Greater => true,
        std::cmp::Ordering::Less => false,
        std::cmp::Ordering::Equal => remote.updated_by > local.updated_by,
    }
}

fn validate_sync_task(task: &SyncTask) -> Result<(), String> {
    let uid = task.uid.trim();
    if uid.len() < 8 || uid.len() > 80 || uid.chars().any(char::is_whitespace) {
        return Err("同步任务 uid 无效".into());
    }
    if task.title.trim().is_empty() {
        return Err("同步任务标题不能为空".into());
    }
    if task.title.chars().count() > 2000 || task.description.chars().count() > 20_000 {
        return Err("同步任务内容过长".into());
    }
    if task.updated_by.chars().count() > 80 {
        return Err("同步设备标识过长".into());
    }
    validate_quadrant(task.quadrant)?;
    validate_priority(task.priority)?;
    validate_unit_score("重要性", task.importance_score)?;
    validate_unit_score("紧急性", task.urgency_score)?;
    if task.created_at < 0 || task.updated_at < 0 {
        return Err("同步时间无效".into());
    }
    if task.completed_at.is_some_and(|value| value < 0)
        || task.deleted_at.is_some_and(|value| value < 0)
        || task.due_at.is_some_and(|value| value < 0)
    {
        return Err("同步时间无效".into());
    }
    normalize_recurrence(task.recurrence.as_deref())?;
    Ok(())
}


/// (corrections, accurate count, importance bias, urgency bias) in one pass over the feedback table.
fn feedback_summary(conn: &Connection) -> Result<(i64, i64, f64, f64), String> {
    let (count, correct, imp_avg, urg_avg): (i64, i64, Option<f64>, Option<f64>) = conn
        .query_row(
            "SELECT COUNT(*),
                    COALESCE(SUM(CASE WHEN ai_quadrant = user_quadrant THEN 1 ELSE 0 END), 0),
                    AVG(user_importance - ai_importance),
                    AVG(user_urgency - ai_urgency)
             FROM feedback",
            params![],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )
        .map_err(|e| e.to_string())?;
    if count == 0 {
        return Ok((0, 0, 0.0, 0.0));
    }
    // Soften bias: with few samples, trust AI more; with many, trust user more.
    let weight = (count as f64 / (count as f64 + 5.0)).min(0.6);
    Ok((
        count,
        correct,
        imp_avg.unwrap_or(0.0) * weight,
        urg_avg.unwrap_or(0.0) * weight,
    ))
}

/// Same limits as validate_sync_task, so a local task can never be rejected by a peer.
fn validate_text(title: &str, description: &str) -> Result<(), String> {
    if title.chars().count() > 2000 || description.chars().count() > 20_000 {
        return Err("任务标题或描述过长".into());
    }
    Ok(())
}

/// A backup is user-supplied input: reject timestamps the sync path would refuse, so a
/// corrupt file cannot install rows a peer can never merge.
fn validate_import_times(task: &BackupTask) -> Result<(), String> {
    let negative = task.created_at < 0
        || task.updated_at < 0
        || task.completed_at.is_some_and(|v| v < 0)
        || task.deleted_at.is_some_and(|v| v < 0);
    if negative {
        return Err("备份中的时间戳无效".into());
    }
    Ok(())
}

fn validate_due(due_at: Option<i64>) -> Result<(), String> {
    if due_at.is_some_and(|v| v < 0) {
        return Err("截止时间无效".into());
    }
    Ok(())
}

/// Normalize and validate an optional recurrence rule.
/// Allowed forms: `"daily"`, `"weekly"`, `"monthly"`, or `"every:N"` (`1..=365`).
pub fn normalize_recurrence(raw: Option<&str>) -> Result<Option<String>, String> {
    let Some(s) = raw else {
        return Ok(None);
    };
    let trimmed = s.trim().to_ascii_lowercase();
    if trimmed.is_empty() {
        return Ok(None);
    }
    match trimmed.as_str() {
        "daily" | "weekly" | "monthly" => Ok(Some(trimmed)),
        other => {
            if let Some(rest) = other.strip_prefix("every:") {
                if !rest.is_empty() && rest.bytes().all(|b| b.is_ascii_digit()) {
                    if let Ok(days) = rest.parse::<u32>() {
                        if (1..=365).contains(&days) {
                            return Ok(Some(format!("every:{days}")));
                        }
                    }
                }
            }
            Err("无效的重复周期，支持 daily / weekly / monthly / every:N（1-365天）".into())
        }
    }
}

fn days_in_month(year: i32, month: u32) -> u32 {
    let (next_y, next_m) = if month == 12 { (year + 1, 1) } else { (year, month + 1) };
    let first_of_next = NaiveDate::from_ymd_opt(next_y, next_m, 1)
        .unwrap_or_else(|| NaiveDate::from_ymd_opt(year, 12, 31).unwrap());
    (first_of_next - Duration::days(1)).day()
}

fn local_datetime_ms(date: NaiveDate, time: NaiveTime) -> Option<i64> {
    let ndt = date.and_time(time);
    Local
        .from_local_datetime(&ndt)
        .earliest()
        .or_else(|| Local.from_local_datetime(&ndt).latest())
        .map(|dt| dt.timestamp_millis())
}

/// Compute the next occurrence deadline in unix ms.
/// Preserves the local time-of-day of `current_due_at` (or defaults to 23:59 local when unset),
/// clamps month-end dates (e.g. Jan 31 -> Feb 28), and always advances past `now_ms`.
pub fn next_recurrence_due_at(
    current_due_at: Option<i64>,
    recurrence: &str,
    now_ms: i64,
) -> Option<i64> {
    let now_dt = Local.timestamp_millis_opt(now_ms).single()?;
    let (anchor_date, time) = match current_due_at.and_then(|ms| Local.timestamp_millis_opt(ms).single()) {
        Some(due_dt) => (due_dt.date_naive(), due_dt.time()),
        None => (now_dt.date_naive(), NaiveTime::from_hms_opt(23, 59, 0)?),
    };

    if recurrence == "monthly" {
        let anchor_day = anchor_date.day();
        let mut year = anchor_date.year();
        let mut month = anchor_date.month();
        // Fast-forward whole months if the task is far overdue.
        let now_date = now_dt.date_naive();
        if now_date > anchor_date {
            let month_diff = (now_date.year() - year) * 12 + (now_date.month() as i32 - month as i32);
            if month_diff > 1 {
                let total = year * 12 + (month as i32 - 1) + (month_diff - 1);
                year = total.div_euclid(12);
                month = (total.rem_euclid(12) + 1) as u32;
            }
        }
        for _ in 0..24 {
            if month == 12 {
                year += 1;
                month = 1;
            } else {
                month += 1;
            }
            let clamped = anchor_day.min(days_in_month(year, month));
            let next_date = NaiveDate::from_ymd_opt(year, month, clamped)?;
            if let Some(ts) = local_datetime_ms(next_date, time) {
                if ts > now_ms {
                    return Some(ts);
                }
            }
        }
        return None;
    }

    let step_days: i64 = match recurrence {
        "daily" => 1,
        "weekly" => 7,
        other => other.strip_prefix("every:")?.parse::<i64>().ok()?,
    };
    if step_days < 1 {
        return None;
    }

    let mut next_date = anchor_date + Duration::days(step_days);
    let now_date = now_dt.date_naive();
    if next_date < now_date {
        let behind = (now_date - next_date).num_days();
        let jumps = behind / step_days;
        if jumps > 0 {
            next_date = next_date + Duration::days(jumps * step_days);
        }
    }
    for _ in 0..8 {
        if let Some(ts) = local_datetime_ms(next_date, time) {
            if ts > now_ms {
                return Some(ts);
            }
        }
        next_date = next_date + Duration::days(step_days);
    }
    None
}

/// Deterministic uid for the next occurrence of a recurring task, preventing duplicate spawns
/// on `done -> undone -> done` as well as concurrent completions across synced devices.
pub fn deterministic_recurrence_uid(parent_uid: &str, next_due_at: i64) -> String {
    let trimmed = parent_uid.trim();
    let root = if let Some(rest) = trimmed.strip_prefix("rec:") {
        match rest.rfind(':') {
            Some(pos) if !rest[..pos].is_empty() && rest[pos + 1..].bytes().all(|b| b.is_ascii_digit()) => {
                &rest[..pos]
            }
            _ => trimmed,
        }
    } else {
        trimmed
    };
    let candidate = format!("rec:{root}:{next_due_at}");
    if candidate.len() <= 80 {
        return candidate;
    }
    // Keep uid within the 80-char sync limit while staying deterministic across devices.
    let mut hash: u64 = 0xcbf29ce484222325;
    for b in root.as_bytes() {
        hash ^= *b as u64;
        hash = hash.wrapping_mul(0x100000001b3);
    }
    format!("rec:{hash:016x}:{next_due_at}")
}

fn validate_quadrant(quadrant: i64) -> Result<(), String> {
    if (1..=4).contains(&quadrant) {
        Ok(())
    } else {
        Err("象限必须在 1 到 4 之间".into())
    }
}

fn validate_priority(priority: f64) -> Result<(), String> {
    if priority.is_finite() && (0.0..=100.0).contains(&priority) {
        Ok(())
    } else {
        Err("优先级必须在 0 到 100 之间".into())
    }
}

fn validate_unit_score(label: &str, value: f64) -> Result<(), String> {
    if value.is_finite() && (0.0..=4.0).contains(&value) {
        Ok(())
    } else {
        Err(format!("{label}必须在 0 到 4 之间"))
    }
}

pub(crate) fn local_midnight_ms(date: chrono::NaiveDate) -> Result<i64, String> {
    let naive = date.and_hms_opt(0, 0, 0).ok_or("无效日期")?;
    Local
        .from_local_datetime(&naive)
        .earliest()
        .map(|dt| dt.timestamp_millis())
        .ok_or_else(|| "无法换算本地时间".into())
}

fn record_task_event(
    conn: &Connection,
    task_id: i64,
    kind: &str,
    old_value: Option<&str>,
    new_value: Option<&str>,
    created_at: i64,
) -> Result<(), String> {
    let mut stmt = conn
        .prepare_cached(
            "INSERT INTO task_events (task_id, kind, old_value, new_value, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5)",
        )
        .map_err(|e| e.to_string())?;
    stmt.execute(params![task_id, kind, old_value, new_value, created_at])
        .map_err(|e| e.to_string())?;
    Ok(())
}

fn is_valid_tag_char(c: char) -> bool {
    c.is_alphanumeric() || matches!(c, '_' | '-' | '/')
}

fn normalize_tag_token(raw: &str) -> Option<String> {
    let trimmed = raw.trim().trim_start_matches('#');
    if trimmed.is_empty() || trimmed.chars().count() > 32 {
        return None;
    }
    if !trimmed.chars().all(is_valid_tag_char) {
        return None;
    }
    let lower = trimmed.to_lowercase();
    if matches!(lower.as_str(), "q1" | "q2" | "q3" | "q4") {
        return None;
    }
    if lower.chars().all(|c| c.is_ascii_digit()) {
        return None;
    }
    Some(lower)
}

/// Extract deduplicated lowercase `#tags` from title and description while ignoring `#q1..#q4`,
/// numeric hashes (`#123`), and URL fragments (`https://...#section`).
pub fn extract_tags(title: &str, description: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    for text in [title, description] {
        let chars: Vec<char> = text.chars().collect();
        let len = chars.len();
        let mut i = 0;
        while i < len {
            if chars[i] == '#' {
                let valid_prefix = i == 0
                    || chars[i - 1].is_whitespace()
                    || matches!(chars[i - 1], '(' | '[' | '{' | ',' | ';' | '，' | '；' | '（' | '【');
                if valid_prefix {
                    let start = i + 1;
                    let mut end = start;
                    while end < len && is_valid_tag_char(chars[end]) {
                        end += 1;
                    }
                    if end > start {
                        let candidate: String = chars[start..end].iter().collect();
                        if let Some(tag) = normalize_tag_token(&candidate) {
                            if seen.insert(tag.clone()) {
                                out.push(tag);
                            }
                        }
                        i = end;
                        continue;
                    }
                }
            }
            i += 1;
        }
    }
    out
}

/// Append any missing structured `tags` onto `title` as `#tag` suffixes so they stay visible and synced.
pub fn append_tags_to_title(title: &str, description: &str, tags: &[String]) -> String {
    let mut existing: HashSet<String> = extract_tags(title, description).into_iter().collect();
    let mut out = title.trim().to_string();
    for raw in tags {
        if let Some(norm) = normalize_tag_token(raw) {
            if existing.insert(norm.clone()) {
                let clean = raw.trim().trim_start_matches('#');
                if !out.is_empty() {
                    out.push(' ');
                }
                out.push('#');
                out.push_str(clean);
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn input(title: &str, quadrant: i64, priority: f64) -> TaskInput {
        TaskInput {
            workspace: Default::default(),
            links: Default::default(),
            title: title.into(),
            description: String::new(),
            quadrant,
            priority,
            importance_score: 3.0,
            urgency_score: 3.0,
            due_at: None,
            recurrence: None,
        }
    }

    fn mv(id: i64, quadrant: i64, priority: f64) -> TaskMove {
        TaskMove { id, quadrant, priority }
    }

    fn find(db: &Db, id: i64) -> Task {
        db.get_tasks().unwrap().into_iter().find(|t| t.id == id).unwrap()
    }

    #[test]
    fn hierarchical_numbers_are_stable_across_previews_reparenting_and_restore() {
        use serde_json::json;
        let db = Db::open_in_memory().unwrap();
        let child = |parent| {
            let mut t = input("步骤", 2, 50.0);
            t.links.parent_id = Some(Some(TaskRef::Id(parent)));
            t
        };
        db.create_tasks_batch(&(1..=14).map(|_| input("根任务", 1, 90.0)).collect::<Vec<_>>()).unwrap();
        let children = db.create_tasks_batch(&(1..=10).map(|_| child(14)).collect::<Vec<_>>()).unwrap();
        assert_eq!(children[0].display_id, "14.1");
        assert_eq!(children[9].display_id, "14.10");
        let nested = db.create_task(&child(15)).unwrap();
        assert_eq!(nested.display_id, "14.1.1");
        let cursor = db.get_tasks_delta(None, None).unwrap();
        let move_child = json!([{"action":"update","id":15,"parent_id":13}]);
        let ops: Vec<AgentBatchOp> = serde_json::from_value(move_child.clone()).unwrap();
        let preview = serde_json::to_value(db.preview_batch_ops(&ops).unwrap()).unwrap();
        let change = preview["changes"].as_array().unwrap().iter().find(|c| c["id"] == nested.id).unwrap();
        assert_eq!(change["before"]["display_id"], "14.1.1");
        assert_eq!(change["after"]["display_id"], "13.1.1");
        assert_eq!(db.get_task(nested.id).unwrap().unwrap().display_id, "14.1.1");
        execute_workspace(&db, move_child).unwrap();
        let delta = db.get_tasks_delta(Some(cursor.generation), Some(cursor.watermark)).unwrap();
        assert!(delta.full);
        assert_eq!(delta.tasks.iter().find(|t| t.id == nested.id).unwrap().display_id, "13.1.1");
        db.delete_task(16).unwrap();
        assert_eq!(db.get_deleted_tasks().unwrap()[0].display_id, "14.2");
        assert_eq!(find(&db, 17).display_id, "14.3");
        assert_eq!(db.create_task(&child(14)).unwrap().display_id, "14.11");
        db.restore_tasks(&[16]).unwrap();
        execute_workspace(&db, json!([{"action":"update","id":15,"parent_id":null}])).unwrap();
        assert_eq!(find(&db, nested.id).display_id, "15.1");
        execute_workspace(&db, json!([{"action":"update","id":15,"parent_id":14}])).unwrap();
        db.migrate().unwrap();
        assert_eq!(find(&db, nested.id).display_id, "14.1.1");
        assert_eq!(find(&db, 16).display_id, "14.2");
    }

    #[test]
    fn backup_restores_sparse_numbers_and_previous_parents_in_any_order() {
        use serde_json::json;
        let db = Db::open_in_memory().unwrap();
        execute_workspace(&db, json!([
            {"action":"create","title":"项目"},
            {"action":"create","title":"最后加入"},
            {"action":"create","title":"第一步","parent_id":1},
            {"action":"create","title":"删掉的步骤","parent_id":1},
            {"action":"create","title":"换父任务","parent_id":1},
            {"action":"create","title":"下级","parent_id":2},
            {"action":"update","id":2,"parent_id":1},
            {"action":"update","id":5,"parent_id":3},
            {"action":"delete","id":4}
        ])).unwrap();
        let json = db.export_all().unwrap();
        assert!(!json.contains("删掉的步骤"));
        let mut backup: BackupData = serde_json::from_str(&json).unwrap();
        backup.tasks.sort_by_key(|t| std::cmp::Reverse(t.id));
        assert_eq!(backup.previous_child_slots.len(), 1);
        let dest = Db::open_in_memory().unwrap();
        dest.import_backup(&backup).unwrap();
        assert_eq!(find(&dest, 2).display_id, "1.4");
        assert_eq!(find(&dest, 3).display_id, "1.1");
        assert_eq!(find(&dest, 5).display_id, "1.1.1");
        assert_eq!(find(&dest, 6).display_id, "1.4.1");
        let add = json!([{"action":"create","title":"下一步","parent_id":1}]);
        for _ in 0..2 {
            dest.import_all(&json).unwrap();
            execute_workspace(&dest, json!([{"action":"update","id":5,"parent_id":1}])).unwrap();
            assert_eq!(find(&dest, 5).display_id, "1.3");
            let new_id = execute_workspace(&dest, add.clone()).unwrap().created_ids[0];
            assert_eq!(find(&dest, new_id).display_id, "1.5");
        }
    }

    #[test]
    fn legacy_and_mixed_backups_allocate_only_unreserved_suffixes() {
        use serde_json::json;
        let db = Db::open_in_memory().unwrap();
        execute_workspace(&db, json!([
            {"action":"create","title":"项目"},
            {"action":"create","title":"甲","parent_id":1},
            {"action":"create","title":"乙","parent_id":1},
            {"action":"create","title":"丙","parent_id":1},
            {"action":"create","title":"丁","parent_id":1}
        ])).unwrap();
        let mut backup: BackupData = serde_json::from_str(&db.export_all().unwrap()).unwrap();
        backup.tasks.sort_by_key(|t| std::cmp::Reverse(t.id));
        for t in &mut backup.tasks {
            t.workspace.child_slot = None;
        }
        let dest = Db::open_in_memory().unwrap();
        let legacy = serde_json::to_string(&backup).unwrap();
        assert!(!legacy.contains("child_slot"));
        dest.import_all(&legacy).unwrap();
        assert_eq!(find(&dest, 2).display_id, "1.1");
        assert_eq!(find(&dest, 5).display_id, "1.4");
        let peer = Db::open_in_memory().unwrap();
        assert_eq!(webdav_round(&peer, &mut Some(legacy)), 5);
        assert_eq!(find(&peer, 2).title, "甲");
        assert_eq!(find(&peer, 2).display_id, "1.1");

        for t in &mut backup.tasks {
            t.workspace.child_slot = match t.id {
                3 | 4 => Some(1),
                5 => Some(i64::MAX),
                _ => None,
            };
        }
        dest.import_backup(&backup).unwrap();
        assert_eq!(find(&dest, 2).display_id, "1.2");
        assert_eq!(find(&dest, 3).display_id, "1.1");
        assert_eq!(find(&dest, 4).display_id, "1.3");
        assert_eq!(find(&dest, 5).display_id, "1.4");
    }

    #[test]
    fn peer_slot_conflicts_preserve_local_numbers_and_other_incoming_siblings() {
        use serde_json::json;
        let a = Db::open_in_memory().unwrap();
        let b = Db::open_in_memory().unwrap();
        a.create_task(&input("项目", 1, 50.0)).unwrap();
        b.merge_remote(&a.sync_snapshot().unwrap(), SYNC_SCHEMA).unwrap();
        let cursor = b.sync_watermark().unwrap();
        execute_workspace(&a, json!([{"action":"create","title":"本机","parent_id":1}])).unwrap();
        execute_workspace(&b, json!([
            {"action":"create","title":"另一台","parent_id":1},
            {"action":"create","title":"未冲突","parent_id":1}
        ])).unwrap();
        let delta = b.sync_snapshot_since(cursor).unwrap();
        assert_eq!(delta.len(), 2);
        assert_eq!(delta[0].workspace.child_slot, Some(1));
        assert_eq!(delta[1].workspace.child_slot, Some(2));
        assert_eq!(a.merge_remote(&delta, SYNC_SCHEMA).unwrap(), 2);
        assert_eq!(find(&a, 2).display_id, "1.1");
        assert_eq!(find(&a, 3).display_id, "1.3");
        assert_eq!(find(&a, 4).display_id, "1.2");
        assert_eq!(a.merge_remote(&delta, SYNC_SCHEMA).unwrap(), 0);
        let snapshot = a.sync_snapshot().unwrap();
        assert_eq!(snapshot.iter().find(|t| t.title == "另一台").unwrap().workspace.child_slot, Some(3));
        assert_eq!(b.merge_remote(&snapshot, SYNC_SCHEMA).unwrap(), 1);
        assert_eq!(find(&b, 2).display_id, "1.1");
        assert_eq!(find(&b, 4).display_id, "1.3");

        let mut edit = delta[0].clone();
        edit.updated_at += 10;
        edit.title = "另一台改名".into();
        a.merge_remote(&[edit], SYNC_SCHEMA).unwrap();
        assert_eq!(find(&a, 3).display_id, "1.3");
        // A stale edit must not reserve any numbers under a different parent.
        let mut stale = delta[0].clone();
        stale.links.as_mut().unwrap().parent_uid = Some(delta[1].uid.clone());
        stale.workspace.child_slot = Some(90);
        assert_eq!(a.merge_remote(&[stale], SYNC_SCHEMA).unwrap(), 0);
        execute_workspace(&a, json!([{"action":"create","title":"下级","parent_id":4}])).unwrap();
        assert_eq!(find(&a, 5).display_id, "1.2.1");
    }

    #[test]
    fn failed_restore_and_sync_roll_back_child_slot_reservations() {
        use serde_json::json;
        let db = Db::open_in_memory().unwrap();
        execute_workspace(&db, json!([
            {"action":"create","title":"项目"},
            {"action":"create","title":"步骤","parent_id":1}
        ])).unwrap();
        let mut backup: BackupData = serde_json::from_str(&db.export_all().unwrap()).unwrap();
        let child = backup.tasks.iter().find(|t| t.id == 2).unwrap().uid.clone();
        let parent = backup.tasks.iter_mut().find(|t| t.id == 1).unwrap();
        parent.links = Some(StoredLinks { parent_uid: Some(child), ..Default::default() });
        parent.workspace.child_slot = Some(10);
        parent.updated_at += 1;
        let invalid = serde_json::to_string(&backup).unwrap();
        let (incoming, schema, _, _) = parse_webdav_payload(Some(&invalid)).unwrap();
        assert!(db.import_all(&invalid).unwrap_err().contains("循环"));
        assert!(db.merge_remote(&incoming, schema).unwrap_err().contains("循环"));
        assert_eq!(find(&db, 2).display_id, "1.1");
        execute_workspace(&db, json!([{"action":"create","title":"下级","parent_id":2}])).unwrap();
        assert_eq!(find(&db, 3).display_id, "1.1.1");
    }

    #[test]
    fn webdav_reordered_children_keep_suffixes_even_in_trash() {
        use serde_json::json;
        let db = Db::open_in_memory().unwrap();
        execute_workspace(&db, json!([
            {"action":"create","title":"项目"},
            {"action":"create","title":"甲","parent_id":1},
            {"action":"create","title":"乙","parent_id":1},
            {"action":"delete","id":2}
        ])).unwrap();
        let mut file = None;
        webdav_round(&db, &mut file);
        let mut envelope: SyncEnvelope = serde_json::from_str(file.as_deref().unwrap()).unwrap();
        envelope.tasks.sort_by_key(|t| match t.title.as_str() {
            "乙" => 0, "甲" => 1, _ => 2,
        });
        let json = serde_json::to_string(&envelope).unwrap();
        let restored = Db::open_in_memory().unwrap();
        assert_eq!(restored.restore_webdav(&json).unwrap(), 2);
        assert_eq!(find(&restored, 1).display_id, "3.2");
        assert_eq!(restored.get_deleted_tasks().unwrap()[0].display_id, "3.1");
        restored.restore_tasks(&[2]).unwrap();
        assert_eq!(find(&restored, 2).display_id, "3.1");

        let merged = Db::open_in_memory().unwrap();
        assert_eq!(webdav_round(&merged, &mut Some(json)), 3);
        assert_eq!(find(&merged, 1).display_id, "3.2");
        assert_eq!(merged.get_deleted_tasks().unwrap()[0].display_id, "3.1");
    }

    #[test]
    fn preview_never_advances_the_writer_clock_or_link_cursor() {
        let db = Db::open_in_memory().unwrap();
        let ops = serde_json::from_value::<Vec<AgentBatchOp>>(serde_json::json!([
            {"action":"create","ref":"p","title":"项目"},
            {"action":"create","title":"第一步","parent_id":"@p"}
        ])).unwrap();
        db.preview_batch_ops(&ops).unwrap();
        let mut invalid = ops.clone();
        invalid[1].links.parent_id = Some(Some(TaskRef::Alias("@missing".into())));
        assert!(db.preview_batch_ops(&invalid).is_err());
        assert_eq!(db.last_stamp.load(Ordering::SeqCst), 0);
        assert_eq!(db.get_setting("links_changed_at").unwrap(), None);
        assert_eq!(db.execute_batch_ops(&ops).unwrap().created_ids, [1, 2]);
        assert!(db.get_setting("links_changed_at").unwrap().is_some());
        let old = db.get_tasks_delta(None, None).unwrap();
        let mut update = AgentBatchOp {
            action: "update".into(), id: Some(2), ..Default::default()
        };
        update.links.parent_id = Some(None);
        db.execute_batch_ops(&[update]).unwrap();
        let fresh = db.get_tasks_delta(Some(old.generation), Some(old.watermark)).unwrap();
        assert!(fresh.full);
        assert_eq!(fresh.tasks.len(), 2);
        assert!(fresh.tasks.iter().all(|t| t.plan.is_none()));
    }

    #[test]
    fn reorder_moves_all_rows_or_none() {
        let db = Db::open_in_memory().unwrap();
        let a = db.create_task(&input("a", 1, 80.0)).unwrap();
        let b = db.create_task(&input("b", 1, 60.0)).unwrap();

        db.reorder_tasks(&[mv(a.id, 2, 55.0), mv(b.id, 1, 90.0)]).unwrap();
        assert_eq!((find(&db, a.id).quadrant, find(&db, a.id).priority), (2, 55.0));
        assert_eq!((find(&db, b.id).quadrant, find(&db, b.id).priority), (1, 90.0));

        // An unknown id rolls back the whole batch.
        assert!(db.reorder_tasks(&[mv(a.id, 3, 10.0), mv(9999, 1, 50.0)]).is_err());
        assert_eq!(find(&db, a.id).quadrant, 2);

        assert!(db.reorder_tasks(&[mv(a.id, 5, 10.0)]).is_err());
        assert!(db.reorder_tasks(&[mv(a.id, 1, 100.5)]).is_err());
        assert!(db.reorder_tasks(&[mv(a.id, 1, f64::NAN)]).is_err());
        assert!(db.reorder_tasks(&[]).is_ok());
    }

    #[test]
    fn update_task_edits_fields_and_validates() {
        let db = Db::open_in_memory().unwrap();
        let t = db.create_task(&input("old", 1, 50.0)).unwrap();
        let edit = |title: &str, quadrant: i64| TaskUpdate {
            workspace: Default::default(),
            links: Default::default(),
            id: t.id,
            title: title.into(),
            description: "desc".into(),
            quadrant,
            priority: 42.0,
            due_at: Some(1_900_000_000_000),
            recurrence: Some("weekly".into()),
        };
        db.update_task(&edit("  new  ", 3)).unwrap();
        let got = find(&db, t.id);
        assert_eq!((got.title.as_str(), got.quadrant, got.priority), ("new", 3, 42.0));
        assert_eq!(got.description, "desc");
        assert_eq!(got.due_at, Some(1_900_000_000_000));


        assert!(db.update_task(&edit("   ", 3)).is_err());
        assert!(db.update_task(&edit("x", 0)).is_err());
        assert!(db.update_task(&edit(&"长".repeat(2001), 3)).is_err());
        db.delete_task(t.id).unwrap();
        assert!(db.update_task(&edit("gone", 3)).is_err());
    }

    #[test]
    fn get_tasks_breaks_priority_ties_by_id() {
        let db = Db::open_in_memory().unwrap();
        let a = db.create_task(&input("a", 1, 50.0)).unwrap();
        let b = db.create_task(&input("b", 1, 50.0)).unwrap();
        let ids: Vec<i64> = db.get_tasks().unwrap().iter().map(|t| t.id).collect();
        assert_eq!(ids, vec![a.id, b.id]);
    }

    #[test]
    fn board_query_uses_active_index_without_temporary_sort() {
        let db = Db::open_in_memory().unwrap();
        let conn = db.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "EXPLAIN QUERY PLAN SELECT id, title, description, quadrant, priority,
             importance_score, urgency_score, done, created_at, completed_at, due_at
             FROM tasks WHERE deleted_at IS NULL ORDER BY done ASC, priority DESC, id ASC"
        ).unwrap();
        let plan: Vec<String> = stmt.query_map([], |r| r.get(3)).unwrap()
            .collect::<Result<_, _>>().unwrap();
        assert!(plan.iter().any(|line| line.contains("idx_tasks_active_order")), "{plan:?}");
        assert!(!plan.iter().any(|line| line.contains("TEMP B-TREE")), "{plan:?}");
    }

    #[test]
    fn cached_merge_preserves_timestamp_tiebreaks_and_skips_unchanged_rows() {
        let db = Db::open_in_memory().unwrap();
        db.create_task(&input("original", 1, 50.0)).unwrap();
        let mut remote = db.sync_snapshot().unwrap();
        remote[0].updated_at += 10;
        remote[0].updated_by = "device-b".into();
        remote[0].title = "newer".into();
        assert_eq!(db.merge_remote(&remote, SYNC_SCHEMA).unwrap(), 1);
        assert_eq!(db.merge_remote(&remote, SYNC_SCHEMA).unwrap(), 0);
        remote[0].updated_by = "device-a".into();
        remote[0].title = "loser".into();
        assert_eq!(db.merge_remote(&remote, SYNC_SCHEMA).unwrap(), 0);
        remote[0].updated_by = "device-c".into();
        remote[0].title = "winner".into();
        assert_eq!(db.merge_remote(&remote, SYNC_SCHEMA).unwrap(), 1);
        assert_eq!(db.get_tasks().unwrap()[0].title, "winner");
    }

    #[test]
    fn clearing_done_keeps_history_and_can_be_undone() {
        let db = Db::open_in_memory().unwrap();
        let done = db.create_task(&input("done", 2, 50.0)).unwrap();
        let open = db.create_task(&input("open", 2, 40.0)).unwrap();
        db.toggle_done(done.id).unwrap();

        let cleared = db.clear_done().unwrap();
        assert_eq!(cleared, vec![done.id]);
        let visible: Vec<i64> = db.get_tasks().unwrap().iter().map(|t| t.id).collect();
        assert_eq!(visible, vec![open.id]);

        let stats = db.get_stats().unwrap();
        assert_eq!((stats.total, stats.done, stats.pending), (2, 1, 1));
        assert_eq!(stats.by_quadrant[&2].done, 1);
        assert_eq!(stats.recent_completed.last().unwrap().count, 1);

        assert_eq!(db.restore_tasks(&cleared).unwrap(), 1);
        assert!(find(&db, done.id).done);
        assert_eq!(db.restore_tasks(&cleared).unwrap(), 0);
        assert_eq!(db.clear_done().unwrap().len(), 1);
    }

    #[test]
    fn weekly_stats_count_quadrants_and_overdue() {
        let db = Db::open_in_memory().unwrap();
        let q2 = db.create_task(&input("plan", 2, 50.0)).unwrap();
        db.create_task(&input("fire", 1, 50.0)).unwrap();
        let mut late = input("late", 3, 50.0);
        late.due_at = Some(1_000);
        db.create_task(&late).unwrap();
        db.toggle_done(q2.id).unwrap();

        let stats = db.get_stats().unwrap();
        assert_eq!(stats.week_by_quadrant[&2], 1);
        assert_eq!(stats.week_by_quadrant[&1], 0);
        assert_eq!(stats.overdue, 1);
    }

    #[test]
    fn deleted_unfinished_tasks_leave_the_stats() {

        let db = Db::open_in_memory().unwrap();
        let t = db.create_task(&input("drop me", 4, 20.0)).unwrap();
        db.delete_task(t.id).unwrap();
        let stats = db.get_stats().unwrap();
        assert_eq!((stats.total, stats.pending), (0, 0));

        db.restore_tasks(&[t.id]).unwrap();
        assert_eq!(db.get_stats().unwrap().pending, 1);
    }

    fn delta_task(uid: &str, updated_at: i64) -> SyncTask {
        SyncTask {
            workspace: Default::default(),
            links: None,
            uid: uid.into(),
            title: format!("peer {uid}"),
            description: String::new(),
            quadrant: 2,
            priority: 30.0,
            importance_score: 3.0,
            urgency_score: 1.0,
            done: false,
            created_at: 1_700_000_000_000,
            completed_at: None,
            updated_at,
            updated_by: "peer-device".into(),
            deleted_at: None,
            due_at: None,
            recurrence: None,
        }
    }

    #[test]
    #[ignore = "manual timing on a synthetic 10,000-task board"]
    fn benchmark_board_reads() {
        fn measure<T>(name: &str, mut read: impl FnMut() -> T) {
            let mut samples = Vec::new();
            for i in 0..13 {
                let start = std::time::Instant::now();
                std::hint::black_box(read());
                if i >= 2 {
                    samples.push(start.elapsed());
                }
            }
            samples.sort();
            println!("{name}: median {:?}", samples[samples.len() / 2]);
        }
        let db = Db::open_in_memory().unwrap();
        db.conn.lock().unwrap().execute_batch(
            "WITH RECURSIVE ids(i) AS (
                SELECT 1 UNION ALL SELECT i+1 FROM ids WHERE i < 10000
             ) INSERT INTO tasks(id, title, description, quadrant, priority, created_at, updated_at, uid)
               SELECT i, 'task '||i, 'benchmark', i%4+1, (i*86719%1000)/10.0, 1, i, 'uid-'||i FROM ids;
             ANALYZE;"
        ).unwrap();
        let generation = Some(db.generation());
        measure("empty delta", || {
            db.get_tasks_delta(generation, Some(10000)).unwrap()
        });
        measure("one row", || {
            db.get_tasks_delta(generation, Some(9999)).unwrap()
        });
        measure("ball", || db.get_ball_summary().unwrap());
        measure("triage", || db.get_triage().unwrap());
        db.conn
            .lock()
            .unwrap()
            .execute_batch(
                "UPDATE tasks SET links = json_object('parent_uid', 'uid-'||(id-1))
             WHERE id <= 5000 AND id%2 = 0;
             INSERT OR REPLACE INTO settings VALUES ('links_changed_at', '5000');",
            )
            .unwrap();
        measure("one row with 2500 unrelated links", || {
            let delta = db.get_tasks_delta(generation, Some(9999)).unwrap();
            assert!(!delta.full && delta.tasks.len() == 1);
            delta
        });
        measure("ball with links", || db.get_ball_summary().unwrap());
        measure("triage with links", || db.get_triage().unwrap());
    }

    #[test]
    fn task_delta_answers_the_first_read_with_the_whole_board() {
        let db = Db::open_in_memory().unwrap();
        let a = db.create_task(&input("a", 1, 50.0)).unwrap();
        db.create_task(&input("b", 2, 40.0)).unwrap();

        let delta = db.get_tasks_delta(None, None).unwrap();
        assert!(delta.full);
        assert_eq!(delta.tasks.len(), 2);
        assert!(delta.removed.is_empty());
        assert!(delta.watermark > 0);
        assert!(delta.tasks.iter().any(|t| t.id == a.id));
    }

    #[test]
    fn task_delta_carries_only_what_changed() {
        let db = Db::open_in_memory().unwrap();
        let a = db.create_task(&input("a", 1, 50.0)).unwrap();
        let b = db.create_task(&input("b", 1, 40.0)).unwrap();
        let first = db.get_tasks_delta(None, None).unwrap();

        // Nothing happened: an empty payload and a cursor that does not move.
        let idle = db.get_tasks_delta(Some(first.generation), Some(first.watermark)).unwrap();
        assert!(!idle.full);
        assert!(idle.tasks.is_empty() && idle.removed.is_empty());
        assert_eq!(idle.watermark, first.watermark);

        // Two writes inside the same millisecond still get distinct stamps, so the second one
        // cannot hide behind a watermark it shares a timestamp with.
        let edit = |title: &str| TaskUpdate {
            workspace: Default::default(),
            links: Default::default(),
            id: b.id,
            title: title.into(),
            description: String::new(),
            quadrant: 1,
            priority: 40.0,
            due_at: None,
            recurrence: None,
        };
        db.update_task(&edit("b2")).unwrap();
        db.update_task(&edit("b3")).unwrap();
        let edited = db.get_tasks_delta(Some(idle.generation), Some(idle.watermark)).unwrap();
        assert_eq!(edited.tasks.iter().map(|t| t.id).collect::<Vec<_>>(), vec![b.id]);
        assert_eq!(edited.tasks[0].title, "b3");
        assert!(edited.watermark > idle.watermark);

        // A deletion arrives as an id to drop, not as a row.
        db.delete_task(a.id).unwrap();
        let deleted = db.get_tasks_delta(Some(edited.generation), Some(edited.watermark)).unwrap();
        assert_eq!(deleted.removed, vec![a.id]);
        assert!(deleted.tasks.is_empty());
    }

    #[test]
    fn task_delta_preserves_board_order_and_sorted_tombstones() {
        let db = Db::open_in_memory().unwrap();
        let first = db.get_tasks_delta(None, None).unwrap();
        db.create_tasks_batch(&[
            input("low", 1, 10.0),
            input("done", 2, 100.0),
            input("high", 3, 99.0),
            input("tie", 4, 99.0),
            input("deleted", 2, 60.0),
            input("also deleted", 1, 90.0),
        ])
        .unwrap();
        db.set_done(2, true).unwrap();
        db.delete_task(6).unwrap();
        db.delete_task(5).unwrap();
        let delta = db
            .get_tasks_delta(Some(first.generation), Some(first.watermark))
            .unwrap();
        assert!(!delta.full);
        assert_eq!(
            delta.tasks.iter().map(|t| t.id).collect::<Vec<_>>(),
            [3, 4, 1, 2]
        );
        assert_eq!(delta.removed, [5, 6]);
    }

    #[test]
    fn task_delta_invalidates_link_targets_after_link_edits_and_restores() {
        let db = Db::open_in_memory().unwrap();
        let read = |prev: &TaskDelta| {
            db.get_tasks_delta(Some(prev.generation), Some(prev.watermark))
                .unwrap()
        };
        let empty = db.get_tasks_delta(None, None).unwrap();
        db.create_tasks_batch(&[input("parent", 1, 90.0), input("ordinary", 3, 20.0)])
            .unwrap();
        let unlinked = read(&empty);
        assert!(!unlinked.full);
        let mut child = input("child", 2, 30.0);
        child.links.parent_id = Some(Some(TaskRef::Id(1)));
        db.create_task(&child).unwrap();
        let linked = read(&unlinked);
        assert!(linked.full);
        db.toggle_done(2).unwrap();
        let ordinary = read(&linked);
        assert!(!ordinary.full && ordinary.tasks.len() == 1 && ordinary.tasks[0].id == 2);
        // A parent can have incoming links only. Its children retain their own priorities.
        db.reorder_tasks(&[mv(1, 1, 98.0)]).unwrap();
        let reprioritized = read(&ordinary);
        assert!(reprioritized.full);
        let child = reprioritized.tasks.iter().find(|t| t.id == 3).unwrap();
        assert_eq!(child.priority, 30.0);
        assert_eq!(child.plan.as_ref().unwrap().parent_id, Some(1));
        db.delete_task(1).unwrap();
        let deleted = read(&reprioritized);
        assert!(deleted.full && deleted.tasks.iter().all(|t| t.plan.is_none()));
        db.restore_tasks(&[1]).unwrap();
        let restored = read(&deleted);
        assert!(restored.full && restored.tasks.iter().any(|t| t.plan.is_some()));
        db.toggle_done(3).unwrap();
        let finished = read(&restored);
        assert!(finished.full);
        assert!(!planning::blocked(
            finished.tasks.iter().find(|t| t.id == 1).unwrap()
        ));
    }

    #[test]
    fn task_delta_refreshes_incoming_uids_on_bulk_and_external_changes() {
        let path = std::env::temp_dir().join(format!("matrix-delta-{}.db", uuid::Uuid::new_v4()));
        let db = Db::open(path.clone()).unwrap();
        let read = |prev: &TaskDelta| {
            db.get_tasks_delta(Some(prev.generation), Some(prev.watermark))
                .unwrap()
        };
        let first = db.get_tasks_delta(None, None).unwrap();
        db.create_tasks_batch(&[input("target", 1, 90.0), input("other", 3, 20.0)])
            .unwrap();
        let unlinked = read(&first);
        assert!(!unlinked.full);
        // A second writer has no access to the in-process cache. Even if its
        // write is covered by a full read, the next target edit must invalidate.
        let external = Connection::open(&path).unwrap();
        external
            .execute(
                "UPDATE tasks SET links = json_object('depends_on_uids', json_array(
               (SELECT uid FROM tasks WHERE id = 1))) WHERE id = 2",
                [],
            )
            .unwrap();
        drop(external);
        let linked = db.get_tasks_delta(None, None).unwrap();
        db.set_done(1, true).unwrap();
        let completed = read(&linked);
        assert!(completed.full);
        assert!(!planning::blocked(
            completed.tasks.iter().find(|t| t.id == 2).unwrap()
        ));
        let mut backup: BackupData = serde_json::from_str(&db.export_all().unwrap()).unwrap();
        for task in &mut backup.tasks {
            task.links = None;
        }
        db.import_backup(&backup).unwrap();
        let imported = read(&completed);
        assert!(imported.full);
        db.set_done(1, false).unwrap();
        assert!(!read(&imported).full);
        drop(db);
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn task_delta_falls_back_to_a_full_snapshot_after_a_bulk_rewrite() {
        let db = Db::open_in_memory().unwrap();
        let a = db.create_task(&input("a", 1, 50.0)).unwrap();
        let first = db.get_tasks_delta(None, None).unwrap();

        // A restore replaces the table with rows that keep their original timestamps, which a
        // cursor taken before it cannot describe.
        let backup = db.export_all().unwrap();
        db.import_all(&backup).unwrap();

        let after = db.get_tasks_delta(Some(first.generation), Some(first.watermark)).unwrap();
        assert!(after.full);
        assert_eq!(after.tasks.len(), 1);
        assert_eq!(after.tasks[0].id, a.id);

        // The cursor is usable again from the fresh snapshot.
        let idle = db.get_tasks_delta(Some(after.generation), Some(after.watermark)).unwrap();
        assert!(!idle.full && idle.tasks.is_empty());
    }

    #[test]
    fn task_delta_keeps_working_after_a_merge_from_a_future_clock() {
        let db = Db::open_in_memory().unwrap();
        db.create_task(&input("local", 1, 50.0)).unwrap();
        // A peer whose clock runs ahead of ours.
        let ahead = 4_000_000_000_000i64;
        assert_eq!(db.merge_remote(&[delta_task("peer-device-1", ahead)], SYNC_SCHEMA).unwrap(), 1);

        let full = db.get_tasks_delta(None, None).unwrap();
        assert!(full.full);
        assert_eq!(full.tasks.len(), 2);
        assert_eq!(full.watermark, ahead);

        // A local write afterwards must still be newer than the peer's stamp.
        let local = db.create_task(&input("after", 1, 30.0)).unwrap();
        let delta = db.get_tasks_delta(Some(full.generation), Some(full.watermark)).unwrap();
        assert_eq!(delta.tasks.iter().map(|t| t.id).collect::<Vec<_>>(), vec![local.id]);
        assert!(delta.watermark > ahead);
    }

    #[test]
    fn merge_accepts_a_history_larger_than_one_chunk() {
        let db = Db::open_in_memory().unwrap();
        // Split over several merge chunks: a long history must not be rejected any more.
        let incoming: Vec<SyncTask> = (0..4_500)
            .map(|i| SyncTask {
                workspace: Default::default(),
                links: None,
                uid: format!("uid-{i:08}"),
                title: format!("task {i}"),
                description: String::new(),
                quadrant: 1,
                priority: 50.0,
                importance_score: 3.0,
                urgency_score: 3.0,
                done: false,
                created_at: 1_700_000_000_000,
                completed_at: None,
                updated_at: 1_700_000_000_000,
                updated_by: "peer-device".into(),
                deleted_at: None,
                due_at: None,
                recurrence: None,
            })
            .collect();
        assert_eq!(db.merge_remote(&incoming, SYNC_SCHEMA).unwrap(), incoming.len());
        assert_eq!(db.sync_snapshot().unwrap().len(), incoming.len());
    }

    #[test]
    fn old_unfinished_tombstones_are_pruned_but_finished_ones_stay() {
        let db = Db::open_in_memory().unwrap();
        let abandoned = db.create_task(&input("abandoned", 1, 50.0)).unwrap();
        let finished = db.create_task(&input("finished", 1, 40.0)).unwrap();
        db.delete_task(abandoned.id).unwrap();
        db.toggle_done(finished.id).unwrap();
        db.delete_task(finished.id).unwrap();

        let old = Utc::now().timestamp_millis() - 400 * 24 * 60 * 60 * 1000;
        {
            let conn = db.conn.lock().unwrap();
            conn.execute("UPDATE tasks SET deleted_at = ?1", params![old]).unwrap();
            prune_tombstones(&conn).unwrap();
        }

        let uids: Vec<String> = db.sync_snapshot().unwrap().into_iter().map(|t| t.uid).collect();
        assert_eq!(uids.len(), 1, "the abandoned tombstone should be gone");
        assert!(db.get_stats().unwrap().done == 1, "completion history is kept");
    }

    #[test]
    fn saving_an_empty_secret_keeps_the_saved_one() {
        let db = Db::open_in_memory().unwrap();
        assert!(!db.sync_secret_configured().unwrap());
        assert!(db.save_sync_config("", 47321).is_err());

        let value = uuid::Uuid::new_v4().to_string();
        db.save_sync_config(&value, 47321).unwrap();
        assert!(db.sync_secret_configured().unwrap());
        // Saving the port from the settings page must not require re-typing the secret.
        db.save_sync_config("", 48000).unwrap();
        assert_eq!(db.sync_port().unwrap(), 48000);
        assert_eq!(db.require_sync_secret().unwrap(), value);
    }

    #[test]
    fn remote_ai_config_wins_only_when_newer() {
        let db = Db::open_in_memory().unwrap();
        // 本机先没配置：对端的配置会被采纳
        assert!(db.adopt_remote_ai(&SyncAiSettings {
            provider: "openai".into(),
            base_url: "http://localhost:11434/v1".into(),
            model: "qwen2.5:7b".into(),
            capabilities: String::new(),
            api_key: None,
            saved_at: 1000,
        })
        .unwrap());
        let (provider, base_url, model, saved_at) = db.ai_config_snapshot().unwrap();
        assert_eq!((provider.as_str(), base_url.as_str(), model.as_str(), saved_at),
                   ("openai", "http://localhost:11434/v1", "qwen2.5:7b", 1000));
        assert_eq!(
            db.get_setting("ai_profile_openai_base_url").unwrap().as_deref(),
            Some("http://localhost:11434/v1")
        );
        assert_eq!(
            db.get_setting("ai_profile_openai_model").unwrap().as_deref(),
            Some("qwen2.5:7b")
        );

        // 对端更旧：不动本机
        assert!(!db.adopt_remote_ai(&SyncAiSettings {
            provider: "jevai".into(),
            base_url: String::new(),
            model: String::new(),
            capabilities: String::new(),
            api_key: None,
            saved_at: 500,
        })
        .unwrap());
        assert_eq!(db.ai_config_snapshot().unwrap().0, "openai");

        // 对端更新：采纳
        assert!(db.adopt_remote_ai(&SyncAiSettings {
            provider: "jevai".into(),
            base_url: String::new(),
            model: String::new(),
            capabilities: String::new(),
            api_key: None,
            saved_at: 2000,
        })
        .unwrap());
        assert_eq!(db.ai_config_snapshot().unwrap().0, "jevai");
    }

    #[test]
    fn ai_key_sync_can_be_turned_off() {
        let db = Db::open_in_memory().unwrap();
        assert!(db.sync_ai_key_enabled().unwrap(), "默认开启");
        db.set_sync_ai_key(false).unwrap();
        assert!(!db.sync_ai_key_enabled().unwrap());
        db.set_sync_ai_key(true).unwrap();
        assert!(db.sync_ai_key_enabled().unwrap());
    }

    #[test]
    fn duplicate_uids_are_repaired_before_the_unique_index() {
        let db = Db::open_in_memory().unwrap();
        let a = db.create_task(&input("a", 1, 50.0)).unwrap();
        let b = db.create_task(&input("b", 1, 40.0)).unwrap();
        {
            // A database written by an older build (or edited by hand) may hold duplicates.
            let conn = db.conn.lock().unwrap();
            conn.execute("DROP INDEX idx_tasks_uid", []).unwrap();
            conn.execute(
                "UPDATE tasks SET uid = 'duplicated-uid' WHERE id IN (?1, ?2)",
                params![a.id, b.id],
            )
            .unwrap();
            assert_eq!(duplicate_uid_rows(&conn).unwrap().len(), 1);
        }
        // migrate() re-mints the loser instead of failing to create the unique index.
        db.migrate().unwrap();
        let uids: Vec<String> = db
            .sync_snapshot()
            .unwrap()
            .into_iter()
            .map(|t| t.uid)
            .collect();
        assert_eq!(uids.len(), 2);
        assert_ne!(uids[0], uids[1]);
    }

    #[test]
    fn failed_import_leaves_existing_tasks_untouched() {
        let db = Db::open_in_memory().unwrap();
        db.create_task(&input("keep", 1, 70.0)).unwrap();
        let good = db.export_all().unwrap();

        let mut bad: serde_json::Value = serde_json::from_str(&good).unwrap();
        bad["tasks"][0]["quadrant"] = serde_json::json!(7);
        assert!(db.import_all(&bad.to_string()).is_err());
        assert_eq!(db.get_tasks().unwrap().len(), 1);

        assert_eq!(db.import_all(&good).unwrap(), 1);
        assert_eq!(db.get_tasks().unwrap()[0].title, "keep");
    }

    #[test]
    fn sync_merge_keeps_the_newest_version() {
        let db = Db::open_in_memory().unwrap();
        db.create_task(&input("local", 1, 50.0)).unwrap();
        let mut remote = db.sync_snapshot().unwrap().remove(0);

        remote.title = "remote".into();
        remote.updated_at += 10;
        remote.updated_by = "peer-device".into();
        assert_eq!(db.merge_remote(std::slice::from_ref(&remote), SYNC_SCHEMA).unwrap(), 1);
        assert_eq!(db.get_tasks().unwrap()[0].title, "remote");

        let mut stale = remote.clone();
        stale.title = "stale".into();
        stale.updated_at -= 100;
        assert_eq!(db.merge_remote(&[stale], SYNC_SCHEMA).unwrap(), 0);
        assert_eq!(db.get_tasks().unwrap()[0].title, "remote");
    }

    #[test]
    fn old_peers_do_not_clear_due_dates() {
        let db = Db::open_in_memory().unwrap();
        let mut due = input("due", 1, 50.0);
        due.due_at = Some(1_900_000_000_000);
        db.create_task(&due).unwrap();

        // A pre-due-date peer edits the title; its payload has no due_at.
        let mut remote = db.sync_snapshot().unwrap().remove(0);
        remote.title = "edited on old peer".into();
        remote.due_at = None;
        remote.updated_at += 10;
        db.merge_remote(std::slice::from_ref(&remote), 0).unwrap();
        let t = db.get_tasks().unwrap().remove(0);
        assert_eq!((t.title.as_str(), t.due_at), ("edited on old peer", Some(1_900_000_000_000)));

        // A current peer clearing the date does clear it.
        remote.updated_at += 10;
        db.merge_remote(&[remote], SYNC_SCHEMA).unwrap();
        assert_eq!(db.get_tasks().unwrap()[0].due_at, None);
    }

    /// Database-only round trip. Conditional HTTP and retries are tested in webdav/tests.rs.
    fn webdav_round(db: &Db, file: &mut Option<String>) -> usize {
        let (incoming, schema, _ai,workspace) = parse_webdav_payload(file.as_deref()).unwrap();
        let applied = db.merge_workspace(&incoming, schema,&workspace).unwrap();
        let envelope = SyncEnvelope {
            workspace:db.sync_workspace(0).unwrap(),
            device_id: db.device_id().unwrap(),
            tasks: db.sync_snapshot().unwrap(),
            schema: SYNC_SCHEMA,
            ai: None,
            watermark: db.sync_watermark().unwrap(),
            since: None,
            full: true,
            delta_supported: true,
        };
        *file = Some(serde_json::to_string(&envelope).unwrap());
        applied
    }

    fn titles(db: &Db) -> Vec<String> {
        let mut t: Vec<String> = db.get_tasks().unwrap().into_iter().map(|t| t.title).collect();
        t.sort();
        t
    }

    #[test]
    fn webdav_sync_merges_instead_of_overwriting() {
        let a = Db::open_in_memory().unwrap();
        let b = Db::open_in_memory().unwrap();
        let mut file = None;

        // Missing remote file is an empty remote, not an error.
        a.create_task(&input("from a", 1, 50.0)).unwrap();
        assert_eq!(webdav_round(&a, &mut file), 0);

        // B has its own task; neither side loses anything.
        b.create_task(&input("from b", 2, 50.0)).unwrap();
        assert_eq!(webdav_round(&b, &mut file), 1);
        assert_eq!(webdav_round(&a, &mut file), 1);
        assert_eq!(titles(&a), vec!["from a", "from b"]);
        assert_eq!(titles(&b), vec!["from a", "from b"]);
    }

    #[test]
    fn webdav_sync_keeps_newest_edit_and_tombstones() {
        let a = Db::open_in_memory().unwrap();
        let b = Db::open_in_memory().unwrap();
        let mut file = None;
        a.create_task(&input("shared", 1, 50.0)).unwrap();
        a.create_task(&input("doomed", 1, 40.0)).unwrap();
        webdav_round(&a, &mut file);
        webdav_round(&b, &mut file);

        // Both edit "shared"; B's edit is newer. A deletes "doomed".
        let mut snap = a.sync_snapshot().unwrap();
        snap.sort_by(|x, y| x.title.cmp(&y.title));
        let (mut doomed, mut shared) = (snap[0].clone(), snap[1].clone());
        shared.title = "old edit on a".into();
        shared.updated_at += 10;
        a.merge_remote(&[shared.clone()], SYNC_SCHEMA).unwrap();
        shared.title = "new edit on b".into();
        shared.updated_at += 10;
        b.merge_remote(&[shared], SYNC_SCHEMA).unwrap();
        doomed.deleted_at = Some(doomed.updated_at + 10);
        doomed.updated_at += 10;
        a.merge_remote(&[doomed], SYNC_SCHEMA).unwrap();

        webdav_round(&a, &mut file);
        webdav_round(&b, &mut file);
        webdav_round(&a, &mut file);
        assert_eq!(titles(&a), vec!["new edit on b"]);
        assert_eq!(titles(&b), vec!["new edit on b"]);
    }

    #[test]
    fn webdav_legacy_backup_merges_without_clearing_due_dates() {
        let db = Db::open_in_memory().unwrap();
        let mut due = input("due", 1, 50.0);
        due.due_at = Some(1_900_000_000_000);
        db.create_task(&due).unwrap();

        // An old build uploaded BackupData (no schema, no due_at) with a newer title.
        let mut legacy: serde_json::Value = serde_json::from_str(&db.export_all().unwrap()).unwrap();
        let task = &mut legacy["tasks"][0];
        task["title"] = "edited on old build".into();
        task["updated_at"] = (task["updated_at"].as_i64().unwrap() + 10).into();
        task.as_object_mut().unwrap().remove("due_at");
        let legacy = legacy.to_string();

        let (incoming, schema, _ai,_) = parse_webdav_payload(Some(&legacy)).unwrap();
        assert_eq!(schema, 0);
        db.merge_remote(&incoming, schema).unwrap();
        let t = db.get_tasks().unwrap().remove(0);
        assert_eq!((t.title.as_str(), t.due_at), ("edited on old build", Some(1_900_000_000_000)));

        // Restore still accepts the legacy format.
        assert_eq!(db.restore_webdav(&legacy).unwrap(), 1);
    }

    #[test]
    fn webdav_restore_keeps_tombstones() {
        let a = Db::open_in_memory().unwrap();
        let t = a.create_task(&input("gone", 1, 50.0)).unwrap();
        a.create_task(&input("kept", 1, 40.0)).unwrap();
        a.delete_task(t.id).unwrap();
        let mut file = None;
        webdav_round(&a, &mut file);

        let b = Db::open_in_memory().unwrap();
        assert_eq!(b.restore_webdav(file.as_deref().unwrap()).unwrap(), 1);
        assert_eq!(titles(&b), vec!["kept"]);
        assert_eq!(b.sync_snapshot().unwrap().len(), 2);
    }

    #[test]
    fn create_tasks_batch_is_atomic_and_validates_all_inputs() {
        let db = Db::open_in_memory().unwrap();
        assert!(db.create_tasks_batch(&[]).unwrap().is_empty());

        // Invalid second task must reject the whole batch before writing anything.
        let bad = vec![input("valid", 1, 80.0), input("   ", 2, 50.0)];
        assert!(db.create_tasks_batch(&bad).is_err());
        assert!(db.get_tasks().unwrap().is_empty());

        let good = vec![
            input("  first  ", 1, 90.0),
            input("second", 2, 60.0),
            input("third", 3, 40.0),
        ];
        let created = db.create_tasks_batch(&good).unwrap();
        assert_eq!(created.len(), 3);
        assert_eq!(created[0].title, "first");
        assert_eq!(created[1].title, "second");
        assert_eq!(created[2].title, "third");
        assert!(created[0].id < created[1].id && created[1].id < created[2].id);
        assert_eq!(db.get_tasks().unwrap().len(), 3);
    }

    #[test]
    fn get_tasks_by_ids_preserves_order_and_skips_missing_or_deleted() {
        let db = Db::open_in_memory().unwrap();
        assert!(db.get_tasks_by_ids(&[]).unwrap().is_empty());

        let a = db.create_task(&input("a", 1, 50.0)).unwrap();
        let b = db.create_task(&input("b", 2, 60.0)).unwrap();
        let c = db.create_task(&input("c", 3, 70.0)).unwrap();
        db.delete_task(b.id).unwrap();

        let got = db.get_tasks_by_ids(&[c.id, 9999, b.id, a.id]).unwrap();
        let got_ids: Vec<i64> = got.iter().map(|t| t.id).collect();
        assert_eq!(got_ids, vec![c.id, a.id]);
    }

    #[test]
    fn settings_batch_write_and_full_snapshot_read() {
        let db = Db::open_in_memory().unwrap();
        db.set_settings_batch(&[]).unwrap();
        db.set_settings_batch(&[("k1", "v1"), ("k2", "v2"), ("theme", "dark")])
            .unwrap();
        db.set_settings_batch(&[("k2", "v2-updated"), ("k3", "v3")])
            .unwrap();

        let all = db.get_all_settings().unwrap();
        assert_eq!(all.get("k1").map(String::as_str), Some("v1"));
        assert_eq!(all.get("k2").map(String::as_str), Some("v2-updated"));
        assert_eq!(all.get("k3").map(String::as_str), Some("v3"));
        assert_eq!(all.get("theme").map(String::as_str), Some("dark"));
    }

    #[test]
    fn get_pending_tasks_filters_out_done_and_deleted_in_board_order() {
        let db = Db::open_in_memory().unwrap();
        let low = db.create_task(&input("low", 2, 30.0)).unwrap();
        let high = db.create_task(&input("high", 1, 90.0)).unwrap();
        let done = db.create_task(&input("done", 1, 95.0)).unwrap();
        let deleted = db.create_task(&input("deleted", 1, 99.0)).unwrap();

        db.set_done(done.id, true).unwrap();
        db.delete_task(deleted.id).unwrap();

        let pending = db.get_pending_tasks().unwrap();
        let ids: Vec<i64> = pending.iter().map(|t| t.id).collect();
        assert_eq!(ids, vec![high.id, low.id]);
        assert!(pending.iter().all(|t| !t.done));
    }

    #[test]
    fn new_indexes_exist_and_explain_query_plan_uses_them() {
        let db = Db::open_in_memory().unwrap();
        // Seed realistic rows so SQLite's planner statistics reflect partial-index selectivity.
        let mut batch = Vec::new();
        for i in 0..30 {
            batch.push(input(&format!("open-{i}"), 2, 50.0));
        }
        for i in 0..3 {
            let mut t = input(&format!("due-{i}"), 1, 80.0);
            t.due_at = Some(500 + i);
            batch.push(t);
        }
        db.create_tasks_batch(&batch).unwrap();

        let conn = db.conn.lock().unwrap();
        conn.execute_batch("ANALYZE;").unwrap();

        for idx in [
            "idx_tasks_updated_at",
            "idx_tasks_overdue",
            "idx_feedback_created_at",
        ] {
            assert!(has_index(&conn, idx).unwrap(), "missing index {idx}");
        }

        let explain = |sql: &str| -> Vec<String> {
            let mut stmt = conn.prepare(&format!("EXPLAIN QUERY PLAN {sql}")).unwrap();
            stmt.query_map([], |r| r.get::<_, String>(3))
                .unwrap()
                .collect::<Result<Vec<_>, _>>()
                .unwrap()
        };

        let updated_plan = explain("SELECT MAX(COALESCE((SELECT MAX(updated_at) FROM tasks),0),
        COALESCE((SELECT MAX(updated_at) FROM task_groups),0),COALESCE((SELECT MAX(updated_at) FROM task_comments),0))");
        assert!(
            updated_plan.iter().any(|l| l.contains("idx_tasks_updated_at")),
            "{updated_plan:?}"
        );
        for query in [
            format!("SELECT {TASK_COLUMNS} {DELTA_ROWS} {TASK_ORDER}"),
            DELTA_REMOVED.to_string(),
        ] {
            let delta = explain(&query.replace("?1", "1000"));
            assert!(
                delta
                    .iter()
                    .any(|line| line.contains("SEARCH tasks USING INDEX idx_tasks_updated_at")),
                "{delta:?}"
            );
        }

        let overdue_plan = explain(
            "SELECT COUNT(*) FROM tasks
             WHERE done = 0 AND deleted_at IS NULL AND due_at IS NOT NULL AND due_at < 1000",
        );
        assert!(
            overdue_plan.iter().any(|l| l.contains("idx_tasks_overdue")),
            "{overdue_plan:?}"
        );

        let feedback_plan = explain(
            "SELECT id, task_title FROM feedback ORDER BY created_at DESC LIMIT 10",
        );
        assert!(
            feedback_plan.iter().any(|l| l.contains("idx_feedback_created_at")),
            "{feedback_plan:?}"
        );
        assert!(
            !feedback_plan.iter().any(|l| l.contains("TEMP B-TREE")),
            "{feedback_plan:?}"
        );

        let pending_plan = explain(
            "SELECT id, title, description, quadrant, priority,
                    importance_score, urgency_score, done, created_at, completed_at, due_at
             FROM tasks WHERE deleted_at IS NULL AND done = 0 ORDER BY done ASC, priority DESC, id ASC",
        );
        assert!(
            pending_plan.iter().any(|l| l.contains("idx_tasks_active_order")),
            "{pending_plan:?}"
        );
        assert!(
            !pending_plan.iter().any(|l| l.contains("TEMP B-TREE")),
            "{pending_plan:?}"
        );
    }

    #[test]
    fn learning_stats_single_pass_computes_accuracy_and_bias() {
        let db = Db::open_in_memory().unwrap();
        let empty = db.get_learning_stats().unwrap();
        assert_eq!(empty.total_corrections, 0);
        assert_eq!(empty.accuracy_rate, 1.0);

        db.record_feedback("t1", 2.0, 2.0, 2, 3.0, 2.0, 2).unwrap();
        db.record_feedback("t2", 2.0, 1.0, 4, 3.0, 3.0, 1).unwrap();
        let stats = db.get_learning_stats().unwrap();
        assert_eq!(stats.total_corrections, 2);
        assert!((stats.accuracy_rate - 0.5).abs() < 1e-9);
        assert!(stats.importance_bias > 0.0);
        assert!(stats.urgency_bias > 0.0);
        assert_eq!(stats.recent_corrections.len(), 2);
    }

    #[test]
    fn device_id_cache_returns_consistent_id() {
        let db = Db::open_in_memory().unwrap();
        let first = db.device_id().unwrap();
        assert!(!first.is_empty());
        assert_eq!(db.device_id().unwrap(), first);
        assert_eq!(db.get_setting("device_id").unwrap().as_deref(), Some(first.as_str()));
    }

    #[test]
    fn normalize_recurrence_validates_and_normalizes() {
        assert_eq!(normalize_recurrence(None).unwrap(), None);
        assert_eq!(normalize_recurrence(Some("   ")).unwrap(), None);
        assert_eq!(normalize_recurrence(Some("DAILY")).unwrap().as_deref(), Some("daily"));
        assert_eq!(normalize_recurrence(Some("weekly")).unwrap().as_deref(), Some("weekly"));
        assert_eq!(normalize_recurrence(Some("Monthly")).unwrap().as_deref(), Some("monthly"));
        assert_eq!(normalize_recurrence(Some("every:07")).unwrap().as_deref(), Some("every:7"));
        assert_eq!(normalize_recurrence(Some("every:365")).unwrap().as_deref(), Some("every:365"));
        assert!(normalize_recurrence(Some("every:0")).is_err());
        assert!(normalize_recurrence(Some("every:366")).is_err());
        assert!(normalize_recurrence(Some("yearly")).is_err());
    }

    #[test]
    fn next_recurrence_due_at_handles_month_end_and_far_overdue() {
        // Jan 31 -> Feb 28 (non-leap year 2025) preserving local time.
        let jan31 = local_datetime_ms(
            NaiveDate::from_ymd_opt(2025, 1, 31).unwrap(),
            NaiveTime::from_hms_opt(18, 30, 0).unwrap(),
        )
        .unwrap();
        let now = jan31 + 1000;
        let next = next_recurrence_due_at(Some(jan31), "monthly", now).unwrap();
        let next_dt = Local.timestamp_millis_opt(next).single().unwrap();
        assert_eq!(next_dt.date_naive(), NaiveDate::from_ymd_opt(2025, 2, 28).unwrap());
        assert_eq!(next_dt.time(), NaiveTime::from_hms_opt(18, 30, 0).unwrap());

        // Far overdue daily task skips past missed cycles into the future.
        let old_due = local_datetime_ms(
            NaiveDate::from_ymd_opt(2024, 1, 1).unwrap(),
            NaiveTime::from_hms_opt(9, 0, 0).unwrap(),
        )
        .unwrap();
        let far_now = local_datetime_ms(
            NaiveDate::from_ymd_opt(2025, 6, 15).unwrap(),
            NaiveTime::from_hms_opt(12, 0, 0).unwrap(),
        )
        .unwrap();
        let next_daily = next_recurrence_due_at(Some(old_due), "daily", far_now).unwrap();
        assert!(next_daily > far_now);
        let ndt = Local.timestamp_millis_opt(next_daily).single().unwrap();
        assert_eq!(ndt.date_naive(), NaiveDate::from_ymd_opt(2025, 6, 16).unwrap());
        assert_eq!(ndt.time(), NaiveTime::from_hms_opt(9, 0, 0).unwrap());

        // No due_at defaults to local 23:59 of next period.
        let no_due_next = next_recurrence_due_at(None, "every:3", far_now).unwrap();
        assert!(no_due_next > far_now);
        let ndt2 = Local.timestamp_millis_opt(no_due_next).single().unwrap();
        assert_eq!(ndt2.date_naive(), NaiveDate::from_ymd_opt(2025, 6, 18).unwrap());
        assert_eq!(ndt2.time(), NaiveTime::from_hms_opt(23, 59, 0).unwrap());
    }

    #[test]
    fn completing_recurring_task_spawns_once_and_is_idempotent() {
        let db = Db::open_in_memory().unwrap();
        let mut t_in = input("写周报", 2, 70.0);
        t_in.recurrence = Some("weekly".into());
        let future_due = Utc::now().timestamp_millis() + 3_600_000;
        t_in.due_at = Some(future_due);
        let parent = db.create_task(&t_in).unwrap();
        assert_eq!(parent.recurrence.as_deref(), Some("weekly"));

        // Completing generates the next occurrence in one transaction.
        let spawned = db.toggle_done(parent.id).unwrap().expect("should spawn next task");
        assert_ne!(spawned.id, parent.id);
        assert!(!spawned.done);
        assert_eq!(spawned.title, "写周报");
        assert_eq!(spawned.quadrant, 2);
        assert_eq!(spawned.recurrence.as_deref(), Some("weekly"));
        assert!(spawned.due_at.unwrap() > future_due);
        assert_eq!(db.get_tasks().unwrap().len(), 2);

        // Undoing parent must not delete the spawned occurrence.
        assert!(db.set_done(parent.id, false).unwrap().is_none());
        assert_eq!(db.get_tasks().unwrap().len(), 2);

        // Re-completing parent must not spawn a duplicate (deterministic uid check).
        assert!(db.set_done(parent.id, true).unwrap().is_none());
        assert_eq!(db.get_tasks().unwrap().len(), 2);
    }

    #[test]
    fn old_peers_do_not_clear_recurrence() {
        let db = Db::open_in_memory().unwrap();
        let mut rec = input("每月复盘", 2, 60.0);
        rec.recurrence = Some("monthly".into());
        db.create_task(&rec).unwrap();

        let mut remote = db.sync_snapshot().unwrap().remove(0);
        remote.title = "老端改名".into();
        remote.recurrence = None;
        remote.updated_at += 10;
        // Schema 1 peer predates recurrence and must preserve local recurrence.
        db.merge_remote(std::slice::from_ref(&remote), 1).unwrap();
        let got = db.get_tasks().unwrap().remove(0);
        assert_eq!(got.title, "老端改名");
        assert_eq!(got.recurrence.as_deref(), Some("monthly"));

        // Schema 2 peer clearing recurrence does clear it.
        remote.updated_at += 10;
        db.merge_remote(&[remote], SYNC_SCHEMA).unwrap();
        assert_eq!(db.get_tasks().unwrap()[0].recurrence, None);
    }

    #[test]
    fn delta_sync_snapshot_since_and_peer_cursors() {
        let db = Db::open_in_memory().unwrap();
        let a = db.create_task(&input("a", 1, 50.0)).unwrap();
        let wm1 = db.sync_watermark().unwrap();
        let b = db.create_task(&input("b", 2, 60.0)).unwrap();
        let wm2 = db.sync_watermark().unwrap();
        assert!(wm2 > wm1);

        let slice = db.sync_snapshot_since(wm1).unwrap();
        assert_eq!(slice.len(), 1);
        assert_eq!(slice[0].title, "b");

        // Deleting a task shows up as a tombstone in the delta slice.
        db.delete_task(a.id).unwrap();
        let del_slice = db.sync_snapshot_since(wm2).unwrap();
        assert_eq!(del_slice.len(), 1);
        assert!(del_slice[0].deleted_at.is_some());
        let _ = b;

        // Peer cursor persistence and reset on full restore.
        let cursor = SyncPeerCursor {
            device_id: "peer-1".into(),
            last_local_watermark: wm2,
            last_remote_watermark: 12345,
            last_local_generation: db.sync_generation(),
            last_sync_at: 99999,
        };
        db.save_peer_cursor(&cursor).unwrap();
        assert_eq!(db.get_peer_cursor("peer-1").unwrap(), Some(cursor));

        let backup = db.export_all().unwrap();
        db.import_all(&backup).unwrap();
        assert_eq!(db.get_peer_cursor("peer-1").unwrap(), None);
    }

    #[test]
    fn ball_keeps_legacy_order_without_loading_links() {
        let db = Db::open_in_memory().unwrap();
        assert!(db.get_ball_summary().unwrap().top_tasks.is_empty());
        let now = Utc::now().timestamp_millis();
        db.conn
            .lock()
            .unwrap()
            .execute(
                "WITH RECURSIVE ids(i) AS (
                SELECT 1 UNION ALL SELECT i+1 FROM ids WHERE i < 1500
             ) INSERT INTO tasks(id, title, description, quadrant, priority, created_at, updated_at,
                                 uid, done, deleted_at, due_at, links)
               SELECT i, 'task '||i, 'long description '||i, i%4+1, (i*73)%101, 1, i, 'uid-'||i,
                      i%13=0, CASE WHEN i%17=0 THEN 1 END,
                      CASE WHEN i%7=0 THEN 1000 WHEN i%11=0 THEN ?1 END,
                      CASE WHEN i%3=0 THEN json_object('parent_uid', 'uid-'||(i-1)) END
               FROM ids",
                [now + 3_600_000],
            )
            .unwrap();
        let all = db.get_pending_tasks().unwrap();
        let ball = db.get_ball_summary().unwrap();
        assert_eq!(ball.total_pending, all.len());
        assert_eq!(
            ball.q1_pending,
            all.iter().filter(|t| t.quadrant == 1).count()
        );
        assert_eq!(
            ball.overdue,
            all.iter()
                .filter(|t| t.due_at.is_some_and(|d| d < now))
                .count()
        );
        let mut expected = all;
        expected.sort_by(|a, b| {
            b.due_at.is_some_and(|d| d < now).cmp(&a.due_at.is_some_and(|d| d < now))
                .then_with(|| a.quadrant.cmp(&b.quadrant))
                .then_with(|| b.priority.total_cmp(&a.priority))
                .then_with(|| a.id.cmp(&b.id))
        });
        assert_eq!(
            ball.top_tasks.iter().map(|t| t.id).collect::<Vec<_>>(),
            expected[..3].iter().map(|t| t.id).collect::<Vec<_>>()
        );
        assert!(ball.top_tasks.iter().all(|t| t.plan.is_none()));
    }

    #[test]
    fn delete_tasks_batch_and_clear_feedback_and_triage_and_ball_summary() {
        let db = Db::open_in_memory().unwrap();
        let now = Utc::now().timestamp_millis();

        let mut overdue_q1 = input("overdue-q1", 1, 90.0);
        overdue_q1.due_at = Some(now - 3_600_000);
        let t1 = db.create_task(&overdue_q1).unwrap();

        let mut soon_q2 = input("soon-q2", 2, 60.0);
        soon_q2.due_at = Some(now + 6 * 3_600_000);
        let t2 = db.create_task(&soon_q2).unwrap();

        let t3 = db.create_task(&input("plain-q3", 3, 40.0)).unwrap();

        // Ball summary prioritizes overdue + Q1 and caps top_tasks to 3.
        let ball = db.get_ball_summary().unwrap();
        assert_eq!(ball.q1_pending, 1);
        assert_eq!(ball.overdue, 1);
        assert_eq!(ball.total_pending, 3);
        assert_eq!(ball.top_tasks[0].id, t1.id);

        // Daily triage classifies overdue and Q2->Q1 promotion candidate.
        let triage = db.get_triage().unwrap();
        assert_eq!(triage.overdue.len(), 1);
        assert_eq!(triage.promote_candidates.len(), 1);
        assert_eq!(triage.promote_candidates[0].task.id, t2.id);
        assert_eq!(triage.promote_candidates[0].suggested_quadrant, 1);
        assert_eq!(triage.q1_focus.len(), 1);
        assert_eq!(triage.total_actionable, 2);

        // Batch delete + undo restore.
        let deleted = db.delete_tasks_batch(&[t2.id, t3.id, 999_999]).unwrap();
        assert_eq!(deleted, vec![t2.id, t3.id]);
        assert_eq!(db.get_tasks().unwrap().len(), 1);
        assert_eq!(db.restore_tasks(&deleted).unwrap(), 2);
        assert_eq!(db.get_tasks().unwrap().len(), 3);

        // Clear feedback resets learning stats.
        db.record_feedback("task", 2.0, 2.0, 4, 4.0, 4.0, 1).unwrap();
        assert_eq!(db.get_learning_stats().unwrap().total_corrections, 1);
        assert_eq!(db.clear_feedback().unwrap(), 1);
        assert_eq!(db.get_learning_stats().unwrap().total_corrections, 0);
    }

    #[test]
    fn analytics_and_deleted_tasks_compute_rich_metrics() {
        let db = Db::open_in_memory().unwrap();
        let now = Utc::now().timestamp_millis();

        // Completed on-time task in Q1.
        let mut on_time = input("on-time-q1", 1, 90.0);
        on_time.due_at = Some(now + 2 * 3_600_000);
        let t_done = db.create_task(&on_time).unwrap();
        db.set_done(t_done.id, true).unwrap();

        // Active recurring task in Q2.
        let mut rec = input("weekly-q2", 2, 70.0);
        rec.recurrence = Some("weekly".into());
        let _t_rec = db.create_task(&rec).unwrap();

        // Soft-deleted trash task.
        let t_del = db.create_task(&input("trash-q4", 4, 20.0)).unwrap();
        db.delete_task(t_del.id).unwrap();

        // Make one Q2 task stale (10 days old).
        let t_stale = db.create_task(&input("stale-q2", 2, 50.0)).unwrap();
        {
            let conn = db.conn.lock().unwrap();
            conn.execute(
                "UPDATE tasks SET created_at = ?1 WHERE id = ?2",
                params![now - 10 * 86_400_000, t_stale.id],
            )
            .unwrap();
        }

        let deleted = db.get_deleted_tasks().unwrap();
        assert_eq!(deleted.len(), 1);
        assert_eq!(deleted[0].id, t_del.id);

        let a = db.get_analytics(14, 7).unwrap();
        assert_eq!(a.window_days, 14);
        assert_eq!(a.daily_series.len(), 14);
        assert_eq!(a.completed_in_window, 1);
        assert_eq!(a.on_time_total, 1);
        assert_eq!(a.on_time_count, 1);
        assert_eq!(a.on_time_rate, Some(1.0));
        assert_eq!(a.current_streak_days, 1);
        assert_eq!(a.recurring_active_count, 1);
        assert_eq!(a.deleted_count, 1);
        assert_eq!(a.stale_tasks.len(), 1);
        assert_eq!(a.stale_tasks[0].task.id, t_stale.id);
        assert!(a.stale_tasks[0].age_days >= 9);
    }

    #[test]
    fn tags_behavior_events_digest_and_atomic_batch_ops() {
        let db = Db::open_in_memory().unwrap();
        let now = Utc::now().timestamp_millis();

        assert_eq!(
            extract_tags("修复支付超时 #支付 #API #q1 #123 https://a.com#frag", "联调 #支付 #backend"),
            vec!["支付".to_string(), "api".to_string(), "backend".to_string()]
        );
        assert_eq!(
            append_tags_to_title("修复超时 #支付", "", &["支付".into(), "加急".into()]),
            "修复超时 #支付 #加急"
        );

        let mut t_in = input("核心网关压测 #后端", 2, 70.0);
        t_in.due_at = Some(now + 3_600_000);
        let t = db.create_task(&t_in).unwrap();

        // Postpone due date and escalate Q2 -> Q1.
        db.update_task(&TaskUpdate {
            workspace: Default::default(),
            links: Default::default(),
            id: t.id,
            title: t.title.clone(),
            description: t.description.clone(),
            quadrant: 1,
            priority: 88.0,
            due_at: Some(now + 24 * 3_600_000),
            recurrence: None,
        })
        .unwrap();

        // Complete then reopen to trigger `reopened`.
        db.set_done(t.id, true).unwrap();
        db.set_done(t.id, false).unwrap();

        let events = db.get_task_events(t.id, 10).unwrap();
        assert_eq!(events.len(), 5);
        assert_eq!(events.iter().filter(|e|e.kind=="status_changed").count(),2);

        let analytics = db.get_analytics(7, 7).unwrap();
        assert_eq!(analytics.postpone_events_in_window, 1);
        assert_eq!(analytics.q2_to_q1_escalations_in_window, 1);
        assert_eq!(analytics.reopen_events_in_window, 1);
        assert_eq!(analytics.by_tag.len(), 1);
        assert_eq!(analytics.by_tag[0].tag, "后端");
        assert_eq!(analytics.procrastination_tasks.len(), 1);
        assert_eq!(analytics.procrastination_tasks[0].task.id, t.id);
        assert_eq!(analytics.procrastination_tasks[0].postpone_count, 1);
        assert_eq!(analytics.procrastination_tasks[0].move_count, 1);
        assert_eq!(analytics.procrastination_tasks[0].reopen_count, 1);

        let digest = db.get_digest("weekly", None).unwrap();
        assert_eq!(digest.period, "weekly");
        assert_eq!(digest.window_days, 7);
        assert_eq!(digest.summary.postpone_events_in_window, 1);
        assert_eq!(digest.top_tags[0].tag, "后端");
        assert_eq!(digest.risk_watch.procrastination_top.len(), 1);

        // Atomic batch rollback when second op fails.
        let bad_ops = vec![
            AgentBatchOp {
                workspace: Default::default(),
                links: Default::default(),
                action: "create".into(),
                id: None,
                task_id: None,
                title: Some("不应落库".into()),
                description: None,
                quadrant: Some(2),
                priority: None,
                importance_score: None,
                urgency_score: None,
                due_at: None,
                recurrence: None,
                done: None,
                tags: Some(vec!["回滚".into()]),
            },
            AgentBatchOp {
                workspace: Default::default(),
                links: Default::default(),
                action: "delete".into(),
                id: Some(999_999),
                task_id: None,
                title: None,
                description: None,
                quadrant: None,
                priority: None,
                importance_score: None,
                urgency_score: None,
                due_at: None,
                recurrence: None,
                done: None,
                tags: None,
            },
        ];
        assert!(db.execute_batch_ops(&bad_ops).is_err());
        assert_eq!(db.get_tasks().unwrap().len(), 1);

        // Valid mixed batch: create + complete existing.
        let ok_ops = vec![
            AgentBatchOp {
                workspace: Default::default(),
                links: Default::default(),
                action: "create".into(),
                id: None,
                task_id: None,
                title: Some("补齐压测报告".into()),
                description: None,
                quadrant: Some(2),
                priority: None,
                importance_score: None,
                urgency_score: None,
                due_at: None,
                recurrence: None,
                done: None,
                tags: Some(vec!["后端".into()]),
            },
            AgentBatchOp {
                workspace: Default::default(),
                links: Default::default(),
                action: "complete".into(),
                id: Some(t.id),
                task_id: None,
                title: None,
                description: None,
                quadrant: None,
                priority: None,
                importance_score: None,
                urgency_score: None,
                due_at: None,
                recurrence: None,
                done: Some(true),
                tags: None,
            },
        ];
        let res = db.execute_batch_ops(&ok_ops).unwrap();
        assert_eq!(res.applied, 2);
        assert_eq!(res.created_ids.len(), 1);
        assert_eq!(res.updated_ids, vec![t.id]);
        assert!(db.get_task(t.id).unwrap().unwrap().done);
    }


    fn workspace_ops(key: &str) -> Vec<AgentBatchOp> {
        let data: serde_json::Value = serde_json::from_str(include_str!("../../agent/fixtures/workspace.json")).unwrap();
        serde_json::from_value(data[key].clone()).unwrap()
    }

    fn execute_workspace(db: &Db, ops: serde_json::Value) -> Result<AgentBatchResult, String> {
        let ops: Vec<AgentBatchOp> = serde_json::from_value(ops).unwrap();
        db.execute_batch_ops(&ops)
    }

    #[test]
    fn guarded_batch_checks_neighbors_and_replays_before_checking_stale_versions() {
        use serde_json::json;
        let db = Db::open_in_memory().unwrap();
        db.execute_batch_ops(&workspace_ops("setup")).unwrap();
        let ops = workspace_ops("guarded");
        let first = db.preview_batch_ops(&ops).unwrap().preconditions;
        let fixture: serde_json::Value = serde_json::from_str(include_str!("../../agent/fixtures/workspace.json")).unwrap();
        assert_eq!(batch_guard::fingerprint(&ops), fixture["fingerprint"]);
        let key = Some("workspace.execute-1");
        let commit = |expected: &Preconditions| db.commit_batch(&ops, Some(expected), key);
        execute_workspace(&db, json!([{"action":"update","id":2,"due_at":777}])).unwrap();
        assert!(commit(&first).unwrap_err().contains("任务 #2"));
        let second = db.preview_batch_ops(&ops).unwrap().preconditions;
        execute_workspace(&db, json!([{"action":"create","title":"新增子项","parent_id":5}])).unwrap();
        assert!(commit(&second).unwrap_err().contains("任务 #6"));
        let current = db.preview_batch_ops(&ops).unwrap().preconditions;
        let mut changed = ops.clone();
        changed[0].links.parent_id = None;
        assert!(db.commit_batch(&changed, Some(&current), key).unwrap_err().contains("操作内容"));
        assert!(db.notes(5, false, 10, 0).unwrap().is_empty());
        assert_eq!(db.groups().unwrap().len(), 1);
        execute_workspace(&db, json!([{"action":"update","id":4,"title":"无关编辑"}])).unwrap();
        let committed = commit(&current).unwrap();
        assert_eq!(committed.created_ids, [7, 8]);
        assert_eq!(json!(commit(&current).unwrap()), json!(committed));
        assert!(db.commit_batch(&changed, Some(&current), key).unwrap_err().contains("幂等键"));
        assert_eq!(db.notes(5, false, 10, 0).unwrap().len(), 1);
        assert_eq!(db.groups().unwrap().len(), 2);
        assert_eq!(db.get_tasks().unwrap().len(), 8);
        let backup = db.export_all().unwrap();
        assert!(!backup.contains("workspace.execute-1"));
        db.import_all(&backup).unwrap();
        assert!(commit(&current).is_err(), "旧提交记录不应跨整库恢复");
    }

    #[test]
    fn recurring_completion_rechecks_the_board_even_on_a_single_page() {
        use serde_json::json;
        let db = Db::open_in_memory().unwrap();
        execute_workspace(&db, json!([
            {"action":"create","title":"日巡检","recurrence":"daily"}
        ])).unwrap();
        let ops: Vec<AgentBatchOp> =
            serde_json::from_value(json!([{"action":"complete","id":1}])).unwrap();
        let preview = db.preview_batch_ops(&ops).unwrap();
        execute_workspace(&db, json!([{"action":"create","title":"新任务"}])).unwrap();
        assert!(db.commit_batch(&ops, Some(&preview.preconditions), None)
            .is_err_and(|e| e.contains("STALE_PREVIEW")));
        assert!(!find(&db, 1).done);
        let fresh = db.preview_batch_ops(&ops).unwrap();
        let due = json!(fresh)["changes"][1]["after"]["due_at"].as_i64().unwrap();
        let result = db.commit_batch(&ops, Some(&fresh.preconditions), None).unwrap();
        assert_eq!(result.spawned_tasks[0].due_at, Some(due));
    }

    #[test]
    fn moving_or_detaching_a_task_rechecks_grandchildren_before_renumbering() {
        use serde_json::json;
        let db = Db::open_in_memory().unwrap();
        db.execute_batch_ops(&workspace_ops("setup")).unwrap();
        for (parent, change, before, after) in [
            (
                Some(5),
                json!([{"action":"create","title":"新检查项","parent_id":2}]),
                "1.1.1",
                "5.1.1.1",
            ),
            (
                None,
                json!([{"action":"update","id":6,"title":"更改检查项"}]),
                "5.1.1.1",
                "1.1.1",
            ),
        ] {
            let ops: Vec<AgentBatchOp> = serde_json::from_value(json!([
                {"action":"update","task_id":1,"parent_id":parent}
            ]))
            .unwrap();
            let preview = db.preview_batch_ops(&ops).unwrap();
            execute_workspace(&db, change).unwrap();
            let err = db
                .commit_batch(&ops, Some(&preview.preconditions), None)
                .unwrap_err();
            assert!(err.contains("已变化"));
            assert_eq!(find(&db, 6).display_id, before);
            let fresh = db.preview_batch_ops(&ops).unwrap();
            db.commit_batch(&ops, Some(&fresh.preconditions), None)
                .unwrap();
            assert_eq!(find(&db, 6).display_id, after);
        }
    }

    #[test]
    fn restore_rechecks_dependencies_that_became_visible_after_preview() {
        use serde_json::json;
        let db = Db::open_in_memory().unwrap();
        db.execute_batch_ops(&workspace_ops("setup")).unwrap();
        for (id, other) in [(2, 3), (3, 2)] {
            db.delete_tasks_batch(&[2, 3]).unwrap();
            let ops: Vec<AgentBatchOp> =
                serde_json::from_value(json!([{"action":"restore","id":id}])).unwrap();
            let preview = db.preview_batch_ops(&ops).unwrap();
            db.restore_tasks(&[other]).unwrap();
            let err = db
                .commit_batch(&ops, Some(&preview.preconditions), None)
                .unwrap_err();
            assert!(err.contains("已变化"));
            assert_eq!(db.get_deleted_tasks().unwrap()[0].id, id);
            let fresh = db.preview_batch_ops(&ops).unwrap();
            db.commit_batch(&ops, Some(&fresh.preconditions), None)
                .unwrap();
            assert_eq!(find(&db, 3).plan.unwrap().blocked_by_ids, [2]);
        }
    }

    #[test]
    fn split_of_a_grandchild_rechecks_reusable_notes_on_the_historical_root() {
        use serde_json::json;
        let db = Db::open_in_memory().unwrap();
        db.execute_batch_ops(&workspace_ops("setup")).unwrap();
        execute_workspace(
            &db,
            json!([{"action":"update","id":3,"parent_id":2,"depends_on_ids":[]}]),
        )
        .unwrap();
        db.execute_batch_ops(&workspace_ops("finish")).unwrap();
        let ops: Vec<AgentBatchOp> = serde_json::from_value(json!([{
            "action":"create","title":"核对清单","parent_id":5,
            "origin_id":3,"origin_updated_at":find(&db,3).updated_at,
            "target_id":5,"target_updated_at":find(&db,5).updated_at
        }]))
        .unwrap();
        let preview = db.preview_batch_ops(&ops).unwrap();
        execute_workspace(
            &db,
            json!([{"action":"add_note","id":1,"note":{"body":"暂停发布","reusable":true}}]),
        )
        .unwrap();
        let err = db
            .commit_batch(&ops, Some(&preview.preconditions), None)
            .unwrap_err();
        assert!(err.contains("复用备注 #1"));
        let fresh = db.preview_batch_ops(&ops).unwrap();
        db.commit_batch(&ops, Some(&fresh.preconditions), None)
            .unwrap();
        assert_eq!(find(&db, 6).origin_id, Some(3));
    }

    #[test]
    fn split_rechecks_siblings_of_a_previous_copy() {
        use serde_json::json;
        let db = Db::open_in_memory().unwrap();
        db.execute_batch_ops(&workspace_ops("setup")).unwrap();
        db.execute_batch_ops(&workspace_ops("finish")).unwrap();
        let target = find(&db, 5).updated_at;
        execute_workspace(&db, json!([{
            "action":"create","title":"本轮验收","parent_id":5,
            "target_id":5,"target_updated_at":target,
            "origin_id":2,"origin_updated_at":find(&db,2).updated_at
        }])).unwrap();
        let step = json!([{
            "action":"create","title":"核对签名","parent_id":6,
            "target_id":5,"target_updated_at":target,
            "origin_id":3,"origin_updated_at":find(&db,3).updated_at
        }]);
        execute_workspace(&db, json!([{"action":"create","parent_id":6,"title":"核对签名"}])).unwrap();
        assert!(execute_workspace(&db, step.clone()).unwrap_err().contains("同名步骤"));
        execute_workspace(&db, json!([{"action":"set_status","id":7,"status":"canceled"}])).unwrap();
        assert_eq!(execute_workspace(&db, step).unwrap().created_ids, [8]);
    }

    #[test]
    fn history_resolves_forward_dependencies_in_the_same_transaction() {
        use serde_json::json;
        let db = Db::open_in_memory().unwrap();
        db.execute_batch_ops(&workspace_ops("setup")).unwrap();
        db.execute_batch_ops(&workspace_ops("finish")).unwrap();
        execute_workspace(&db, json!([{"action":"update","id":1,"depends_on_ids":[3]}])).unwrap();
        let ops: Vec<AgentBatchOp> = serde_json::from_value(json!([
            {"action":"create_group","title":"新一轮"},
            {"action":"create","title":"验证","ref":"s1","group_id":"@new","depends_on_ids":["@s3"],
             "origin_id":1,"origin_updated_at":find(&db,1).updated_at},
            {"action":"create","title":"检查","ref":"s2","parent_id":"@s1","group_id":"@new",
             "origin_id":2,"origin_updated_at":find(&db,2).updated_at},
            {"action":"create","title":"清单","ref":"s3","parent_id":"@s1","group_id":"@new",
             "depends_on_ids":["@s2"],"origin_id":3,"origin_updated_at":find(&db,3).updated_at}
        ])).unwrap();
        let preview = db.preview_batch_ops(&ops).unwrap();
        assert!(db.execute_batch_ops(&ops[..3]).unwrap_err().contains("@ref"));
        let mut cycle = ops.clone();
        cycle[2].links.depends_on_ids = Some(vec![TaskRef::Alias("@s1".into())]);
        assert!(db.execute_batch_ops(&cycle).unwrap_err().contains("循环"));
        let mut ordinary = ops.clone();
        ordinary[1].workspace = Default::default();
        assert!(db.execute_batch_ops(&ordinary).unwrap_err().contains("@ref"));
        assert_eq!(db.get_tasks().unwrap().len(), 5);
        assert_eq!(db.groups().unwrap().len(), 1);
        let result = db.commit_batch(&ops, Some(&preview.preconditions), None).unwrap();
        assert_eq!(result.created_ids, [6, 7, 8]);
        let plan = find(&db, 6).plan.unwrap();
        assert_eq!(plan.child_ids, [7, 8]);
        assert_eq!(plan.depends_on_ids, [8]);
        assert_eq!(plan.blocked_by_ids, [7, 8]);
        assert_eq!(find(&db, 8).plan.unwrap().depends_on_ids, [7]);
        assert_eq!(find(&db, 1).plan.unwrap().depends_on_ids, [3]);
    }

    #[test]
    fn split_checks_reference_notes_on_the_root_and_rechecks_blank_steps() {
        use serde_json::json;
        let db = Db::open_in_memory().unwrap();
        db.execute_batch_ops(&workspace_ops("setup")).unwrap();
        db.execute_batch_ops(&workspace_ops("finish")).unwrap();
        let ops: Vec<AgentBatchOp> = serde_json::from_value(json!([{
            "action":"create","title":"检查","parent_id":5,
            "origin_id":2,"origin_updated_at":find(&db,2).updated_at,
            "target_id":5,"target_updated_at":find(&db,5).updated_at
        }])).unwrap();
        let guard = db.preview_batch_ops(&ops).unwrap().preconditions;
        db.save_note(1, None, Some(NoteInput { body: "补充复盘".into(), kind: None, reusable: true })).unwrap();
        assert!(db.commit_batch(&ops, Some(&guard), None).unwrap_err().contains("复用备注 #1"));
        let mut manual = ops;
        manual[0].workspace.origin_id = None;
        manual[0].workspace.origin_updated_at = None;
        assert_eq!(db.execute_batch_ops(&manual).unwrap().created_ids, [6]);
        assert!(db.preview_batch_ops(&manual).is_err_and(|e| e.contains("同名步骤")));
        assert_eq!(db.get_tasks().unwrap().len(), 6);
    }

    #[test]
    fn reusable_comment_changes_invalidate_history_but_private_edits_do_not() {
        use serde_json::json;
        let db = Db::open_in_memory().unwrap();
        db.execute_batch_ops(&workspace_ops("setup")).unwrap();
        db.execute_batch_ops(&workspace_ops("finish")).unwrap();
        let ops: Vec<AgentBatchOp> = serde_json::from_value(json!([{
            "action":"create","title":"复核本次","origin_id":1,"origin_updated_at":find(&db,1).updated_at
        }])).unwrap();
        let guard = db.preview_batch_ops(&ops).unwrap().preconditions;
        let note = |reusable| Some(NoteInput { body: "经验".into(), kind: None, reusable });
        db.save_note(1, None, note(true)).unwrap();
        assert!(db.commit_batch(&ops, Some(&guard), None).unwrap_err().contains("复用备注 #1"));
        let guard = db.preview_batch_ops(&ops).unwrap().preconditions;
        db.save_note(1, None, note(false)).unwrap();
        assert_eq!(db.commit_batch(&ops, Some(&guard), None).unwrap().created_ids, [6]);
    }

    #[test]
    fn workspace_migration_preserves_legacy_done_and_description() {
        let db = Db::open_in_memory().unwrap();
        {
            let conn = db.conn.lock().unwrap();
            conn.execute_batch("DROP TABLE tasks;
                CREATE TABLE tasks (id INTEGER PRIMARY KEY, title TEXT, description TEXT,
                  quadrant INTEGER,priority REAL,importance_score REAL,urgency_score REAL,
                  done INTEGER, created_at INTEGER, completed_at INTEGER);
                INSERT INTO tasks VALUES (9,'旧项','原文',2,80,3,2,1,100,777),
                  (10,'验证','目标',4,20,1,1,0,100,NULL);").unwrap();
        }
        db.migrate().unwrap();
        db.migrate().unwrap();
        let old = find(&db,9);
        assert_eq!(old.status,"done");
        assert_eq!(old.description,"原文");
        assert_eq!(old.completed_at,Some(777));
        assert_eq!(find(&db,10).status,"pending");
        execute_workspace(&db,serde_json::json!([
            {"action":"set_status","id":10,"status":"in_progress"},
            {"action":"update","id":10,"title":"已开始","done":false}
        ])).unwrap();
        db.migrate().unwrap();
        assert_eq!(find(&db,10).status,"in_progress");
        db.conn.lock().unwrap().execute("UPDATE tasks SET done=1,completed_at=999 WHERE id=10",[]).unwrap();
        assert_eq!(find(&db,10).status,"done");
    }

    #[test]
    fn workspace_comments_groups_and_history_roundtrip() {
        use serde_json::json;
        let db=Db::open_in_memory().unwrap();
        let setup=workspace_ops("setup");
        let finish=workspace_ops("finish");
        db.preview_batch_ops(&setup).unwrap();
        assert!(db.groups().unwrap().is_empty());
        let result=db.execute_batch_ops(&setup).unwrap();
        let group=&result.created_group_ids[0];
        let archive=json!([{"action":"archive_group","group_id":group}]);
        assert!(execute_workspace(&db,archive.clone()).is_err());
        db.preview_batch_ops(&finish).unwrap();
        assert_eq!(find(&db,1).note_count,0);
        assert!(db.get_task_events(1,100).unwrap().is_empty());
        db.execute_batch_ops(&finish).unwrap();
        let completed=find(&db,1);
        assert_eq!(completed.note_count,2);
        assert_eq!(completed.group_id.as_ref(),Some(group));
        assert_eq!(db.notes(1,true,10,0).unwrap()[0].body,"双架构验收");
        assert_eq!(db.reference_notes(10,0).unwrap().len(),1);
        assert_eq!(db.get_pending_tasks().unwrap().len(),1);
        assert_eq!(db.get_stats().unwrap().total,4);
        assert_eq!(db.get_stats().unwrap().done,3);
        assert_eq!(db.get_ball_summary().unwrap().total_pending,1);
        execute_workspace(&db,archive).unwrap();
        assert!(find(&db,1).group_archived_at.is_some());
        assert!(db.toggle_done(1).is_err());
        let reuse=json!([
            {"action":"create","title":"下一轮验收","origin_id":1,"origin_updated_at":completed.updated_at,
             "target_id":5,"target_updated_at":find(&db,5).updated_at,"parent_id":5}
        ]);
        let added=execute_workspace(&db,reuse.clone()).unwrap().created_ids[0];
        assert_eq!(find(&db,added).origin_id,Some(1));
        assert_eq!(find(&db,added).note_count,0);
        assert_eq!(find(&db,5).plan.unwrap().blocked_by_ids,vec![added]);
        assert!(execute_workspace(&db,reuse).is_err());
        let backup = db.export_all().unwrap();
        let dest=Db::open_in_memory().unwrap();
        dest.import_all(&backup).unwrap();
        assert_eq!(dest.notes(1,false,10,0).unwrap().len(),2);
        assert_eq!(dest.groups().unwrap()[0].name,"桌面发布 · 上轮");
        assert_eq!(find(&dest,1).completed_at,completed.completed_at);
        assert_eq!(find(&dest,4).status,"canceled");
        assert_eq!(find(&dest,added).origin_id,Some(1));
        let mut file=None;
        webdav_round(&db,&mut file);
        let other=Db::open_in_memory().unwrap();
        webdav_round(&other,&mut file);
        let synced=other.get_tasks().unwrap();
        let copy=synced.iter().find(|t|t.title==completed.title).unwrap();
        assert_eq!(copy.note_count,2);
        assert_eq!(copy.group_id.as_ref(),Some(group));
        assert_eq!(synced.iter().find(|t|t.title=="下一轮验收").unwrap().origin_id,Some(copy.id));
        other.restore_webdav(file.as_deref().unwrap()).unwrap();
        assert_eq!(other.sync_workspace(0).unwrap().comments.len(),2);
    }

    #[test]
    fn workspace_delta_updates_only_members_notes_and_copies_of_changed_sources() {
        use serde_json::json;
        let db = Db::open_in_memory().unwrap();
        let read = |prev: &TaskDelta| {
            db.get_tasks_delta(Some(prev.generation), Some(prev.watermark)).unwrap()
        };
        let group = db.execute_batch_ops(&workspace_ops("setup")).unwrap().created_group_ids.remove(0);
        db.execute_batch_ops(&workspace_ops("finish")).unwrap();
        let cursor = db.get_tasks_delta(None, None).unwrap();
        db.save_note(3, None, Some(NoteInput { body: "进展".into(), kind: None, reusable: false })).unwrap();
        let notes = read(&cursor);
        assert!(!notes.full);
        assert_eq!(notes.tasks.len(), 1);
        assert_eq!(notes.tasks[0].id, 3);
        assert_eq!(notes.tasks[0].note_count, 1);
        assert_eq!(notes.tasks[0].plan.as_ref().unwrap().depends_on_ids, [2]);
        execute_workspace(&db, json!([{"action":"archive_group","group_id":group}])).unwrap();
        let archived = read(&notes);
        assert!(!archived.full);
        assert_eq!(archived.tasks.len(), 4);
        assert!(archived.tasks.iter().all(|t| t.group_archived_at.is_some()));
        execute_workspace(&db, json!([{"action":"complete","id":5}])).unwrap();
        execute_workspace(&db, json!([{"action":"create","title":"复用单项","origin_id":5,
            "origin_updated_at":find(&db,5).updated_at}])).unwrap();
        let ready = read(&archived);
        assert_eq!(find(&db, 6).origin_id, Some(5));
        db.delete_task(5).unwrap();
        let deleted = read(&ready);
        assert!(!deleted.full);
        assert_eq!(deleted.removed, [5]);
        assert_eq!(deleted.tasks.len(), 1);
        assert!(deleted.tasks[0].has_origin);
        assert_eq!(deleted.tasks[0].origin_id, None);
        db.restore_tasks(&[5]).unwrap();
        let restored = read(&deleted);
        assert!(!restored.full);
        assert_eq!(restored.tasks.len(), 2);
        assert_eq!(restored.tasks.iter().find(|t| t.id == 6).unwrap().origin_id, Some(5));
        assert!(read(&restored).tasks.is_empty());
    }

    #[test]
    fn comments_merge_per_uid_and_stale_edits_fail_without_touching_tasks() {
        let a=Db::open_in_memory().unwrap();
        let b=Db::open_in_memory().unwrap();
        let item=a.create_task(&input("进展",2,88.0)).unwrap();
        b.merge_remote(&a.sync_snapshot().unwrap(),SYNC_SCHEMA).unwrap();
        let note=|body:&str|Some(NoteInput{body:body.to_string(),kind:None,reusable:false});
        let cursor=a.get_tasks_delta(None,None).unwrap();
        a.save_note(item.id,None,note("本机")).unwrap();
        let delta=a.get_tasks_delta(Some(cursor.generation),Some(cursor.watermark)).unwrap();
        assert_eq!(delta.tasks[0].note_count,1);
        b.save_note(item.id,None,note("另一台设备")).unwrap();
        a.merge_workspace(&[],SYNC_SCHEMA,&b.sync_workspace(0).unwrap()).unwrap();
        let a_data=a.sync_workspace(0).unwrap();
        assert_eq!(b.merge_workspace(&[],SYNC_SCHEMA,&a_data).unwrap(),1);
        assert_eq!(b.merge_workspace(&[],SYNC_SCHEMA,&a_data).unwrap(),0);
        assert_eq!(find(&a,item.id).note_count,2);
        assert_eq!(find(&a,item.id).updated_at,item.updated_at);
        let old=a.notes(item.id,false,10,0).unwrap().remove(0);
        let version=Some((old.uid.clone(),old.updated_at,old.updated_by.clone()));
        a.save_note(item.id,version.clone(),note("新版本")).unwrap();
        assert!(a.save_note(item.id,version,note("不能覆盖")).is_err());
        let changed=a.notes(item.id,false,10,0).unwrap().remove(0);
        assert_eq!(changed.body,"新版本");
        let since=a.sync_watermark().unwrap();
        a.save_note(item.id,Some((changed.uid,changed.updated_at,changed.updated_by)),None).unwrap();
        let diff=a.sync_workspace(since).unwrap();
        assert_eq!(diff.comments.len(),1);
        assert!(diff.comments[0].deleted_at.is_some());
        b.merge_workspace(&[],SYNC_SCHEMA,&diff).unwrap();
        a.merge_workspace(&[],SYNC_SCHEMA,&a_data).unwrap();
        assert_eq!(find(&a,item.id).note_count,1);
        assert_eq!(find(&b,item.id).note_count,1);
        assert!(a.notes(item.id,true,10,0).unwrap().is_empty());
        assert!(a.save_note(item.id,None,note("   ")).is_err());
    }

    #[test]
    fn stages_keep_dependency_blocking_separate_and_only_done_spawns() {
        use serde_json::json;
        let db=Db::open_in_memory().unwrap();
        execute_workspace(&db,json!([
            {"action":"create","title":"前置","ref":"dep"},
            {"action":"create","title":"等待回复","status":"waiting","ref":"parent","depends_on_ids":["@dep"],"recurrence":"daily","due_at":1000},
            {"action":"create","title":"子任务","parent_id":"@parent"},
            {"action":"set_status","id":3,"status":"canceled"},
            {"action":"set_status","id":1,"status":"canceled"}
        ])).unwrap();
        let plan=find(&db,2).plan.unwrap();
        assert_eq!(plan.blocked_by_ids,vec![1]);
        assert_eq!(plan.canceled_dependency_ids,vec![1]);
        db.set_done(1,true).unwrap();
        let wait=find(&db,2);
        assert!(wait.plan.as_ref().unwrap().blocked_by_ids.is_empty());
        assert_eq!(wait.status,"waiting");
        assert!(!wait.actionable());
        let first=execute_workspace(&db,json!([
            {"action":"set_status","id":2,"status":"in_review"},
            {"action":"set_status","id":2,"status":"done"},
            {"action":"set_status","id":2,"status":"done"}
        ])).unwrap();
        assert_eq!(first.spawned_tasks.len(),1);
        assert_eq!(first.spawned_tasks[0].status,"pending");
        assert_eq!(db.get_task_events(2,20).unwrap().len(),2);
        db.toggle_done(2).unwrap();
        assert_eq!(find(&db,2).status,"pending");
        assert!(find(&db,2).actionable());
        assert!(execute_workspace(&db,json!([{"action":"update","id":2,"status":"waiting","done":true}])).is_err());
    }
}
