-- Contract v3.120: the usage of a job's runs that the 30-day cleanup deleted, so its cost stays known. A sum is NULL when
-- no run reported that number. incomplete: runs of this job were deleted before this table existed.
CREATE TABLE job_usage (
  job_id              TEXT PRIMARY KEY,
  runs                INTEGER NOT NULL DEFAULT 0,
  runs_without_cost   INTEGER NOT NULL DEFAULT 0,
  cost_usd            REAL,
  input_tokens        INTEGER,
  output_tokens       INTEGER,
  cache_read_tokens   INTEGER,
  cache_write_tokens  INTEGER,
  builder_ms          INTEGER,
  incomplete          INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID;

-- One clock for the whole file. The Worker before this one still deletes runs until the deploy, so the runs that reach the
-- 30 days within the next 2 hours are kept now (RUN_POST_MS in src/usage.ts refuses to add them again).
CREATE TABLE _cutoff AS SELECT strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-30 days') AS deleted, strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-30 days', '+2 hours') AS kept;
INSERT INTO job_usage (job_id, runs, runs_without_cost, cost_usd, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, builder_ms)
  SELECT job_id, COUNT(*), SUM(cost_usd IS NULL), SUM(cost_usd), SUM(input_tokens), SUM(output_tokens), SUM(cache_read_tokens), SUM(cache_write_tokens),
    SUM(CASE role WHEN 'builder' THEN duration_ms END)
  FROM agent_runs WHERE started_at < (SELECT kept FROM _cutoff) AND job_id IS NOT NULL GROUP BY job_id;
DELETE FROM agent_runs WHERE started_at < (SELECT kept FROM _cutoff);

-- Evidence of runs that are already deleted: a claim of the job, or a daily total of the project, from before the 30 days.
INSERT INTO job_usage (job_id, incomplete)
  SELECT DISTINCT e.subject_id, 1 FROM events e JOIN jobs j ON j.id = e.subject_id
  WHERE e.type = 'job.claimed' AND e.at < (SELECT deleted FROM _cutoff)
  ON CONFLICT (job_id) DO UPDATE SET incomplete = 1;
ALTER TABLE projects ADD COLUMN usage_incomplete INTEGER NOT NULL DEFAULT 0;
UPDATE projects SET usage_incomplete = 1
  WHERE id IN (SELECT project FROM usage_daily WHERE day <= substr((SELECT deleted FROM _cutoff), 1, 10))
    OR id IN (SELECT j.project_id FROM job_usage u JOIN jobs j ON j.id = u.job_id WHERE u.incomplete = 1);
DROP TABLE _cutoff;
