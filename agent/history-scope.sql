-- Inputs are the root, source group, split target, destination group and
-- explicit dependency replacements. Preserve the old board order for drafts.
WITH RECURSIVE args(root,source_group,target,destination,replacements) AS (VALUES(?,?,?,?,?)),
sources(id,uid) AS (
  SELECT id,uid FROM tasks CROSS JOIN args WHERE deleted_at IS NULL AND done=1
    AND (id=root OR group_uid=source_group)
  UNION
  SELECT c.id,c.uid FROM sources p JOIN task_child_slots s ON s.parent_uid=p.uid
    JOIN tasks c ON c.uid=s.child_uid CROSS JOIN args
    WHERE source_group IS NULL AND c.done=1 AND c.deleted_at IS NULL
      AND json_extract(c.links,'$.parent_uid')=p.uid
),
copy_paths(uid) AS (
  SELECT uid FROM tasks WHERE origin_uid IN (SELECT uid FROM sources) AND deleted_at IS NULL AND status<>'canceled'
  UNION SELECT l.target FROM copy_paths c JOIN agent_links l ON l.source=c.uid AND l.kind='parent_uid'
),
target_tree(id,uid) AS (
  SELECT id,uid FROM args JOIN tasks ON id=target
  UNION
  SELECT c.id,c.uid FROM target_tree p JOIN agent_links l ON l.target=p.uid AND l.kind='parent_uid'
    JOIN tasks c ON c.uid=l.source CROSS JOIN args
    WHERE (p.id=args.target OR c.uid IN copy_paths) AND c.deleted_at IS NULL AND c.status<>'canceled'
),
wanted(id) AS (
  SELECT id FROM sources
  UNION SELECT id FROM target_tree
  UNION SELECT id FROM tasks JOIN args ON group_uid=destination
  UNION SELECT t.id FROM sources p JOIN tasks o ON o.id=p.id
    CROSS JOIN json_each(o.links,'$.depends_on_uids') d JOIN tasks t ON t.uid=d.value
  UNION SELECT value FROM args, json_each(replacements)
)
SELECT id FROM tasks WHERE id IN wanted AND status<>'canceled' AND deleted_at IS NULL
ORDER BY done ASC,priority DESC,id ASC
