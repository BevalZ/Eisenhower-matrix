-- Bind one timestamp, the next local midnight and an optional group UID.
-- Do not bring task bodies, events or unbounded relationship arrays into this view.
WITH RECURSIVE
args(now_ms, midnight, scope) AS (VALUES(?, ?, ?)),
edges AS (
  /* task-edges.sql */
),
waits(task, prerequisite, canceled) AS MATERIALIZED (
  SELECT DISTINCT CASE WHEN kind='parent' THEN target_id ELSE source_id END,
    CASE WHEN kind='parent' THEN source_id ELSE target_id END,
    canceled AND kind='dependency'
  FROM edges WHERE pending AND NOT hidden AND kind<>'related'
),
blocks AS (
  SELECT CAST(task AS INTEGER) AS task, count(DISTINCT prerequisite) AS n, max(canceled) AS canceled,max(prerequisite=0) AS external
  FROM waits GROUP BY task
),
board AS MATERIALIZED (
  SELECT t.id,t.quadrant AS q,t.priority,t.due_at AS due,t.status,
    coalesce(b.n,0) AS blocked,coalesce(b.external,0) AS external,coalesce(b.canceled,0) AS canceled,
    t.status IN ('pending','in_progress') AS active,
    t.due_at IS NOT NULL AND t.due_at<now_ms AS overdue,
    t.due_at>=now_ms AND t.due_at<midnight AS today,
    t.quadrant IN (2,4) AND t.due_at<=now_ms+172800000 AS promote
  FROM tasks t CROSS JOIN args
  LEFT JOIN blocks b ON b.task=t.id
  LEFT JOIN task_groups g ON g.uid=t.group_uid
  WHERE t.done=0 AND t.deleted_at IS NULL AND t.status<>'canceled'
    AND t.archived_at IS NULL AND g.archived_at IS NULL
    AND (scope IS NULL OR t.group_uid=scope)
),
attention AS MATERIALIZED (SELECT * FROM board WHERE overdue OR today OR promote),
ready AS MATERIALIZED (SELECT * FROM attention WHERE active AND blocked=0),
quadrants(num) AS (VALUES (1),(2),(3),(4)),
sections(name, n, ids) AS MATERIALIZED (
  SELECT 'overdue',count(*),(SELECT json_group_array(id) FROM
    (SELECT id FROM attention WHERE overdue ORDER BY due,priority DESC,id LIMIT 5)) FROM attention WHERE overdue
  UNION ALL
  SELECT 'due_today',count(*),(SELECT json_group_array(id) FROM
    (SELECT id FROM attention WHERE today ORDER BY due,priority DESC,id LIMIT 3)) FROM attention WHERE today
  UNION ALL
  SELECT 'promote',count(*),(SELECT json_group_array(id) FROM
    (SELECT id FROM attention WHERE promote ORDER BY due,priority DESC,id LIMIT 2)) FROM attention WHERE promote
  UNION ALL
  SELECT 'ready',count(*),(SELECT json_group_array(id) FROM
    (SELECT id FROM ready ORDER BY due,priority DESC,id LIMIT 3)) FROM ready
  UNION ALL
  SELECT 'q'||num,(SELECT count(*) FROM board WHERE +q=num),(SELECT json_group_array(id)
    FROM (SELECT id FROM board WHERE +q=num ORDER BY priority DESC,id LIMIT 1))
  FROM quadrants
),
selected(id) AS (SELECT DISTINCT j.value FROM sections s,json_each(s.ids) j),
paths(id,uid,parent,display,depth) AS (
  SELECT t.id,t.uid,json_extract(t.links,'$.parent_uid'),'',0 FROM tasks t JOIN selected x ON t.id=x.id
  UNION ALL
  SELECT p.id,t.uid,json_extract(t.links,'$.parent_uid'),'.'||s.slot||p.display,depth+1
  FROM paths p JOIN task_child_slots s ON s.child_uid=p.uid AND s.parent_uid=p.parent
  JOIN tasks t ON t.uid=p.parent WHERE depth<20
),
labels AS (
  SELECT p.id,cast(t.id AS TEXT)||p.display AS label FROM paths p JOIN tasks t ON t.uid=p.uid
    WHERE p.parent IS NULL AND length(p.display)<100
),
details AS (
  SELECT x.id, json_object(
    'id',x.id,'display_id',coalesce(l.label,cast(x.id AS TEXT)),
    'title',substr(t.title,1,48),'truncated',json(CASE WHEN length(t.title)>48 OR l.label IS NULL THEN 'true' ELSE 'false' END),
    'status',x.status,'quadrant',x.q,'priority',x.priority,'due_at',x.due,
    'actionable',json(CASE WHEN x.active AND x.blocked=0 THEN 'true' ELSE 'false' END),
    'reason',CASE WHEN x.status='waiting' THEN 'waiting' WHEN x.status='in_review' THEN 'in_review'
       WHEN x.canceled THEN 'canceled_dependency' WHEN x.blocked>0 THEN 'blocked'
       WHEN x.overdue THEN 'overdue' WHEN x.today THEN 'due_today' WHEN x.promote THEN 'promote' ELSE 'quadrant' END,
    'blocked_outside_scope',json(CASE WHEN x.external THEN 'true' ELSE 'false' END),
    'blocked_count',x.blocked,'canceled_dependency',json(CASE WHEN x.canceled THEN 'true' ELSE 'false' END),
    'blocked_by_ids',json((SELECT json_group_array(prerequisite) FROM
        (SELECT DISTINCT prerequisite FROM waits WHERE task=x.id AND prerequisite<>0 ORDER BY prerequisite LIMIT 3))),
    'unlock_count',(SELECT count(DISTINCT w.task) FROM waits w JOIN board y ON y.id=w.task
        WHERE w.prerequisite=x.id AND y.active AND y.blocked=1 AND x.active AND x.blocked=0),
    'unlocks',json((SELECT json_group_array(task) FROM
        (SELECT DISTINCT w.task FROM waits w JOIN board y ON y.id=w.task
         WHERE w.prerequisite=x.id AND y.active AND y.blocked=1 AND x.active AND x.blocked=0 ORDER BY w.task LIMIT 3)))
  ) AS item
  FROM selected s JOIN board x ON x.id=s.id JOIN tasks t ON t.id=x.id LEFT JOIN labels l ON l.id=x.id
)
SELECT json_object(
  'view','brief','generated_at',now_ms,'today_end_exclusive',midnight,
  'pending_count',(SELECT count(*) FROM board),
  'attention_count',(SELECT count(*) FROM attention),
  'ready_count',(SELECT count(*) FROM ready),
  'waiting_count',(SELECT count(*) FROM attention WHERE status='waiting'),
  'in_review_count',(SELECT count(*) FROM attention WHERE status='in_review'),
  'blocked_count',(SELECT count(*) FROM attention WHERE blocked>0),
  'sections',json((SELECT json_group_object(name,json_object(
    'count',n,'ids',json(ids),'truncated',json(CASE WHEN n>json_array_length(ids) THEN 'true' ELSE 'false' END)
  )) FROM sections)),
  'tasks',json((SELECT json_group_array(json(item)) FROM (SELECT item FROM details ORDER BY id))),
  'more','list_tasks(compact=true, consistent=true, archived=false) · 保持同一组，按象限或截止范围继续。关系各列最多 3 项，用 ids 读取完整详情。'
) AS brief FROM args
