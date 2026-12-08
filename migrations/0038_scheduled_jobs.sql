-- v3.57: scheduled jobs. A held job stays a draft with start_at or after_job_id set and released_at NULL. Additive only.
ALTER TABLE jobs ADD COLUMN start_at TEXT;
ALTER TABLE jobs ADD COLUMN after_job_id TEXT;
ALTER TABLE jobs ADD COLUMN after_delay_min INTEGER;
ALTER TABLE jobs ADD COLUMN released_at TEXT;
ALTER TABLE jobs ADD COLUMN trigger_failed_at TEXT;
-- The scheduled loop reads only held drafts: those due by time, and those waiting on another job.
CREATE INDEX jobs_held_at ON jobs (start_at) WHERE state = 'draft' AND released_at IS NULL AND start_at IS NOT NULL;
CREATE INDEX jobs_held_after ON jobs (after_job_id) WHERE state = 'draft' AND released_at IS NULL AND after_job_id IS NOT NULL;

-- Repeating schedules on a project: each run adds one project_role='change' job.
CREATE TABLE project_schedules (
  id          TEXT PRIMARY KEY,
  project_id  TEXT NOT NULL REFERENCES projects(id),
  cadence     TEXT NOT NULL CHECK (cadence IN ('daily', 'weekly')),
  at_hhmm     TEXT NOT NULL,
  weekday     TEXT CHECK (weekday IN ('mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun')),
  title       TEXT NOT NULL,
  prompt      TEXT NOT NULL,
  next_run_at TEXT NOT NULL,
  ended_at    TEXT,
  created_by  TEXT NOT NULL,
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL,
  CHECK ((cadence = 'weekly') = (weekday IS NOT NULL))
);
CREATE INDEX project_schedules_due ON project_schedules (next_run_at) WHERE ended_at IS NULL;
CREATE INDEX project_schedules_project ON project_schedules (project_id);
