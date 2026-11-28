-- Who created each job (device:<id>, person:<email> or service:<name>), for device self-approval (contract v3.9).
-- Additive and nullable: the deployed Worker keeps working. Backfilled from the job.created event; a job without one
-- stays NULL, and NULL never matches a device.
ALTER TABLE jobs ADD COLUMN created_by TEXT;
UPDATE jobs SET created_by = (SELECT actor FROM events e WHERE e.type = 'job.created' AND e.subject_id = jobs.id ORDER BY e.id LIMIT 1)
WHERE created_by IS NULL;
