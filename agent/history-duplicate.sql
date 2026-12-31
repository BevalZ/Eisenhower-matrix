-- Split drafts check the target's direct children and the eventual siblings.
-- Reuse drafts check the destination group instead.
WITH args(task_id,target_id,destination) AS (VALUES(?,?,?)),
candidates(id) AS (
  SELECT c.id FROM args a JOIN tasks c ON c.group_uid=a.destination WHERE a.target_id IS NULL
  UNION ALL
  SELECT c.id FROM args a JOIN tasks root ON root.id=a.target_id JOIN tasks step ON step.id=a.task_id
    JOIN agent_links l ON l.target IN (root.uid,json_extract(step.links,'$.parent_uid')) AND l.kind='parent_uid'
    JOIN tasks c ON c.uid=l.source
)
SELECT EXISTS(
  SELECT 1 FROM args a JOIN tasks t ON t.id=a.task_id JOIN tasks other ON other.id IN candidates
  WHERE other.id<>t.id AND other.deleted_at IS NULL AND other.status<>'canceled'
    AND lower(trim(other.title))=lower(trim(t.title))
) AS duplicate
