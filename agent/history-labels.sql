-- Walk up only the finalists' paths, including hidden ancestors. Count steps
-- against the original completed range, not just other search hits.
WITH RECURSIVE args(scope,since,until) AS (VALUES(?,?,?)),
paths(id,uid,parent_uid,root,suffix,seen) AS (
  SELECT id,uid,json_extract(links,'$.parent_uid'),id,'',','||id||',' FROM tasks
   WHERE id IN (SELECT value FROM json_each(?))
  UNION ALL
  SELECT path.id,p.uid,json_extract(p.links,'$.parent_uid'),p.id,'.'||s.slot||path.suffix,path.seen||p.id||','
    FROM paths path JOIN task_child_slots s ON s.child_uid=path.uid AND s.parent_uid=path.parent_uid
    JOIN tasks p ON p.uid=s.parent_uid WHERE instr(path.seen,','||p.id||',')=0
)
SELECT paths.id,root||suffix AS display_id,
       (SELECT count(*) FROM task_child_slots s JOIN tasks c ON c.uid=s.child_uid
         WHERE s.parent_uid=t.uid AND json_extract(c.links,'$.parent_uid')=t.uid
           AND c.done=1 AND c.deleted_at IS NULL AND c.status<>'canceled'
           AND (scope IS NULL OR c.group_uid=scope)
           AND (since IS NULL OR c.completed_at>=since)
           AND (until IS NULL OR c.completed_at<=until)) AS steps
FROM paths JOIN tasks t ON t.id=paths.id CROSS JOIN args
WHERE NOT EXISTS (SELECT 1 FROM task_child_slots s JOIN tasks p ON p.uid=s.parent_uid
                   WHERE s.parent_uid=paths.parent_uid AND s.child_uid=paths.uid)
