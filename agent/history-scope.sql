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
wanted(id) AS (
  SELECT id FROM sources
  UNION SELECT target FROM args
  UNION SELECT c.id FROM args JOIN tasks p ON p.id=target
    JOIN task_child_slots s ON s.parent_uid=p.uid JOIN tasks c ON c.uid=s.child_uid
    WHERE json_extract(c.links,'$.parent_uid')=p.uid
  UNION SELECT id FROM tasks JOIN args ON group_uid=destination
  UNION SELECT t.id FROM sources p JOIN tasks o ON o.id=p.id
    CROSS JOIN json_each(o.links,'$.depends_on_uids') d JOIN tasks t ON t.uid=d.value
  UNION SELECT value FROM args, json_each(replacements)
)
SELECT id FROM tasks WHERE id IN wanted AND status<>'canceled' AND deleted_at IS NULL
ORDER BY done ASC,priority DESC,id ASC
