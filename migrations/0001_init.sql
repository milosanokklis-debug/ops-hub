-- ops-hub schema v1 (Shared contract v1). Times are ISO 8601 UTC strings written by the Worker.
-- wtoken: a per-request nonce set on every row a write changes, so the event insert in the same
-- D1 batch can select exactly those rows (and nothing when the write was a no-op).

CREATE TABLE devices (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  lane        TEXT NOT NULL CHECK (lane IN ('personal', 'work')),
  public_key  TEXT NOT NULL,
  created_at  TEXT NOT NULL
);

CREATE TABLE heartbeats (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  device_id     TEXT NOT NULL REFERENCES devices(id),
  at            TEXT NOT NULL,
  running_jobs  TEXT NOT NULL CHECK (json_valid(running_jobs)),
  disk_free_gb  REAL
);
CREATE INDEX heartbeats_device_at ON heartbeats (device_id, at);

CREATE TABLE tasks (
  id            TEXT PRIMARY KEY,
  source        TEXT NOT NULL CHECK (source IN ('canvas', 'gmail', 'scholarship', 'manual')),
  source_id     TEXT NOT NULL,
  lane          TEXT NOT NULL CHECK (lane IN ('personal', 'work')),
  kind          TEXT NOT NULL CHECK (kind IN ('homework', 'email', 'application', 'personal')),
  title         TEXT NOT NULL,
  url           TEXT,
  due_at        TEXT,
  estimate_min  INTEGER,
  status        TEXT NOT NULL CHECK (status IN ('open', 'in_progress', 'done', 'dropped')),
  important     INTEGER NOT NULL CHECK (important IN (0, 1)),
  meta          TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(meta)),
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL,
  wtoken        TEXT
);
CREATE UNIQUE INDEX tasks_source_source_id ON tasks (source, source_id);
CREATE INDEX tasks_lane_status ON tasks (lane, status);

CREATE TABLE jobs (
  id                TEXT PRIMARY KEY,
  lane              TEXT NOT NULL CHECK (lane IN ('personal', 'work')),
  repo              TEXT NOT NULL,
  path              TEXT NOT NULL,
  title             TEXT NOT NULL,
  prompt            TEXT NOT NULL,
  idempotency_key   TEXT NOT NULL,
  state             TEXT NOT NULL CHECK (state IN ('ready', 'claimed', 'questions', 'running', 'review', 'done', 'failed', 'dead')),
  lease_expires_at  TEXT,
  attempts          INTEGER NOT NULL DEFAULT 0,
  pr_url            TEXT,
  note              TEXT,
  claimed_by        TEXT,
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL,
  wtoken            TEXT
);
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
  wtoken       TEXT
);
CREATE INDEX questions_job ON questions (job_id);

CREATE TABLE events (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  at          TEXT NOT NULL,
  actor       TEXT NOT NULL,
  type        TEXT NOT NULL,
  subject_id  TEXT NOT NULL,
  data        TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(data))
);
CREATE INDEX events_at ON events (at);

-- The event log is append-only.
CREATE TRIGGER events_no_update BEFORE UPDATE ON events BEGIN SELECT RAISE(ABORT, 'events are append-only'); END;
CREATE TRIGGER events_no_delete BEFORE DELETE ON events BEGIN SELECT RAISE(ABORT, 'events are append-only'); END;
