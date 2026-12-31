-- Check normalized batch operations before reading versions or a cached result.
-- Scope must cover the full affected component. Editing an incoming link,
-- restoring a parent or renumbering descendants can affect another group.
WITH RECURSIVE
allowed(uid) AS (SELECT value FROM agent_access,json_each(group_ids)),
ops(op, action) AS (SELECT value,lower(trim(json_extract(value,'$.action'))) FROM json_each(?)),
refs(id) AS (
  SELECT json_extract(op,'$.id') FROM ops
  UNION SELECT json_extract(op,'$.task_id') FROM ops
  UNION SELECT json_extract(op,'$.origin_id') FROM ops
  UNION SELECT json_extract(op,'$.target_id') FROM ops
  UNION SELECT json_extract(op,'$.parent_id') FROM ops
  UNION SELECT j.value FROM ops,json_each(op,'$.depends_on_ids') j
  UNION SELECT j.value FROM ops,json_each(op,'$.related_ids') j
  UNION SELECT id FROM tasks WHERE deleted_at IS NULL AND origin_uid IN (
    SELECT uid FROM tasks WHERE id IN (
      SELECT coalesce(json_extract(op,'$.id'),json_extract(op,'$.task_id')) FROM ops WHERE action IN ('delete','restore')
    )
  )
  UNION SELECT id FROM tasks WHERE group_uid IN
    (SELECT json_extract(op,'$.group_id') FROM ops WHERE action='archive_group')
),
ids(id) AS (SELECT id FROM refs WHERE id IS NOT NULL AND substr(id,1,1)<>'@'),
affected(uid) AS (
  SELECT uid FROM tasks WHERE id IN ids
  UNION SELECT target FROM affected a JOIN agent_links l ON l.source=a.uid
  UNION SELECT source FROM affected a JOIN agent_links l ON l.target=a.uid
  UNION SELECT origin_uid FROM affected a JOIN tasks t ON t.uid=a.uid WHERE origin_uid IS NOT NULL
)
SELECT NOT EXISTS (
  SELECT 1 FROM ops WHERE action='create_group'
    OR ((action IN ('create','archive_group') OR json_type(op,'$.group_id') IS NOT NULL)
        AND NOT EXISTS(SELECT 1 FROM allowed WHERE uid=json_extract(op,'$.group_id')))
  UNION ALL SELECT 1 FROM ids WHERE typeof(id)<>'integer' OR NOT EXISTS(SELECT 1 FROM tasks t WHERE t.id=ids.id)
  UNION ALL SELECT 1 FROM affected a JOIN tasks t ON t.uid=a.uid
    WHERE NOT EXISTS(SELECT 1 FROM allowed WHERE uid=t.group_uid)
) AS ok
