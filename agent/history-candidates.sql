-- ?1..4 = group, completed range and target UID. The optional last
-- predicate for #number is an indexed primary-key lookup.
WITH args(scope,since,until,target) AS (VALUES(?,?,?,?))
SELECT t.id,t.title,t.description,t.group_uid AS group_id,t.completed_at,
       coalesce(g.name,'') AS group_name,
       (SELECT json_group_array(body) FROM task_comments c
         WHERE c.task_uid=t.uid AND c.reusable=1 AND c.deleted_at IS NULL) AS notes
FROM args CROSS JOIN tasks t LEFT JOIN task_groups g ON g.uid=t.group_uid
WHERE t.done=1 AND t.deleted_at IS NULL AND t.status<>'canceled'
  AND (scope IS NULL OR t.group_uid=scope)
  AND (since IS NULL OR t.completed_at>=since)
  AND (until IS NULL OR t.completed_at<=until)
  AND (target IS NULL OR (t.uid<>target AND json_extract(t.links,'$.parent_uid') IS NOT target))
