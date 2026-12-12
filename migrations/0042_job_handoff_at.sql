-- v3.63: when the job's handoff was last stored (qualify, or a fix job created with one). Backfill: the latest
-- job.qualified event, else updated_at for a job that has a handoff.
ALTER TABLE jobs ADD COLUMN handoff_at TEXT;
UPDATE jobs SET handoff_at = COALESCE(
  (SELECT MAX(e.at) FROM events e WHERE e.subject_id = jobs.id AND e.type = 'job.qualified'),
  updated_at)
WHERE handoff IS NOT NULL AND handoff != '';
