-- Both writers read this set under the same lock as the batch.
WITH RECURSIVE
ops AS (
  SELECT value AS op, json_extract(value,'$.action') AS action,
         coalesce(json_extract(value,'$.id'),json_extract(value,'$.task_id')) AS id,
         json_extract(value,'$.parent_id') AS parent,
         json_extract(value,'$.target_id') AS target,
         json_extract(value,'$.origin_id') AS origin
  FROM json_each(?)
),
roots(uid) AS (
  SELECT uid FROM tasks WHERE id IN (SELECT id FROM ops)
),
history(uid) AS (
  SELECT uid FROM tasks WHERE id IN (SELECT target FROM ops UNION SELECT origin FROM ops)
),
-- The split may select a grandchild alone, omitting every ancestor from ops.
evidence(uid,split) AS (
  SELECT t.uid, o.target IS NOT NULL FROM ops o JOIN tasks t ON t.id=o.origin
  UNION
  SELECT l.target, 1 FROM evidence e JOIN agent_links l ON l.source=e.uid
    WHERE e.split AND l.kind='parent_uid'
),
-- Number paths survive the recycle bin. Walk through deleted intermediates.
subtrees(uid,moving) AS (
  SELECT uid,1 FROM tasks WHERE id IN (SELECT id FROM ops WHERE json_type(op,'$.parent_id') IS NOT NULL)
  UNION SELECT uid,0 FROM tasks WHERE id IN (SELECT target FROM ops)
  UNION
  SELECT l.source,s.moving FROM subtrees s JOIN agent_links l ON l.target=s.uid AND l.kind='parent_uid'
),
neighbors(uid) AS (
  SELECT source FROM agent_links WHERE target IN roots
  UNION SELECT target FROM agent_links WHERE source IN roots
),
-- Only tasks whose plans can change need to watch other prerequisites.
-- A history match also reads sibling titles, but not their progress.
affected(id) AS (
  SELECT id FROM tasks WHERE uid IN roots
  UNION SELECT id FROM tasks WHERE uid IN (SELECT uid FROM subtrees WHERE moving)
  UNION SELECT id FROM tasks WHERE uid IN neighbors AND deleted_at IS NULL
  UNION SELECT id FROM tasks WHERE uid IN (
    SELECT source FROM agent_links WHERE kind='related_uids' AND target IN (
      SELECT uid FROM tasks WHERE id IN (SELECT id FROM ops WHERE json_type(op,'$.related_ids') IS NOT NULL)
    )
  )
  UNION SELECT id FROM tasks WHERE deleted_at IS NULL AND origin_uid IN (
    SELECT uid FROM tasks WHERE id IN (SELECT id FROM ops WHERE action IN ('delete','restore'))
  )
  UNION SELECT parent FROM ops
  UNION SELECT j.value FROM ops, json_each(op,'$.depends_on_ids') j
  UNION SELECT j.value FROM ops, json_each(op,'$.related_ids') j
  UNION SELECT id FROM tasks WHERE deleted_at IS NULL AND group_uid IN
    (SELECT json_extract(op,'$.group_id') FROM ops WHERE action='archive_group')
),
watched(id,check_plan) AS (
  SELECT id,1 FROM affected
  UNION ALL SELECT id,0 FROM tasks WHERE uid IN (
    SELECT uid FROM history UNION SELECT uid FROM evidence
    UNION SELECT source FROM agent_links WHERE target IN history
    UNION SELECT target FROM agent_links WHERE source IN history
  ) AND deleted_at IS NULL
  UNION ALL SELECT id,0 FROM tasks WHERE uid IN (SELECT uid FROM subtrees WHERE NOT moving)
    AND origin_uid IN (SELECT uid FROM evidence) AND deleted_at IS NULL AND status<>'canceled'
),
tracked AS MATERIALIZED (
  SELECT t.id,t.uid,t.updated_at,t.updated_by,t.deleted_at,t.group_uid,t.origin_uid,max(w.check_plan) AS check_plan
  FROM watched w CROSS JOIN tasks t ON t.id=w.id GROUP BY t.id
),
-- Completing another prerequisite can change a dependent's plan without
-- touching the dependent's own timestamp.
prerequisites(id,kind,other_id,done,canceled) AS (
  SELECT t.id,l.kind,p.id,p.done,p.status='canceled'
  FROM tracked t CROSS JOIN agent_links l ON l.source=t.uid AND l.kind='depends_on_uids'
    JOIN tasks p ON p.uid=l.target WHERE t.check_plan AND p.deleted_at IS NULL
  UNION ALL
  SELECT t.id,l.kind,c.id,c.done,c.status='canceled'
  FROM tracked t CROSS JOIN agent_links l ON l.target=t.uid AND l.kind='parent_uid'
    JOIN tasks c ON c.uid=l.source WHERE t.check_plan AND c.deleted_at IS NULL
),
paths(uid) AS (
  SELECT uid FROM tracked
  UNION SELECT l.target FROM paths p JOIN agent_links l ON l.source=p.uid AND l.kind='parent_uid'
)
SELECT '任务 #' || t.id AS label, json_array(t.uid,t.updated_at,t.updated_by,t.deleted_at,o.id) AS version
FROM tracked t LEFT JOIN tasks o ON o.uid=t.origin_uid AND o.deleted_at IS NULL
UNION ALL
SELECT '前置关系 #' || id, json_group_array(json_array(kind,other_id,done,canceled) ORDER BY kind,other_id)
FROM prerequisites GROUP BY id
UNION ALL
SELECT '层级编号 #' || c.id, json_array(p.id,p.uid,s.slot,p.deleted_at IS NOT NULL)
FROM paths a CROSS JOIN agent_links l ON l.source=a.uid AND l.kind='parent_uid'
JOIN tasks c ON c.uid=l.source JOIN tasks p ON p.uid=l.target
JOIN task_child_slots s ON s.parent_uid=p.uid AND s.child_uid=c.uid
UNION ALL
-- Only a new slot depends on the highest number ever reserved.
SELECT '子任务编号 #' || p.id, json_group_array(json_array(c.id,s.slot,
  CASE WHEN s.slot IS NULL THEN (SELECT max(slot) FROM task_child_slots WHERE parent_uid=p.uid) END
) ORDER BY c.id)
FROM ops o JOIN tasks p ON p.id=o.parent
LEFT JOIN tasks c ON o.action<>'create' AND c.id=o.id
LEFT JOIN task_child_slots s ON s.parent_uid=p.uid AND s.child_uid=c.uid
GROUP BY p.id
UNION ALL
SELECT '任务组 ' || uid, json_array(updated_at,updated_by) FROM task_groups WHERE uid IN (
  SELECT group_uid FROM tracked UNION SELECT json_extract(op,'$.group_id') FROM ops
)
UNION ALL
-- Deleting a task hides all its notes, including private notes. A split
-- only reads the reusable ones and must not depend on unrelated edits.
SELECT '任务备注 #' || t.id, json_group_array(json_array(n.uid,n.updated_at,n.updated_by) ORDER BY n.uid)
FROM tasks t CROSS JOIN task_comments n ON n.task_uid=t.uid
WHERE n.deleted_at IS NULL AND t.id IN (SELECT id FROM ops WHERE action IN ('delete','restore','add_note'))
GROUP BY t.id
UNION ALL
SELECT '复用备注 #' || t.id, json_group_array(json_array(n.uid,n.updated_at,n.updated_by) ORDER BY n.uid)
FROM tasks t CROSS JOIN task_comments n ON n.task_uid=t.uid
WHERE n.reusable=1 AND n.deleted_at IS NULL AND t.uid IN (SELECT uid FROM evidence)
GROUP BY t.id
