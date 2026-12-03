-- Indexes that stop the write path and the timers from scanning whole tables (D1 Free counts every row read).
CREATE INDEX IF NOT EXISTS jobs_wtoken ON jobs (wtoken);
CREATE INDEX IF NOT EXISTS agent_runs_started ON agent_runs (started_at);
CREATE INDEX IF NOT EXISTS jobs_state_updated ON jobs (state, updated_at);
-- Only open jobs, in GET /jobs order: GET /jobs?open=1 must spell this predicate literally to use it.
CREATE INDEX IF NOT EXISTS jobs_open ON jobs (lane, created_at, id) WHERE state NOT IN ('done', 'failed', 'dead');
