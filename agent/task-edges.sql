-- Both bridges resolve stable UIDs against the local database. Walk only linked
-- rows, even on boards with a long history. Tombstones participate in
-- validation, never in the visible list. A direct link is pending only
-- while both ends are unfinished. Scoring and dates belong to each task.
SELECT s.id AS source_id, t.id AS target_id, s.done = 0 AND t.done = 0 AND s.status <> 'canceled'
       AND (e.key <> 'parent_uid' OR t.status <> 'canceled') AS pending,
       CASE WHEN e.key = 'parent_uid' THEN 'parent'
            WHEN e.key = 'depends_on_uids' THEN 'dependency'
            ELSE 'related' END AS kind,
       s.deleted_at IS NOT NULL OR t.deleted_at IS NOT NULL AS hidden,
       t.status = 'canceled' AS canceled,
       CASE WHEN e.key = 'parent_uid' THEN (
         SELECT slot FROM task_child_slots WHERE parent_uid = t.uid AND child_uid = s.uid
       ) END AS child_slot
FROM tasks s
CROSS JOIN json_each(s.links) e
CROSS JOIN json_each(CASE WHEN e.type = 'array' THEN e.value ELSE json_array(e.value) END) j
CROSS JOIN tasks t
WHERE s.links IS NOT NULL AND j.type = 'text' AND t.uid = j.value
UNION ALL SELECT id,0,1,'external',0,0,NULL FROM agent_hidden_blockers
