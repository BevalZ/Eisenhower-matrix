-- Same ordering as overdue + due today + top Q1 with duplicates removed.
-- Keep metadata aggregation independent of the number of exposed cards.
WITH args(now_ms, midnight, first_day) AS (VALUES(?,?,?)),
pending AS MATERIALIZED (
  SELECT id,priority,due_at,quadrant FROM tasks
   WHERE deleted_at IS NULL AND done=0 AND status<>'canceled'
)
SELECT
  (SELECT count(*) FROM pending WHERE due_at<now_ms) AS overdue,
  (SELECT count(*) FROM pending WHERE due_at>=now_ms AND due_at<midnight) AS due_today,
  (SELECT count(*) FROM pending WHERE quadrant IN (2,4) AND due_at<=now_ms+172800000) AS promote,
  (SELECT json_group_array(id) FROM (
    SELECT id FROM pending CROSS JOIN args WHERE due_at<midnight OR quadrant=1
     ORDER BY CASE WHEN due_at<midnight THEN 0 ELSE 1 END,
       CASE WHEN due_at<midnight THEN due_at END,priority DESC,id LIMIT 5
  )) AS focus_ids,
  (SELECT json_group_array(id) FROM (
    SELECT id FROM tasks CROSS JOIN args WHERE done=1 AND deleted_at IS NULL AND completed_at>=first_day
     ORDER BY completed_at DESC,id DESC LIMIT 15
  )) AS completed_ids
FROM args
