-- Only for a restricted read transaction. Always ROLLBACK, including success.
-- Filter at the source so aggregates, history, exact lookups, pagination and
-- both directions of a link all operate on the same permitted rows.
CREATE TEMP TABLE task_groups AS SELECT * FROM main.task_groups
 WHERE uid IN (SELECT value FROM main.agent_access,json_each(group_ids));
CREATE TEMP VIEW tasks AS SELECT * FROM main.tasks
 WHERE group_uid IN (SELECT uid FROM temp.task_groups);
CREATE TEMP VIEW task_comments AS SELECT * FROM main.task_comments
 WHERE task_uid IN (SELECT uid FROM temp.tasks);
CREATE TEMP VIEW task_events AS SELECT * FROM main.task_events
 WHERE task_id IN (SELECT id FROM temp.tasks);
CREATE TEMP VIEW agent_handoffs AS SELECT * FROM main.agent_handoffs
 WHERE group_uid IN (SELECT uid FROM temp.task_groups);
CREATE TEMP VIEW agent_reviews AS SELECT * FROM main.agent_reviews
 WHERE instr(session_id, (SELECT 'r_'||epoch||'_'||version||'_' FROM main.agent_store,main.agent_access))=1;
-- Preserve the fact of a block, but no outside ID, status or title. Collapse
-- multiple hidden blockers into one fact so counts do not reveal their number.
CREATE TEMP TABLE agent_hidden_blockers AS
  SELECT s.id FROM main.agent_links l JOIN temp.tasks s ON l.source=s.uid
    JOIN main.tasks t ON t.uid=l.target
    WHERE l.kind='depends_on_uids' AND s.deleted_at IS NULL AND t.deleted_at IS NULL
      AND s.done=0 AND t.done=0 AND s.status<>'canceled'
      AND NOT EXISTS(SELECT 1 FROM temp.task_groups g WHERE g.uid=t.group_uid)
  UNION
  SELECT p.id FROM main.agent_links l JOIN temp.tasks p ON l.target=p.uid
    JOIN main.tasks c ON c.uid=l.source
    WHERE l.kind='parent_uid' AND p.deleted_at IS NULL AND c.deleted_at IS NULL
      AND p.done=0 AND c.done=0 AND p.status<>'canceled' AND c.status<>'canceled'
      AND NOT EXISTS(SELECT 1 FROM temp.task_groups g WHERE g.uid=c.group_uid);
