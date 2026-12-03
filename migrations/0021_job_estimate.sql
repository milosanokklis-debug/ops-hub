-- Contract v3.30: the Qualifier's size estimate of a job, JSON text {bucket, reason, basis_job_ids, low_confidence}; null when none.
ALTER TABLE jobs ADD COLUMN estimate TEXT;
