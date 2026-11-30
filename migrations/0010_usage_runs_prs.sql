-- Contract v3.18: per-PC Claude usage windows, agent runs (counts only) and a PR record per lane.
-- Additive only: no old table or column changes, so the deployed Worker keeps working.

-- What each PC's Claude account reported last (5-hour and 7-day windows). Latest observed_at wins.
CREATE TABLE device_usage (
  device_id    TEXT PRIMARY KEY REFERENCES devices(id),
  lane         TEXT NOT NULL CHECK (lane IN ('personal', 'work')),
  windows      TEXT NOT NULL CHECK (json_valid(windows) AND json_type(windows) = 'object'),
  source       TEXT NOT NULL CHECK (source IN ('stream', 'statusline')),
  observed_at  TEXT NOT NULL,
  updated_at   TEXT NOT NULL
);

-- One agent run (one Claude process or console turn) of a device: counts, roles, ids and times only.
-- The start post and the end post share run_key, so they are one row. Kept 30 days (the timer prunes).
CREATE TABLE agent_runs (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  device_id           TEXT NOT NULL REFERENCES devices(id),
  lane                TEXT NOT NULL CHECK (lane IN ('personal', 'work')),
  run_key             TEXT NOT NULL,
  role                TEXT NOT NULL CHECK (role IN ('qualifier', 'builder', 'steven', 'devops', 'console')),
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
CREATE INDEX agent_runs_lane_started ON agent_runs (lane, started_at);
CREATE INDEX agent_runs_lane_ended ON agent_runs (lane, ended_at);

-- Pull requests of jobs. opened_at is when the hub first saw the url on a job; the GitHub webhook moves state.
CREATE TABLE job_prs (
  url        TEXT PRIMARY KEY,
  job_id     TEXT NOT NULL,
  repo       TEXT NOT NULL,
  lane       TEXT NOT NULL CHECK (lane IN ('personal', 'work')),
  opened_at  TEXT NOT NULL,
  merged_at  TEXT,
  closed_at  TEXT,
  state      TEXT NOT NULL CHECK (state IN ('open', 'merged', 'closed'))
);
CREATE INDEX job_prs_lane_opened ON job_prs (lane, opened_at);

-- Backfill from the jobs' pr_url and pr_urls. Only GitHub PR urls count (pr_url is free text). The repo comes
-- from the url, not the job, so each PR of a multi-repo job counts under its own repo. Best effort: opened_at is
-- the first progress entry naming the url, else the job's created_at; a done job's PR counts as merged at the
-- job's updated_at (the hub has no real merge time for old jobs); everything else counts as open.
INSERT OR IGNORE INTO job_prs (url, job_id, repo, lane, opened_at, merged_at, closed_at, state)
SELECT u.url, j.id, substr(u.url, 20, instr(u.url, '/pull/') - 20), j.lane,
  COALESCE((SELECT min(p.at) FROM job_progress p WHERE p.job_id = j.id AND p.pr_url = u.url), j.created_at),
  CASE WHEN j.state = 'done' THEN j.updated_at END,
  CASE WHEN j.state = 'done' THEN j.updated_at END,
  CASE WHEN j.state = 'done' THEN 'merged' ELSE 'open' END
FROM (
  SELECT id AS job_id, pr_url AS url FROM jobs WHERE pr_url IS NOT NULL
  UNION
  SELECT j2.id, e.value FROM jobs j2, json_each(j2.pr_urls) e
  WHERE j2.pr_urls IS NOT NULL AND json_valid(j2.pr_urls) AND json_type(j2.pr_urls) = 'array'
) u
JOIN jobs j ON j.id = u.job_id
WHERE u.url GLOB 'https://github.com/?*/?*/pull/?*'
  AND u.url NOT GLOB 'https://github.com/*/*/*/pull/*'
  AND substr(u.url, instr(u.url, '/pull/') + 6) NOT GLOB '*[^0-9]*'
  AND u.url NOT GLOB '*[^A-Za-z0-9./:_-]*'
ORDER BY j.created_at, j.id;
