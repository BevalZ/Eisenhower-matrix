-- Same row shape as task-edges.sql. Load both directions for requested
-- tasks, and just the parent chain needed to reconstruct each full label.
WITH RECURSIVE
wanted(uid) AS (SELECT uid FROM tasks WHERE id IN (SELECT value FROM json_each(?))),
ancestors(uid) AS (
  SELECT uid FROM wanted
  UNION SELECT l.target FROM ancestors a JOIN agent_links l ON l.source=a.uid AND l.kind='parent_uid'
),
links AS (
  SELECT * FROM agent_links WHERE source IN wanted
  UNION SELECT * FROM agent_links WHERE target IN wanted
  UNION SELECT * FROM agent_links WHERE source IN ancestors AND kind='parent_uid'
)
SELECT s.id AS source_id,t.id AS target_id,
       s.done=0 AND t.done=0 AND s.status<>'canceled' AND (l.kind<>'parent_uid' OR t.status<>'canceled') AS pending,
       CASE l.kind WHEN 'parent_uid' THEN 'parent' WHEN 'depends_on_uids' THEN 'dependency' ELSE 'related' END AS kind,
       s.deleted_at IS NOT NULL OR t.deleted_at IS NOT NULL AS hidden,
       t.status='canceled' AS canceled,
       CASE WHEN l.kind='parent_uid' THEN (SELECT slot FROM task_child_slots WHERE parent_uid=t.uid AND child_uid=s.uid) END AS child_slot
FROM links l CROSS JOIN tasks s CROSS JOIN tasks t WHERE s.uid=l.source AND t.uid=l.target
UNION ALL SELECT id,0,1,'external',0,0,NULL FROM agent_hidden_blockers
