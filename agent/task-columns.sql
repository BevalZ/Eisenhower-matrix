id, title, description, quadrant, priority, importance_score, urgency_score, done,
created_at, completed_at, due_at, recurrence, status, group_uid AS group_id,
(SELECT COUNT(*) FROM task_comments c WHERE c.task_uid = tasks.uid AND c.deleted_at IS NULL) AS note_count,
archived_at, updated_at,
(SELECT g.archived_at FROM task_groups g WHERE g.uid = tasks.group_uid) AS group_archived_at,
(SELECT t.id FROM tasks t WHERE t.uid = tasks.origin_uid AND t.deleted_at IS NULL) AS origin_id,
origin_uid IS NOT NULL AS has_origin
