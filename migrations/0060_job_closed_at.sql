-- c460cc0d: when a job was completed or cancelled, for GET /jobs/closed. A job whose event is missing keeps null.
ALTER TABLE jobs ADD COLUMN closed_at TEXT;
UPDATE jobs SET closed_at = (SELECT MAX(e.at) FROM events e WHERE e.subject_id = jobs.id AND e.type = 'job.done') WHERE state = 'done';
UPDATE jobs SET closed_at = (SELECT MAX(e.at) FROM events e WHERE e.subject_id = jobs.id AND e.type = 'job.cancelled') WHERE state = 'failed' AND note LIKE 'cancelled%';
-- GET /jobs/closed spells the expression and the predicate literally to use it: https://www.sqlite.org/expridx.html
CREATE INDEX jobs_closed ON jobs (lane, COALESCE(closed_at, ''), id) WHERE state IN ('done', 'failed');
