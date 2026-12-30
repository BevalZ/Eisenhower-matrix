-- Seek by local ID within one snapshot. An omitted group means ungrouped.
SELECT t.id, t.title, t.priority
FROM tasks t LEFT JOIN task_groups g ON g.uid=t.group_uid
WHERE t.group_uid IS ? AND t.id>? AND t.deleted_at IS NULL AND t.done=0
  AND t.status<>'canceled' AND t.archived_at IS NULL AND g.archived_at IS NULL
ORDER BY t.id LIMIT 501
