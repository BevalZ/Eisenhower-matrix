-- Shared by the desktop and standalone writers after adding the task columns.
-- Keep old clients which only know "done" from resetting an active stage on
-- unrelated edits. Historical completion timestamps are never rewritten.
UPDATE tasks SET status = CASE WHEN done = 1 THEN 'done' ELSE 'pending' END
 WHERE (status = 'done') <> done;
CREATE TRIGGER IF NOT EXISTS tasks_legacy_done AFTER UPDATE OF done ON tasks
WHEN NEW.done <> (NEW.status = 'done')
BEGIN
  UPDATE tasks SET status = CASE WHEN NEW.done = 1 THEN 'done' ELSE 'pending' END,
    archived_at = NULL WHERE id = NEW.id;
END;
CREATE TRIGGER IF NOT EXISTS tasks_legacy_insert AFTER INSERT ON tasks
WHEN NEW.done = 1 AND NEW.status <> 'done'
BEGIN
  UPDATE tasks SET status = 'done' WHERE id = NEW.id;
END;

CREATE TABLE IF NOT EXISTS task_comments (
  uid TEXT PRIMARY KEY NOT NULL,
  task_uid TEXT NOT NULL,
  body TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('progress', 'decision', 'retrospective')),
  author TEXT NOT NULL CHECK(author IN ('user', 'agent')),
  reusable INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  updated_by TEXT NOT NULL,
  deleted_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_comments_task ON task_comments(task_uid, deleted_at, created_at DESC, uid);
CREATE INDEX IF NOT EXISTS idx_comments_updated ON task_comments(updated_at);
CREATE TABLE IF NOT EXISTS task_groups (
  uid TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL,
  goal TEXT NOT NULL DEFAULT '',
  archived_at INTEGER,
  updated_at INTEGER NOT NULL,
  updated_by TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_groups_updated ON task_groups(updated_at);
CREATE INDEX IF NOT EXISTS idx_tasks_group ON tasks(group_uid) WHERE group_uid IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_tasks_origin ON tasks(origin_uid) WHERE origin_uid IS NOT NULL;

-- Local numbers, just like tasks.id. Keep each assignment when a child is
-- moved or trashed: neither its siblings nor an old reference should change
-- meaning. The triggers run in the writer's transaction, including previews.
CREATE TABLE IF NOT EXISTS task_child_slots (
  parent_uid TEXT NOT NULL,
  child_uid TEXT NOT NULL,
  slot INTEGER NOT NULL CHECK (slot > 0),
  PRIMARY KEY (parent_uid, child_uid),
  UNIQUE (parent_uid, slot)
) WITHOUT ROWID;

CREATE TRIGGER IF NOT EXISTS task_slot_insert AFTER INSERT ON tasks
WHEN json_extract(NEW.links, '$.parent_uid') IS NOT NULL
BEGIN
  INSERT INTO task_child_slots (parent_uid, child_uid, slot)
  SELECT json_extract(NEW.links, '$.parent_uid'), NEW.uid, coalesce(max(slot), 0) + 1
  FROM task_child_slots WHERE parent_uid = json_extract(NEW.links, '$.parent_uid')
  ON CONFLICT(parent_uid, child_uid) DO NOTHING;
END;

CREATE TRIGGER IF NOT EXISTS task_slot_update AFTER UPDATE OF links, uid ON tasks
WHEN json_extract(NEW.links, '$.parent_uid') IS NOT NULL
 AND (NEW.uid IS NOT OLD.uid OR json_extract(NEW.links, '$.parent_uid') IS NOT json_extract(OLD.links, '$.parent_uid'))
BEGIN
  INSERT INTO task_child_slots (parent_uid, child_uid, slot)
  SELECT json_extract(NEW.links, '$.parent_uid'), NEW.uid, coalesce(max(slot), 0) + 1
  FROM task_child_slots WHERE parent_uid = json_extract(NEW.links, '$.parent_uid')
  ON CONFLICT(parent_uid, child_uid) DO NOTHING;
END;

-- Migrate pre-existing links once, including restorable tasks. Never touch
-- task timestamps or let priority or a filtered result determine a suffix.
WITH children AS (
  SELECT id, uid, json_extract(links, '$.parent_uid') AS parent
  FROM tasks INDEXED BY idx_tasks_links WHERE links IS NOT NULL
), missing AS (
  SELECT parent, uid, row_number() OVER (PARTITION BY parent ORDER BY id) AS n,
    coalesce((SELECT max(slot) FROM task_child_slots WHERE parent_uid = parent), 0) AS base
  FROM children
  WHERE parent IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM task_child_slots WHERE parent_uid = parent AND child_uid = uid
  )
)
INSERT INTO task_child_slots (parent_uid, child_uid, slot)
SELECT parent, uid, base + n FROM missing;

