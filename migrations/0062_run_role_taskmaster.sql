-- cf35d363: agent_runs takes the role `taskmaster`. SQLite cannot change a CHECK, so the table is rebuilt like in 0026 (no
-- table has an FK to it), with every column, row, id and index kept and its AUTOINCREMENT counter restored.
PRAGMA defer_foreign_keys = true;

CREATE TABLE agent_runs_seq_old AS SELECT seq FROM sqlite_sequence WHERE name = 'agent_runs';
CREATE TABLE agent_runs_old AS SELECT * FROM agent_runs ORDER BY rowid;
DROP TABLE agent_runs;
CREATE TABLE agent_runs (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  device_id           TEXT NOT NULL REFERENCES devices(id),
  lane                TEXT NOT NULL CHECK (lane IN ('personal', 'work', 'hub')),
  run_key             TEXT NOT NULL,
  role                TEXT NOT NULL CHECK (role IN ('qualifier', 'builder', 'steven', 'devops', 'console', 'qa', 'planner', 'scribe', 'auditor', 'qol', 'taskmaster')),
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
INSERT INTO agent_runs (id, device_id, lane, run_key, role, agent, job_id, repo, started_at, ended_at, outcome, model, input_tokens,
    output_tokens, cache_read_tokens, cache_write_tokens, cost_usd, num_turns, duration_ms, updated_at)
  SELECT id, device_id, lane, run_key, role, agent, job_id, repo, started_at, ended_at, outcome, model, input_tokens,
    output_tokens, cache_read_tokens, cache_write_tokens, cost_usd, num_turns, duration_ms, updated_at
  FROM agent_runs_old ORDER BY rowid;
DROP TABLE agent_runs_old;
CREATE INDEX agent_runs_job ON agent_runs (job_id);
CREATE INDEX agent_runs_lane_ended ON agent_runs (lane, ended_at);
CREATE INDEX agent_runs_lane_started ON agent_runs (lane, started_at);
CREATE INDEX agent_runs_started ON agent_runs (started_at);
CREATE INDEX agent_runs_agent ON agent_runs (agent, started_at);
CREATE INDEX agent_runs_role_agent ON agent_runs (role, agent, started_at);
UPDATE sqlite_sequence SET seq = max(seq, COALESCE((SELECT seq FROM agent_runs_seq_old), 0)) WHERE name = 'agent_runs';
INSERT INTO sqlite_sequence (name, seq) SELECT 'agent_runs', seq FROM agent_runs_seq_old
  WHERE NOT EXISTS (SELECT 1 FROM sqlite_sequence WHERE name = 'agent_runs');
DROP TABLE agent_runs_seq_old;
