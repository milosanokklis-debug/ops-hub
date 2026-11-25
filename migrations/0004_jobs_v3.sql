-- ops-hub schema v3 (Shared contract v3): v3 job states and fields, question audiences, flags, progress log.
-- SQLite cannot change a CHECK, so jobs is rebuilt. Every v1 state stays valid and every new column is nullable
-- or has a default, so the Worker deployed before this migration keeps working until the v3 Worker is deployed.
-- questions references jobs(id), and dropping a referenced table counts as deleting its rows even when the check is
-- deferred. So questions is moved aside first and rebuilt (with its v3 columns) after jobs, then filled back.
PRAGMA defer_foreign_keys = true;

CREATE TABLE questions_old AS SELECT id, job_id, text, answer, asked_at, answered_at, wtoken FROM questions;
DROP TABLE questions;

CREATE TABLE jobs_v3 (
  id                TEXT PRIMARY KEY,
  lane              TEXT NOT NULL CHECK (lane IN ('personal', 'work')),
  repo              TEXT NOT NULL,
  path              TEXT NOT NULL,
  title             TEXT NOT NULL,
  prompt            TEXT NOT NULL,
  idempotency_key   TEXT NOT NULL,
  state             TEXT NOT NULL CHECK (state IN (
                      'ready', 'claimed', 'questions', 'running',
                      'draft', 'qualifying', 'needs_answers', 'awaiting_approval', 'approved', 'building',
                      'review', 'done', 'failed', 'dead')),
  lease_expires_at  TEXT,
  attempts          INTEGER NOT NULL DEFAULT 0,
  pr_url            TEXT,
  note              TEXT,
  claimed_by        TEXT,
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL,
  wtoken            TEXT,
  flow              TEXT NOT NULL DEFAULT 'v1' CHECK (flow IN ('v1', 'v3')),
  handoff           TEXT,
  brief             TEXT,
  agent             TEXT,
  tier              TEXT CHECK (tier IS NULL OR tier IN ('opus', 'sonnet')),
  reasoning         TEXT,
  decision_note     TEXT,
  session_ref       TEXT,
  branch            TEXT,
  last_activity_at  TEXT
);

INSERT INTO jobs_v3 (id, lane, repo, path, title, prompt, idempotency_key, state, lease_expires_at, attempts, pr_url, note, claimed_by, created_at, updated_at, wtoken)
  SELECT id, lane, repo, path, title, prompt, idempotency_key, state, lease_expires_at, attempts, pr_url, note, claimed_by, created_at, updated_at, wtoken FROM jobs;

DROP TABLE jobs;
ALTER TABLE jobs_v3 RENAME TO jobs;

CREATE UNIQUE INDEX jobs_idempotency_key ON jobs (idempotency_key);
CREATE INDEX jobs_lane_state_created ON jobs (lane, state, created_at);
CREATE INDEX jobs_repo_path_state ON jobs (repo, path, state);

CREATE TABLE questions (
  id           TEXT PRIMARY KEY,
  job_id       TEXT NOT NULL REFERENCES jobs(id),
  text         TEXT NOT NULL,
  answer       TEXT,
  asked_at     TEXT NOT NULL,
  answered_at  TEXT,
  wtoken       TEXT,
  audience     TEXT NOT NULL DEFAULT 'owner' CHECK (audience IN ('owner', 'steven')),
  answered_by  TEXT
);
-- rowid order is kept: questions are listed by asked_at, then rowid.
INSERT INTO questions (id, job_id, text, answer, asked_at, answered_at, wtoken)
  SELECT id, job_id, text, answer, asked_at, answered_at, wtoken FROM questions_old ORDER BY rowid;
DROP TABLE questions_old;
CREATE INDEX questions_job ON questions (job_id);

CREATE TABLE job_flags (
  id          TEXT PRIMARY KEY,
  job_id      TEXT NOT NULL REFERENCES jobs(id),
  kind        TEXT NOT NULL CHECK (kind IN ('stalled', 'question', 'helpmee', 'devops')),
  reason      TEXT NOT NULL,
  set_by      TEXT NOT NULL,
  set_at      TEXT NOT NULL,
  cleared_at  TEXT,
  cleared_by  TEXT,
  wtoken      TEXT
);
-- At most one active flag of each kind per job.
CREATE UNIQUE INDEX job_flags_active ON job_flags (job_id, kind) WHERE cleared_at IS NULL;
CREATE INDEX job_flags_job ON job_flags (job_id, set_at);

-- The progress log is append-only.
CREATE TABLE job_progress (
  id         TEXT PRIMARY KEY,
  job_id     TEXT NOT NULL REFERENCES jobs(id),
  at         TEXT NOT NULL,
  actor      TEXT NOT NULL,
  text       TEXT NOT NULL,
  issue_url  TEXT,
  pr_url     TEXT,
  step       INTEGER,
  of         INTEGER
);
CREATE INDEX job_progress_job ON job_progress (job_id, at);
CREATE TRIGGER job_progress_no_update BEFORE UPDATE ON job_progress BEGIN SELECT RAISE(ABORT, 'progress is append-only'); END;
CREATE TRIGGER job_progress_no_delete BEFORE DELETE ON job_progress BEGIN SELECT RAISE(ABORT, 'progress is append-only'); END;
