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

-- Local commit receipts never participate in sync or backup. Reset on restore,
-- since the same local task IDs could refer to different records afterwards.
CREATE TABLE IF NOT EXISTS batch_receipts (
  request_key TEXT PRIMARY KEY NOT NULL,
  fingerprint TEXT NOT NULL,
  result TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
