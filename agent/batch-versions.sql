-- Inputs are the same sparse ops in both runtimes. Track direct neighbors,
-- including incoming edges, so a new child or blocker invalidates the preview
-- without invalidating it on edits elsewhere on the board.
WITH ops AS (SELECT value AS op FROM json_each(?)),
roots(id) AS (
  SELECT coalesce(json_extract(op,'$.id'), json_extract(op,'$.task_id')) FROM ops
  UNION SELECT json_extract(op,'$.target_id') FROM ops
  UNION SELECT json_extract(op,'$.origin_id') FROM ops
),
edges AS (
  /* task-edges.sql */
),
-- A split presents the historical parent's reference notes even when only
-- its child steps are copied. Guard that evidence along with the steps.
evidence(id) AS (
  SELECT json_extract(op,'$.origin_id') FROM ops
  UNION SELECT target_id FROM edges WHERE kind='parent' AND NOT hidden
    AND source_id IN (SELECT json_extract(op,'$.origin_id') FROM ops WHERE json_extract(op,'$.target_id') IS NOT NULL)
),
watched(id) AS (
  SELECT id FROM roots
  UNION SELECT source_id FROM edges WHERE target_id IN roots AND NOT hidden
  UNION SELECT target_id FROM edges WHERE source_id IN roots AND NOT hidden
  UNION SELECT json_extract(op,'$.parent_id') FROM ops
  UNION SELECT j.value FROM ops, json_each(op,'$.depends_on_ids') j
  UNION SELECT j.value FROM ops, json_each(op,'$.related_ids') j
  UNION SELECT id FROM tasks WHERE deleted_at IS NULL AND group_uid IN
    (SELECT json_extract(op,'$.group_id') FROM ops WHERE lower(trim(json_extract(op,'$.action')))='archive_group')
),
tracked AS (SELECT id,uid,updated_at,updated_by,deleted_at,group_uid FROM tasks WHERE id IN watched)
SELECT '任务 #' || id AS label, json_array(uid,updated_at,updated_by,deleted_at) AS version FROM tracked
UNION ALL
SELECT '任务组 ' || uid, json_array(updated_at,updated_by) FROM task_groups WHERE uid IN (
  SELECT group_uid FROM tracked UNION SELECT json_extract(op,'$.group_id') FROM ops
)
UNION ALL
SELECT '复用备注 #' || t.id, json_group_array(json_array(n.uid,n.updated_at,n.updated_by) ORDER BY n.uid)
FROM tracked t JOIN task_comments n ON n.task_uid=t.uid
WHERE n.reusable=1 AND n.deleted_at IS NULL AND t.id IN evidence
GROUP BY t.id
