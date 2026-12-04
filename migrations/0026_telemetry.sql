-- v3.41: telemetry. agent_runs gains `agent` and the roles qa, planner, scribe, auditor and qol. SQLite cannot change a
-- CHECK, so agent_runs is rebuilt like in 0024 (no table has an FK to it): copied aside, dropped, created again with
-- every column and index, filled back in rowid order, and its AUTOINCREMENT counter restored so an id is never reused.
PRAGMA defer_foreign_keys = true;

CREATE TABLE agent_runs_seq_old AS SELECT seq FROM sqlite_sequence WHERE name = 'agent_runs';
CREATE TABLE agent_runs_old AS SELECT * FROM agent_runs ORDER BY rowid;
DROP TABLE agent_runs;
CREATE TABLE agent_runs (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  device_id           TEXT NOT NULL REFERENCES devices(id),
  lane                TEXT NOT NULL CHECK (lane IN ('personal', 'work', 'hub')),
  run_key             TEXT NOT NULL,
  role                TEXT NOT NULL CHECK (role IN ('qualifier', 'builder', 'steven', 'devops', 'console', 'qa', 'planner', 'scribe', 'auditor', 'qol')),
  agent               TEXT,
  job_id              TEXT,
  repo                TEXT,
  started_at          TEXT NOT NULL,
  ended_at            TEXT,
  outcome             TEXT CHECK (outcome IN ('done', 'error', 'killed', 'unknown')),
  model               TEXT,
  input_tokens        INTEGER,
  output_tokens       INTEGER,
  cache_read_tokens   INTEGER,
  cache_write_tokens  INTEGER,
  cost_usd            REAL,
  num_turns           INTEGER,
  duration_ms         INTEGER,
  updated_at          TEXT NOT NULL,
  UNIQUE (device_id, run_key)
);
INSERT INTO agent_runs (id, device_id, lane, run_key, role, job_id, repo, started_at, ended_at, outcome, model, input_tokens,
    output_tokens, cache_read_tokens, cache_write_tokens, cost_usd, num_turns, duration_ms, updated_at)
  SELECT id, device_id, lane, run_key, role, job_id, repo, started_at, ended_at, outcome, model, input_tokens,
    output_tokens, cache_read_tokens, cache_write_tokens, cost_usd, num_turns, duration_ms, updated_at
  FROM agent_runs_old ORDER BY rowid;
DROP TABLE agent_runs_old;
CREATE INDEX agent_runs_job ON agent_runs (job_id);
CREATE INDEX agent_runs_lane_ended ON agent_runs (lane, ended_at);
CREATE INDEX agent_runs_lane_started ON agent_runs (lane, started_at);
CREATE INDEX agent_runs_started ON agent_runs (started_at);
CREATE INDEX agent_runs_agent ON agent_runs (agent, started_at);
UPDATE sqlite_sequence SET seq = max(seq, COALESCE((SELECT seq FROM agent_runs_seq_old), 0)) WHERE name = 'agent_runs';
INSERT INTO sqlite_sequence (name, seq) SELECT 'agent_runs', seq FROM agent_runs_seq_old
  WHERE NOT EXISTS (SELECT 1 FROM sqlite_sequence WHERE name = 'agent_runs');
DROP TABLE agent_runs_seq_old;

-- Daily run totals, kept 365 days (raw runs go after 30). '' stands for none, because NULL breaks the primary key.
CREATE TABLE usage_daily (
  day                 TEXT NOT NULL,
  agent               TEXT NOT NULL DEFAULT '',
  role                TEXT NOT NULL,
  lane                TEXT NOT NULL,
  repo                TEXT NOT NULL DEFAULT '',
  model               TEXT NOT NULL DEFAULT '',
  project             TEXT NOT NULL DEFAULT '',
  runs                INTEGER NOT NULL DEFAULT 0,
  failures            INTEGER NOT NULL DEFAULT 0,
  input_tokens        INTEGER NOT NULL DEFAULT 0,
  output_tokens       INTEGER NOT NULL DEFAULT 0,
  cache_read_tokens   INTEGER NOT NULL DEFAULT 0,
  cache_write_tokens  INTEGER NOT NULL DEFAULT 0,
  tokens              INTEGER NOT NULL DEFAULT 0,
  cost_usd            REAL NOT NULL DEFAULT 0,
  num_turns           INTEGER NOT NULL DEFAULT 0,
  duration_ms         INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, agent, role, lane, repo, model, project)
);
CREATE INDEX usage_daily_day ON usage_daily (day);

-- PC metrics, systemd unit states and timer last runs on a heartbeat (units and timers are JSON objects).
ALTER TABLE heartbeats ADD COLUMN cpu_pct REAL;
ALTER TABLE heartbeats ADD COLUMN mem_pct REAL;
ALTER TABLE heartbeats ADD COLUMN swap_pct REAL;
ALTER TABLE heartbeats ADD COLUMN load1 REAL;
ALTER TABLE heartbeats ADD COLUMN units TEXT;
ALTER TABLE heartbeats ADD COLUMN timers TEXT;
CREATE INDEX IF NOT EXISTS heartbeats_device_at ON heartbeats (device_id, at);

CREATE TABLE feed_health (
  device_id        TEXT NOT NULL REFERENCES devices(id),
  feed             TEXT NOT NULL,
  last_success_at  TEXT,
  last_error_at    TEXT,
  last_error       TEXT,
  items            INTEGER,
  updated_at       TEXT NOT NULL,
  PRIMARY KEY (device_id, feed)
);

-- The last completed GitHub workflow run on each repo's default branch (webhook workflow_run).
CREATE TABLE ci_status (
  repo        TEXT NOT NULL,
  workflow    TEXT NOT NULL,
  branch      TEXT NOT NULL,
  conclusion  TEXT,
  run_url     TEXT,
  updated_at  TEXT NOT NULL,
  PRIMARY KEY (repo, workflow)
);
