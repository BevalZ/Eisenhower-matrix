-- Inputs are the root, source group, split target, destination group and
-- explicit dependency replacements. Preserve the old board order for drafts.
WITH RECURSIVE args(root,source_group,target,destination,replacements) AS (VALUES(?,?,?,?,?)),
roots(id) AS (
  SELECT root FROM args
  UNION ALL SELECT id FROM args JOIN tasks ON group_uid=source_group
),
sources(id,uid) AS (
  SELECT t.id,t.uid FROM roots r CROSS JOIN tasks t ON t.id=r.id WHERE t.done=1 AND t.deleted_at IS NULL
  UNION
  SELECT c.id,c.uid FROM sources p CROSS JOIN args
    CROSS JOIN agent_links l ON l.target=p.uid AND l.kind='parent_uid'
    CROSS JOIN tasks c ON c.uid=l.source
    WHERE source_group IS NULL AND c.done=1 AND c.deleted_at IS NULL
),
-- Follow only paths to source group members or their live copies.
copy_paths(uid) AS (
  SELECT uid FROM sources
  UNION SELECT uid FROM tasks WHERE origin_uid IN (SELECT uid FROM sources) AND deleted_at IS NULL AND status<>'canceled'
  UNION SELECT l.target FROM copy_paths c CROSS JOIN agent_links l ON l.source=c.uid AND l.kind='parent_uid'
),
source_parents(uid) AS (
  SELECT target FROM agent_links WHERE kind='parent_uid' AND source IN (SELECT uid FROM sources)
  INTERSECT SELECT uid FROM sources
),
-- Only the target and already copied parents need sibling-title checks.
target_tree(id,uid,check_children) AS (
  SELECT id,uid,1 FROM args JOIN tasks ON id=target
  UNION
  SELECT c.id,c.uid,c.status<>'canceled' AND (c.origin_uid IN source_parents OR c.uid IN source_parents)
    FROM target_tree p JOIN agent_links l ON l.target=p.uid AND l.kind='parent_uid'
    JOIN tasks c ON c.uid=l.source
    WHERE (p.check_children OR l.source IN copy_paths) AND c.deleted_at IS NULL
),
wanted(id) AS (
  SELECT id FROM sources
  UNION SELECT id FROM target_tree
  UNION SELECT id FROM tasks JOIN args ON group_uid=destination
  UNION SELECT t.id FROM sources p CROSS JOIN agent_links l ON l.source=p.uid AND l.kind='depends_on_uids'
    CROSS JOIN tasks t ON t.uid=l.target
  UNION SELECT value FROM args, json_each(replacements)
)
SELECT id FROM tasks WHERE id IN wanted AND deleted_at IS NULL
  AND (status<>'canceled' OR id IN (SELECT id FROM target_tree WHERE uid IN copy_paths))
ORDER BY done ASC,priority DESC,id ASC
