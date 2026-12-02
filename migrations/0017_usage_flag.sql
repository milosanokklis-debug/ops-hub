-- Contract v3.27: flag kind `usage` (a Claude usage-limit pause). SQLite cannot change a CHECK, so job_flags is
-- rebuilt: rows moved aside, the table and its indexes created again with the new kind, rows copied back. No rename,
-- so the console_events trigger (it reads job_flags by name) is never checked against a missing table.
CREATE TABLE job_flags_old AS SELECT id, job_id, kind, reason, set_by, set_at, cleared_at, cleared_by, wtoken FROM job_flags;
DROP TABLE job_flags;

CREATE TABLE job_flags (
  id          TEXT PRIMARY KEY,
  job_id      TEXT NOT NULL REFERENCES jobs(id),
  kind        TEXT NOT NULL CHECK (kind IN ('stalled', 'question', 'helpmee', 'devops', 'usage')),
  reason      TEXT NOT NULL,
  set_by      TEXT NOT NULL,
  set_at      TEXT NOT NULL,
  cleared_at  TEXT,
  cleared_by  TEXT,
  wtoken      TEXT
);
INSERT INTO job_flags (id, job_id, kind, reason, set_by, set_at, cleared_at, cleared_by, wtoken)
  SELECT id, job_id, kind, reason, set_by, set_at, cleared_at, cleared_by, wtoken FROM job_flags_old;
DROP TABLE job_flags_old;
-- At most one active flag of each kind per job.
CREATE UNIQUE INDEX job_flags_active ON job_flags (job_id, kind) WHERE cleared_at IS NULL;
CREATE INDEX job_flags_job ON job_flags (job_id, set_at);
