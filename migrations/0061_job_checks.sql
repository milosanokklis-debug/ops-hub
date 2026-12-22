-- cf35d363: the Taskmaster's checks of finished jobs, the fix jobs they filed, and the steps only the owner can do.
CREATE TABLE job_checks (
  id               TEXT PRIMARY KEY,
  job_id           TEXT NOT NULL,
  lane             TEXT NOT NULL CHECK (lane IN ('personal', 'work', 'hub')),
  round            INTEGER NOT NULL,
  trigger          TEXT NOT NULL CHECK (trigger IN ('done', 'fix_done', 'todo_ticked', 'backlog')),
  state            TEXT NOT NULL DEFAULT 'waiting' CHECK (state IN ('waiting', 'checking', 'settled')),
  outcome          TEXT CHECK (outcome IN ('confirmed', 'problems', 'waits_owner', 'cannot_verify')),
  items            TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(items)),
  versions         TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(versions)),
  reason           TEXT,
  job_closed_at    TEXT,
  device_id        TEXT,
  token_hash       TEXT,
  lease_expires_at TEXT,
  tries            INTEGER NOT NULL DEFAULT 0,
  not_before       TEXT,
  queued_at        TEXT NOT NULL,
  claimed_at       TEXT,
  settled_at       TEXT,
  CHECK ((state = 'settled') = (outcome IS NOT NULL))
);
CREATE UNIQUE INDEX job_checks_open ON job_checks (job_id) WHERE state != 'settled';
CREATE UNIQUE INDEX job_checks_round ON job_checks (job_id, round);
CREATE INDEX job_checks_lane_state ON job_checks (lane, state, queued_at);
-- The claim: per trigger, the check that has been ready longest.
CREATE INDEX job_checks_ready ON job_checks (lane, trigger, COALESCE(not_before, queued_at), job_closed_at) WHERE state = 'waiting';
CREATE INDEX job_checks_lane_claimed ON job_checks (lane, claimed_at);

-- created 1: the check filed the job (it gets no check of its own); 0: it linked a job that was already open.
CREATE TABLE check_fixes (
  id          TEXT PRIMARY KEY,
  check_id    TEXT NOT NULL,
  job_id      TEXT NOT NULL,
  fix_job_id  TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  created     INTEGER NOT NULL CHECK (created IN (0, 1)),
  recheck_due INTEGER NOT NULL DEFAULT 1 CHECK (recheck_due IN (0, 1)),
  created_at  TEXT NOT NULL,
  UNIQUE (check_id, fix_job_id)
);
CREATE INDEX check_fixes_job ON check_fixes (job_id);
CREATE INDEX check_fixes_fix_job ON check_fixes (fix_job_id);
CREATE INDEX check_fixes_fingerprint ON check_fixes (fingerprint);
CREATE INDEX check_fixes_due ON check_fixes (job_id) WHERE recheck_due = 1;

CREATE TABLE owner_todos (
  id          TEXT PRIMARY KEY,
  lane        TEXT NOT NULL CHECK (lane IN ('personal', 'work', 'hub')),
  job_id      TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  title       TEXT NOT NULL,
  steps       TEXT NOT NULL,
  blocks      TEXT NOT NULL,
  state       TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'done', 'dismissed')),
  recheck_due INTEGER NOT NULL DEFAULT 0 CHECK (recheck_due IN (0, 1)),
  created_by  TEXT NOT NULL,
  created_at  TEXT NOT NULL,
  closed_by   TEXT,
  closed_at   TEXT,
  UNIQUE (job_id, fingerprint)
);
CREATE INDEX owner_todos_lane_state ON owner_todos (lane, state, created_at);
CREATE INDEX owner_todos_due ON owner_todos (job_id) WHERE recheck_due = 1;

-- Jobs done before this moment are the one-time backlog (src/loops/checks.ts).
INSERT INTO kv (key, value) VALUES ('checks_from', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
