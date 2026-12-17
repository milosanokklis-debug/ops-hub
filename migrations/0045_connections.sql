-- Contract v3.66: per-device connection status (Claude login, claude.ai connectors, OAuth MCP servers, GitHub
-- logins); never a token. commands gains the kind 'connections' (a re-test); SQLite cannot change a CHECK, so
-- commands is rebuilt as in 0027 (no table has an FK to it), keeping every row, rowid, column and index.
PRAGMA defer_foreign_keys = true;

CREATE TABLE commands_old AS SELECT rowid AS rid, * FROM commands;
DROP TABLE commands;
CREATE TABLE commands (
  id          TEXT PRIMARY KEY,
  kind        TEXT NOT NULL CHECK (kind IN ('update', 'sweep', 'connections')),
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

CREATE TABLE connections (
  device_id   TEXT NOT NULL REFERENCES devices (id),
  name        TEXT NOT NULL,
  kind        TEXT NOT NULL CHECK (kind IN ('claude_login', 'claude_ai_connector', 'mcp_server', 'github')),
  state       TEXT NOT NULL CHECK (state IN ('connected', 'expiring', 'expired', 'failing', 'unknown')),
  detail      TEXT,
  last_error  TEXT,
  checked_at  TEXT NOT NULL,
  changed_at  TEXT NOT NULL,
  PRIMARY KEY (device_id, name)
);