-- Local commit receipts never participate in sync or backup. Reset on restore,
-- since the same local task IDs could refer to different records afterwards.
CREATE TABLE IF NOT EXISTS batch_receipts (
  request_key TEXT PRIMARY KEY NOT NULL,
  fingerprint TEXT NOT NULL,
  result TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

-- Agent state belongs to this local database only. SQLite writers (including
-- sync and older apps) all advance the same revision, even for old timestamps.
CREATE TABLE IF NOT EXISTS agent_store (
  singleton INTEGER PRIMARY KEY CHECK(singleton=1),
  epoch TEXT NOT NULL
);
INSERT OR IGNORE INTO agent_store VALUES(1,lower(hex(randomblob(16))));
CREATE TABLE IF NOT EXISTS agent_changes (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL,
  uid TEXT NOT NULL,
  was_group TEXT,
  in_group TEXT,
  old_links TEXT
);
-- Keep a bounded local invalidation log. Losing a range means re-baselining.
CREATE TRIGGER IF NOT EXISTS agent_trim AFTER INSERT ON agent_changes
WHEN NEW.seq % 1024 = 0 BEGIN
  DELETE FROM agent_changes WHERE seq <= NEW.seq - 50000;
END;
CREATE TRIGGER IF NOT EXISTS agent_task_added AFTER INSERT ON tasks BEGIN
  INSERT INTO agent_changes(kind,uid,in_group) VALUES (CASE WHEN NEW.uid IS NULL THEN 'reset' ELSE 'task' END,coalesce(NEW.uid,''),NEW.group_uid);
END;
CREATE TRIGGER IF NOT EXISTS agent_task_changed AFTER UPDATE ON tasks BEGIN
  INSERT INTO agent_changes(kind,uid,was_group,in_group,old_links)
    VALUES (CASE WHEN NEW.uid IS OLD.uid THEN 'task' ELSE 'reset' END,coalesce(NEW.uid,''),OLD.group_uid,NEW.group_uid,
      CASE WHEN NEW.links IS NOT OLD.links THEN OLD.links END);
END;
CREATE TRIGGER IF NOT EXISTS agent_task_removed AFTER DELETE ON tasks BEGIN
  INSERT INTO agent_changes(kind,uid,was_group,old_links) VALUES ('task',coalesce(OLD.uid,''),OLD.group_uid,OLD.links);
END;
CREATE TRIGGER IF NOT EXISTS agent_comment_added AFTER INSERT ON task_comments BEGIN
  INSERT INTO agent_changes(kind,uid) VALUES ('note',NEW.task_uid);
END;
CREATE TRIGGER IF NOT EXISTS agent_comment_changed AFTER UPDATE ON task_comments BEGIN
  INSERT INTO agent_changes(kind,uid) VALUES ('note',NEW.task_uid);
  INSERT INTO agent_changes(kind,uid) SELECT 'note',OLD.task_uid WHERE NEW.task_uid IS NOT OLD.task_uid;
END;
CREATE TRIGGER IF NOT EXISTS agent_comment_removed AFTER DELETE ON task_comments BEGIN
  INSERT INTO agent_changes(kind,uid) VALUES ('note',OLD.task_uid);
END;
CREATE TRIGGER IF NOT EXISTS agent_group_added AFTER INSERT ON task_groups BEGIN
  INSERT INTO agent_changes(kind,uid) VALUES ('group',NEW.uid);
END;
CREATE TRIGGER IF NOT EXISTS agent_group_changed AFTER UPDATE ON task_groups BEGIN
  INSERT INTO agent_changes(kind,uid) VALUES ('group',NEW.uid);
END;
CREATE TRIGGER IF NOT EXISTS agent_group_removed AFTER DELETE ON task_groups BEGIN
  INSERT INTO agent_changes(kind,uid) VALUES ('group',OLD.uid);
END;
CREATE TRIGGER IF NOT EXISTS agent_slot_added AFTER INSERT ON task_child_slots BEGIN
  INSERT INTO agent_changes(kind,uid) VALUES ('path',NEW.child_uid);
END;
CREATE TRIGGER IF NOT EXISTS agent_slot_changed AFTER UPDATE ON task_child_slots BEGIN
  INSERT INTO agent_changes(kind,uid) VALUES ('path',NEW.child_uid);
  INSERT INTO agent_changes(kind,uid) SELECT 'path',OLD.child_uid WHERE NEW.child_uid IS NOT OLD.child_uid;
END;
CREATE TRIGGER IF NOT EXISTS agent_slot_removed AFTER DELETE ON task_child_slots BEGIN
  INSERT INTO agent_changes(kind,uid) VALUES ('path',OLD.child_uid);
END;
CREATE VIEW IF NOT EXISTS agent_revision AS SELECT epoch,
  coalesce((SELECT max(seq) FROM agent_changes),0) AS rev,
  coalesce((SELECT min(seq) FROM agent_changes),1)-1 AS oldest FROM agent_store;

-- A terminal review is stored with its effects, never synced. Keep an empty
-- marker after expiry so delayed delivery cannot silently reapply a decision.
CREATE TABLE IF NOT EXISTS agent_reviews (
  session_id TEXT PRIMARY KEY NOT NULL,
  fingerprint TEXT,
  request_key TEXT,
  summary TEXT,
  saved_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_agent_reviews_active ON agent_reviews(saved_at) WHERE summary IS NOT NULL;
UPDATE agent_reviews SET summary=NULL,fingerprint=NULL,request_key=NULL
  WHERE summary IS NOT NULL AND saved_at <= (unixepoch()-2592000)*1000;

-- Local reverse index for incremental readers. Keep links to deleted or
-- missing targets so a later restore/import also invalidates their sources.
CREATE TABLE IF NOT EXISTS agent_links (
  source TEXT NOT NULL,
  target TEXT NOT NULL,
  kind TEXT NOT NULL,
  PRIMARY KEY(source,target,kind)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_agent_target ON agent_links(target,kind,source);
CREATE TABLE IF NOT EXISTS agent_migrations (name TEXT PRIMARY KEY NOT NULL);
INSERT OR IGNORE INTO agent_links(source,target,kind)
SELECT t.uid, j.value, e.key FROM tasks t INDEXED BY idx_tasks_links
CROSS JOIN json_each(t.links) e
CROSS JOIN json_each(CASE WHEN e.type='array' THEN e.value ELSE json_array(e.value) END) j
WHERE t.links IS NOT NULL AND j.type='text' AND t.uid IS NOT NULL
  AND NOT EXISTS(SELECT 1 FROM agent_migrations WHERE name='links-v1');
INSERT OR IGNORE INTO agent_migrations VALUES('links-v1');
CREATE TRIGGER IF NOT EXISTS agent_links_insert AFTER INSERT ON tasks
WHEN NEW.uid IS NOT NULL AND NEW.links IS NOT NULL BEGIN
  INSERT OR IGNORE INTO agent_links(source,target,kind)
    SELECT NEW.uid,j.value,e.key FROM json_each(NEW.links) e
    CROSS JOIN json_each(CASE WHEN e.type='array' THEN e.value ELSE json_array(e.value) END) j
    WHERE j.type='text';
END;
CREATE TRIGGER IF NOT EXISTS agent_links_update AFTER UPDATE OF links,uid ON tasks
WHEN OLD.uid IS NOT NEW.uid OR OLD.links IS NOT NEW.links BEGIN
  DELETE FROM agent_links WHERE source=OLD.uid;
  INSERT OR IGNORE INTO agent_links(source,target,kind)
    SELECT NEW.uid,j.value,e.key FROM json_each(NEW.links) e
    CROSS JOIN json_each(CASE WHEN e.type='array' THEN e.value ELSE json_array(e.value) END) j
    WHERE NEW.uid IS NOT NULL AND j.type='text';
END;
CREATE TRIGGER IF NOT EXISTS agent_links_delete AFTER DELETE ON tasks BEGIN
  DELETE FROM agent_links WHERE source=OLD.uid;
END;
CREATE TRIGGER IF NOT EXISTS agent_group_rekey AFTER UPDATE OF uid ON task_groups
WHEN OLD.uid IS NOT NEW.uid BEGIN
  INSERT INTO agent_changes(kind,uid) VALUES ('reset','');
END;

-- One explicit, local handoff per group. Review and task links are identifiers.
-- Saving a checkpoint is not a board mutation and never advances its cursor.
CREATE TABLE IF NOT EXISTS agent_handoffs (
  group_uid TEXT PRIMARY KEY NOT NULL,
  version TEXT NOT NULL,
  saved_at INTEGER NOT NULL,
  baseline TEXT NOT NULL,
  payload TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_handoffs_latest ON agent_handoffs(saved_at DESC,group_uid);
CREATE TRIGGER IF NOT EXISTS agent_handoffs_remove AFTER DELETE ON task_groups BEGIN
  DELETE FROM agent_handoffs WHERE group_uid=OLD.uid;
END;
CREATE TRIGGER IF NOT EXISTS agent_handoffs_reset AFTER UPDATE OF epoch ON agent_store
WHEN NEW.epoch<>OLD.epoch BEGIN
  DELETE FROM agent_handoffs;
END;

-- Local Bridge policy. Never export, sync or update this through an Agent API.
-- NULL permits every group (and ungrouped tasks). [] deliberately permits none.
CREATE TABLE IF NOT EXISTS agent_access (
  singleton INTEGER PRIMARY KEY CHECK(singleton=1),
  mode TEXT NOT NULL CHECK(mode IN ('read_only','propose','direct')),
  group_ids TEXT CHECK(group_ids IS NULL OR json_type(group_ids)='array'),
  version TEXT NOT NULL
);
INSERT OR IGNORE INTO agent_access VALUES(1,'direct',NULL,'initial');
CREATE TRIGGER IF NOT EXISTS agent_access_changed AFTER UPDATE ON agent_access BEGIN
  INSERT INTO agent_changes(kind,uid) VALUES('reset','');
END;
-- A restricted read temporarily shadows this empty view inside its snapshot.
CREATE VIEW IF NOT EXISTS agent_hidden_blockers AS SELECT 0 AS id WHERE 0;
