-- Contract v3.72: PC timer agents (ops-pc-agents canvas, email, scholarships).
-- Settings are immutable versions per (device, agent): an edit or a revert writes version n+1, never an UPDATE.
CREATE TABLE pc_agent_settings (
  device_id   TEXT NOT NULL REFERENCES devices (id),
  agent       TEXT NOT NULL CHECK (agent IN ('canvas', 'email', 'scholarships')),
  version     INTEGER NOT NULL CHECK (version >= 1),
  settings    TEXT NOT NULL,
  schedule    TEXT NOT NULL,
  paused      INTEGER NOT NULL CHECK (paused IN (0, 1)),
  changed_by  TEXT NOT NULL,
  changed_at  TEXT NOT NULL,
  note        TEXT,
  PRIMARY KEY (device_id, agent, version)
);

-- One row per (device, agent), made by the seed: what the PC last applied and reported (NULL until its first report).
-- Reads start here, so they never scan the version history.
CREATE TABLE pc_agent_status (
  device_id        TEXT NOT NULL REFERENCES devices (id),
  agent            TEXT NOT NULL,
  applied_version  INTEGER,
  next_run_at      TEXT,
  timer_state      TEXT,
  reported_at      TEXT,
  PRIMARY KEY (device_id, agent)
);

CREATE TABLE pc_agent_run_requests (
  id           TEXT PRIMARY KEY,
  device_id    TEXT NOT NULL REFERENCES devices (id),
  agent        TEXT NOT NULL,
  state        TEXT NOT NULL CHECK (state IN ('pending', 'claimed', 'done')),
  created_by   TEXT NOT NULL,
  created_at   TEXT NOT NULL,
  claimed_at   TEXT,
  finished_at  TEXT,
  result       TEXT
);
CREATE UNIQUE INDEX pc_agent_run_requests_one_active ON pc_agent_run_requests (device_id, agent) WHERE state IN ('pending', 'claimed');
CREATE INDEX pc_agent_run_requests_state ON pc_agent_run_requests (state, created_at);
