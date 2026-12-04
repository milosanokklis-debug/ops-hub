-- v3.42: auditors. The registry, findings with their notes, target notes (the auditors' memory), sweep reports and
-- jobs.auditor are new. commands gains the kind 'sweep'; SQLite cannot change a CHECK, so commands is rebuilt (no
-- table has an FK to it): copied aside with its rowids, dropped, created again with every column and index, and
-- filled back with the same rowids (POST /commands orders by rowid).
PRAGMA defer_foreign_keys = true;

CREATE TABLE commands_old AS SELECT rowid AS rid, * FROM commands;
DROP TABLE commands;
CREATE TABLE commands (
  id          TEXT PRIMARY KEY,
  kind        TEXT NOT NULL CHECK (kind IN ('update', 'sweep')),
  device_id   TEXT NOT NULL REFERENCES devices (id),
  state       TEXT NOT NULL CHECK (state IN ('pending', 'running', 'done')),
  created_at  TEXT NOT NULL,
  created_by  TEXT NOT NULL,
  started_at  TEXT,
  finished_at TEXT,
  result      TEXT
);
INSERT INTO commands (rowid, id, kind, device_id, state, created_at, created_by, started_at, finished_at, result)
  SELECT rid, id, kind, device_id, state, created_at, created_by, started_at, finished_at, result FROM commands_old ORDER BY rid;
DROP TABLE commands_old;
CREATE INDEX commands_created ON commands (created_at);
CREATE INDEX commands_device_state ON commands (device_id, state, created_at);
CREATE UNIQUE INDEX commands_one_active ON commands (device_id) WHERE state IN ('pending', 'running');

ALTER TABLE jobs ADD COLUMN auditor TEXT;
CREATE INDEX jobs_auditor ON jobs (auditor) WHERE auditor IS NOT NULL;

CREATE TABLE improvement_agents (
  key               TEXT PRIMARY KEY,
  enabled           INTEGER NOT NULL DEFAULT 0,
  cadence           TEXT NOT NULL CHECK (cadence IN ('hourly', 'daily', 'weekly', 'monthly')),
  targets           TEXT,
  last_run_at       TEXT,
  next_run_at       TEXT,
  current_target    TEXT,
  selftest_state    TEXT CHECK (selftest_state IS NULL OR selftest_state IN ('passed', 'failed')),
  selftest_at       TEXT,
  selftest_details  TEXT,
  updated_at        TEXT NOT NULL
);
INSERT INTO improvement_agents (key, enabled, cadence, updated_at) VALUES
  ('agent-audit', 0, 'weekly', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  ('hub-audit', 0, 'weekly', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  ('lane-sweep', 0, 'daily', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));

CREATE TABLE findings (
  id               TEXT PRIMARY KEY,
  auditor          TEXT NOT NULL,
  target           TEXT NOT NULL,
  kind             TEXT NOT NULL,
  fingerprint      TEXT NOT NULL,
  summary          TEXT NOT NULL,
  metric           TEXT,
  baseline         REAL,
  state            TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'fixing', 'fixed', 'closed')),
  fix_job_id       TEXT,
  revert_of        TEXT,
  after_fix        TEXT CHECK (after_fix IS NULL OR after_fix IN ('improved', 'no_change', 'worse')),
  after_fix_value  REAL,
  after_fix_note   TEXT,
  after_fix_at     TEXT,
  created_by       TEXT NOT NULL,
  created_at       TEXT NOT NULL,
  updated_at       TEXT NOT NULL
);
CREATE INDEX findings_fingerprint ON findings (fingerprint);
CREATE INDEX findings_target ON findings (target);
CREATE INDEX findings_fix_job ON findings (fix_job_id);

CREATE TABLE finding_notes (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  finding_id  TEXT NOT NULL REFERENCES findings (id),
  text        TEXT NOT NULL,
  actor       TEXT NOT NULL,
  created_at  TEXT NOT NULL
);
CREATE INDEX finding_notes_finding ON finding_notes (finding_id);

CREATE TABLE target_notes (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  auditor     TEXT NOT NULL,
  target      TEXT NOT NULL,
  text        TEXT NOT NULL,
  actor       TEXT NOT NULL,
  created_at  TEXT NOT NULL
);
CREATE INDEX target_notes_target ON target_notes (target, created_at);

CREATE TABLE sweeps (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  device_id    TEXT NOT NULL REFERENCES devices (id),
  command_id   TEXT,
  dry_run      INTEGER NOT NULL DEFAULT 0,
  freed_count  INTEGER,
  freed_mb     REAL,
  mem_before   REAL,
  mem_after    REAL,
  swap_before  REAL,
  swap_after   REAL,
  details      TEXT,
  created_at   TEXT NOT NULL
);
CREATE INDEX sweeps_device_created ON sweeps (device_id, created_at);
