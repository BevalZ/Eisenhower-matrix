-- Read only decision metadata. The in-process response may contain a private
-- message or tasks outside this project. Never surface those in a handoff.
WITH args(ids,cutoff) AS (VALUES(?,?)),
receipts AS (
  SELECT j.key AS pos,j.value AS id,r.session_id IS NULL AS missing,
    CASE WHEN r.saved_at>cutoff THEN r.summary END AS summary
  FROM args CROSS JOIN json_each(ids) j LEFT JOIN agent_reviews r ON r.session_id=j.value
)
SELECT json_object(
  'session_id',id,
  'status',CASE WHEN missing THEN 'unknown' WHEN summary IS NULL THEN 'expired' ELSE json_extract(summary,'$.action') END,
  'outcome',json_extract(summary,'$.outcome'),
  'applied_count',json_extract(summary,'$.applied_count'),
  'rejected_count',json_extract(summary,'$.rejected_count'),
  'failed_count',json_array_length(summary,'$.failed_indices'),
  'submitted_at',json_extract(summary,'$.submitted_at')
) AS receipt FROM receipts ORDER BY pos
