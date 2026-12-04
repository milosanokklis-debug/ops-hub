-- More indexes that stop the write path and the timers from scanning whole tables (D1 Free counts every row read).
-- eventFor() and logChange() find the rows a write touched by wtoken.
CREATE INDEX IF NOT EXISTS questions_wtoken ON questions (wtoken);
CREATE INDEX IF NOT EXISTS job_flags_wtoken ON job_flags (wtoken);
CREATE INDEX IF NOT EXISTS tasks_wtoken ON tasks (wtoken);
CREATE INDEX IF NOT EXISTS projects_wtoken ON projects (wtoken);
-- GET /projects/:id usage (agent_runs joined to the project's jobs).
CREATE INDEX IF NOT EXISTS agent_runs_job ON agent_runs (job_id);
-- The deadline warning loop.
CREATE INDEX IF NOT EXISTS tasks_status_due ON tasks (status, due_at);
-- The projects loop and GET /projects?state=.
CREATE INDEX IF NOT EXISTS projects_state ON projects (state);
-- The hourly prune of old job.renewed events.
CREATE INDEX IF NOT EXISTS events_type_at ON events (type, at);
