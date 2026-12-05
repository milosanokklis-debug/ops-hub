-- Job 839dfb2e: every run carries an agent. Runs from before controllers sent one, and runs whose end row never
-- arrived, have agent NULL; the usage page showed them as '(none)'. This one-off backfill names the role's default
-- agent (the same table as DEFAULT_AGENT in src/routes/runs.ts; a test checks every role), as POST /runs now does.
-- It runs once, not on a schedule. Reads are bounded: agent_runs holds 30 days (pruned) and the UPDATE finds its
-- rows through agent_runs_agent; usage_daily is read once (365 days at most, a few thousand rows).
CREATE TABLE _run_default_agent (role TEXT PRIMARY KEY, agent TEXT NOT NULL);
INSERT INTO _run_default_agent (role, agent) VALUES
  ('qualifier', 'qualifier'), ('builder', 'ops-builder'), ('steven', 'bigbosssteven'), ('devops', 'devops'),
  ('console', 'lane-console'), ('qa', 'qa-kevin'), ('planner', 'project-planner'), ('scribe', 'project-scribe'),
  ('auditor', 'agent-audit'), ('qol', 'qol');

UPDATE agent_runs SET agent = (SELECT d.agent FROM _run_default_agent d WHERE d.role = agent_runs.role)
WHERE agent IS NULL OR agent = '';

-- Frozen days cannot be rebuilt from pruned runs: each agent '' row is merged into its role's default agent row
-- (a plain UPDATE would collide with an existing row of that key), then removed.
INSERT INTO usage_daily (day, agent, role, lane, repo, model, project, runs, failures, input_tokens, output_tokens,
  cache_read_tokens, cache_write_tokens, tokens, cost_usd, num_turns, duration_ms)
SELECT u.day, d.agent, u.role, u.lane, u.repo, u.model, u.project, u.runs, u.failures, u.input_tokens, u.output_tokens,
  u.cache_read_tokens, u.cache_write_tokens, u.tokens, u.cost_usd, u.num_turns, u.duration_ms
FROM usage_daily u JOIN _run_default_agent d ON d.role = u.role
WHERE u.agent = ''
ON CONFLICT (day, agent, role, lane, repo, model, project) DO UPDATE SET
  runs = runs + excluded.runs, failures = failures + excluded.failures,
  input_tokens = input_tokens + excluded.input_tokens, output_tokens = output_tokens + excluded.output_tokens,
  cache_read_tokens = cache_read_tokens + excluded.cache_read_tokens,
  cache_write_tokens = cache_write_tokens + excluded.cache_write_tokens, tokens = tokens + excluded.tokens,
  cost_usd = cost_usd + excluded.cost_usd, num_turns = num_turns + excluded.num_turns,
  duration_ms = duration_ms + excluded.duration_ms;

DELETE FROM usage_daily WHERE agent = '' AND role IN (SELECT role FROM _run_default_agent);
DROP TABLE _run_default_agent;
