-- v3.48: the projects loop retries a dead section or change job of an AUTO project at most 3 times (then HELPMEE, 4).
ALTER TABLE jobs ADD COLUMN auto_retries INTEGER NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS jobs_auto_retry ON jobs (project_id) WHERE state = 'dead' AND auto_retries <= 3;
