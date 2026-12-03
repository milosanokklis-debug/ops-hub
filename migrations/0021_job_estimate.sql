-- Contract v3.30: the Qualifier's size estimate of a job, JSON text {bucket, reason, basis_job_ids, low_confidence}; null when none.
ALTER TABLE jobs ADD COLUMN estimate TEXT;
-- GET /jobs/history reads each done job's events (claims, rejects, retries, done) by subject, not by scanning the log.
CREATE INDEX IF NOT EXISTS events_subject_type ON events (subject_id, type);
