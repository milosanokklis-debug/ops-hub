-- Contract v3.105: a Claude Code sign-in started on the site. commands gains the kind 'claude_login' (SQLite cannot
-- change a CHECK, so commands is rebuilt as in 0045: no table has an FK to it), keeping every row, rowid and index.
-- claude_logins holds the sign-in link and, until the device takes it, the one-time code; never a token.
PRAGMA defer_foreign_keys = true;

CREATE TABLE commands_old AS SELECT rowid AS rid, * FROM commands;
DROP TABLE commands;
CREATE TABLE commands (
  id          TEXT PRIMARY KEY,
  kind        TEXT NOT NULL CHECK (kind IN ('update', 'sweep', 'connections', 'claude_login')),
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

-- One row per device: a new sign-in replaces the last one, with any code nobody took.
CREATE TABLE claude_logins (
  device_id  TEXT PRIMARY KEY REFERENCES devices (id),
  command_id TEXT NOT NULL UNIQUE,
  url        TEXT,
  code       TEXT,
  code_at    TEXT
);
