-- Device commands and update results (contract v3.12). Additive only: the deployed Worker keeps working.
CREATE TABLE commands (
  id          TEXT PRIMARY KEY,
  kind        TEXT NOT NULL CHECK (kind IN ('update')),
  device_id   TEXT NOT NULL REFERENCES devices (id),
  state       TEXT NOT NULL CHECK (state IN ('pending', 'running', 'done')),
  created_at  TEXT NOT NULL,
  created_by  TEXT NOT NULL,
  started_at  TEXT,
  finished_at TEXT,
  result      TEXT
);
CREATE INDEX commands_device_state ON commands (device_id, state, created_at);
CREATE INDEX commands_created ON commands (created_at);
-- At most one pending or running command per device, so concurrent POST /v1/commands cannot create duplicates.
CREATE UNIQUE INDEX commands_one_active ON commands (device_id) WHERE state IN ('pending', 'running');

-- UpdateResults of timer and manual runs (POST /d/v1/updates); the latest 10 per device are kept.
CREATE TABLE device_updates (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  device_id   TEXT NOT NULL REFERENCES devices (id),
  received_at TEXT NOT NULL,
  result      TEXT NOT NULL
);
CREATE INDEX device_updates_device ON device_updates (device_id, id);
