-- Net changes in a bounded local interval. Every returned entity is resolved
-- against the same snapshot. Never expose old links, notes or moved-out titles.
WITH RECURSIVE
args(lo,hi,scope) AS (VALUES(?,?,?)),
events AS MATERIALIZED (
  SELECT c.kind,c.uid,c.was_group,c.in_group,c.old_links FROM args CROSS JOIN agent_changes c
   WHERE c.seq>lo AND c.seq<=hi
),
roots(uid) AS (SELECT DISTINCT uid FROM events WHERE kind IN ('task','path')),
groups(uid) AS (SELECT DISTINCT uid FROM events WHERE kind='group'),
paths(uid) AS (
  SELECT uid FROM roots
  UNION
  SELECT e.source FROM paths p JOIN agent_links e ON e.target=p.uid AND e.kind='parent_uid'
),
affected(uid) AS (
  SELECT uid FROM paths
  UNION SELECT uid FROM events WHERE kind='note'
  UNION SELECT source FROM agent_links WHERE target IN roots
  UNION SELECT target FROM agent_links WHERE source IN roots
  UNION SELECT j.value FROM events c CROSS JOIN json_each(c.old_links) e
    CROSS JOIN json_each(CASE WHEN e.type='array' THEN e.value ELSE json_array(e.value) END) j
    WHERE c.old_links IS NOT NULL AND j.type='text'
  UNION SELECT uid FROM tasks WHERE origin_uid IN roots
  UNION SELECT uid FROM tasks WHERE group_uid IN groups
),
moved(uid) AS (SELECT DISTINCT uid FROM events,args WHERE kind='task' AND (was_group=scope OR in_group=scope)),
entities(kind,uid,id,removed,note_changed,direct) AS (
  SELECT 'task',a.uid,t.id,t.id IS NULL OR t.deleted_at IS NOT NULL OR (scope IS NOT NULL AND t.group_uid IS NOT scope),
    a.uid IN (SELECT uid FROM events WHERE kind='note'),
    a.uid IN (SELECT uid FROM events WHERE kind<>'group')
  FROM affected a CROSS JOIN args LEFT JOIN tasks t ON t.uid=a.uid
  WHERE scope IS NULL OR t.group_uid=scope OR a.uid IN moved
  UNION ALL
  SELECT 'group',g.uid,NULL,t.uid IS NULL,0,1
  FROM groups g CROSS JOIN args LEFT JOIN task_groups t ON t.uid=g.uid
  WHERE scope IS NULL OR g.uid=scope
)
SELECT kind,uid,CASE WHEN removed THEN NULL ELSE id END AS id,removed,note_changed,direct
FROM entities ORDER BY kind,uid LIMIT ? OFFSET ?
