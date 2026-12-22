-- f7e841a7: when a job stopped for good (dead, or failed and not cancelled). A job whose event is missing keeps null.
UPDATE jobs SET closed_at = (SELECT MAX(e.at) FROM events e WHERE e.subject_id = jobs.id AND e.type IN ('job.failed', 'job.lease_expired'))
  WHERE closed_at IS NULL AND (state = 'dead' OR (state = 'failed' AND COALESCE(note, '') NOT LIKE 'cancelled%'));
-- GET /jobs/closed?group= spells the expressions and the predicate literally to use it: https://www.sqlite.org/expridx.html
CREATE INDEX jobs_group_closed ON jobs (lane, COALESCE(project_id, NULLIF(repo, ''), 'none'), COALESCE(closed_at, ''), id) WHERE state IN ('done', 'failed', 'dead');
