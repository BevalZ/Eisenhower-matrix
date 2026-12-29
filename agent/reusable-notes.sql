SELECT t.id AS task_id, c.body
  FROM task_comments c JOIN tasks t ON c.task_uid=t.uid
 WHERE c.reusable=1 AND c.deleted_at IS NULL AND t.done=1 AND t.deleted_at IS NULL
 ORDER BY c.created_at DESC, c.uid LIMIT ? OFFSET ?
