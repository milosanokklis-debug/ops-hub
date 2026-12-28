-- Contract v3.110: two owner steps finished on the site. commands gains the kinds 'credential' and 'branch_repair',
-- connections the kind 'device_credential' (SQLite cannot change a CHECK, so both are rebuilt as in 0073 and 0047: no
-- table has an FK to them), keeping every row, rowid and index.
PRAGMA defer_foreign_keys = true;

CREATE TABLE commands_old AS SELECT rowid AS rid, * FROM commands;
DROP TABLE commands;
CREATE TABLE commands (
  id          TEXT PRIMARY KEY,
  kind        TEXT NOT NULL CHECK (kind IN ('update', 'sweep', 'connections', 'claude_login', 'mcp_login', 'credential', 'branch_repair')),
  device_id   TEXT NOT NULL REFERENCES devices (id),
  state       TEXT NOT NULL CHECK (state IN ('pending', 'running', 'done')),
  created_at  TEXT NOT NULL,
  created_by  TEXT NOT NULL,
  started_at  TEXT,
  finished_at TEXT,
  result      TEXT,
  reason      TEXT
);
INSERT INTO commands (rowid, id, kind, device_id, state, created_at, created_by, started_at, finished_at, result, reason)
  SELECT rid, id, kind, device_id, state, created_at, created_by, started_at, finished_at, result, reason FROM commands_old ORDER BY rid;
DROP TABLE commands_old;
CREATE INDEX commands_created ON commands (created_at);
CREATE INDEX commands_device_state ON commands (device_id, state, created_at);
CREATE UNIQUE INDEX commands_one_active ON commands (device_id) WHERE state IN ('pending', 'running');

CREATE TABLE connections_old AS SELECT rowid AS rid, * FROM connections;
DROP TABLE connections;
CREATE TABLE connections (
  device_id   TEXT NOT NULL REFERENCES devices (id),
  name        TEXT NOT NULL,
  kind        TEXT NOT NULL CHECK (kind IN ('claude_login', 'claude_ai_connector', 'mcp_server', 'github', 'personal_agent', 'device_credential')),
  state       TEXT NOT NULL CHECK (state IN ('connected', 'expiring', 'expired', 'failing', 'unknown')),
  detail      TEXT,
  last_error  TEXT,
  checked_at  TEXT NOT NULL,
  changed_at  TEXT NOT NULL,
  account     TEXT,
  source      TEXT NOT NULL DEFAULT 'opsctl' CHECK (source IN ('opsctl', 'ops-pc')),
  PRIMARY KEY (device_id, name)
);
INSERT INTO connections (rowid, device_id, name, kind, state, detail, last_error, checked_at, changed_at, account, source)
  SELECT rid, device_id, name, kind, state, detail, last_error, checked_at, changed_at, account, source FROM connections_old ORDER BY rid;
DROP TABLE connections_old;

-- The latest credential command of each device: its one-time public key, and the sealed text until the device takes it.
CREATE TABLE sealed_credentials (
  device_id  TEXT PRIMARY KEY REFERENCES devices (id),
  command_id TEXT NOT NULL UNIQUE,
  name       TEXT NOT NULL,
  public_key TEXT,
  sealed     TEXT,
  sealed_at  TEXT
);
-- However the command ends (result, cancel or time limit), nothing of the value stays.
CREATE TRIGGER sealed_credentials_end AFTER UPDATE OF state ON commands WHEN NEW.state = 'done' AND NEW.kind = 'credential'
BEGIN
  UPDATE sealed_credentials SET public_key = NULL, sealed = NULL WHERE command_id = NEW.id;
END;

-- A job's request to move its own branch ops/<job id> of one repo back to a commit; commits is JSON [{sha, subject}].
CREATE TABLE branch_repairs (
  id         TEXT PRIMARY KEY,
  job_id     TEXT NOT NULL REFERENCES jobs (id),
  repo       TEXT NOT NULL,
  tip        TEXT NOT NULL,
  target     TEXT NOT NULL,
  commits    TEXT NOT NULL,
  why        TEXT NOT NULL,
  device_id  TEXT NOT NULL REFERENCES devices (id),
  state      TEXT NOT NULL CHECK (state IN ('open', 'running', 'done', 'failed', 'outdated', 'declined')),
  note       TEXT,
  command_id TEXT UNIQUE,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  decided_by TEXT
);
CREATE INDEX branch_repairs_job ON branch_repairs (job_id, created_at);
CREATE UNIQUE INDEX branch_repairs_one_open ON branch_repairs (job_id, repo COLLATE NOCASE) WHERE state IN ('open', 'running', 'failed');
