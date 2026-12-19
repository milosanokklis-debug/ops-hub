-- Contract v3.70: a connection names the account it is signed in as and the reporter that owns it (opsctl or the
-- ops-pc personal agents); kind gains 'personal_agent'. SQLite cannot change a CHECK, so connections is rebuilt
-- (no table has an FK to it), keeping every row as source 'opsctl' with no account.
CREATE TABLE connections_new (
  device_id   TEXT NOT NULL REFERENCES devices (id),
  name        TEXT NOT NULL,
  kind        TEXT NOT NULL CHECK (kind IN ('claude_login', 'claude_ai_connector', 'mcp_server', 'github', 'personal_agent')),
  state       TEXT NOT NULL CHECK (state IN ('connected', 'expiring', 'expired', 'failing', 'unknown')),
  detail      TEXT,
  last_error  TEXT,
  checked_at  TEXT NOT NULL,
  changed_at  TEXT NOT NULL,
  account     TEXT,
  source      TEXT NOT NULL DEFAULT 'opsctl' CHECK (source IN ('opsctl', 'ops-pc')),
  PRIMARY KEY (device_id, name)
);
INSERT INTO connections_new (device_id, name, kind, state, detail, last_error, checked_at, changed_at)
  SELECT device_id, name, kind, state, detail, last_error, checked_at, changed_at FROM connections;
DROP TABLE connections;
ALTER TABLE connections_new RENAME TO connections;
