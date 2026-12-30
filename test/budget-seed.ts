/** Seeds the D1 budget test with production-like table sizes (budget/d1-budget.json `seed`). */

export interface SeedSizes { heartbeats: number; jobs: number; agent_runs: number; job_usage: number; events: number; job_progress: number; progress: number; notifications: number; usage_daily: number; heartbeat_hourly: number }

export const DEVICES = ["seed-personal", "seed-work", "seed-hub"] as const;
const LANES = ["personal", "work", "hub"] as const;

/** `n` rows numbered i = 1..n, spread over `spanMs` back from nowMs (newest first). */
const series = (n: number) => `WITH RECURSIVE s(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM s WHERE i < ${n})`;
const ago = (spanMs: number, n: number) => `strftime('%Y-%m-%dT%H:%M:%fZ', (?1 - i * ${Math.floor(spanMs / n)}) / 1000.0, 'unixepoch')`;
const lane = `CASE i % 3 WHEN 0 THEN 'personal' WHEN 1 THEN 'work' ELSE 'hub' END`;
const device = `CASE i % 3 WHEN 0 THEN '${DEVICES[0]}' WHEN 1 THEN '${DEVICES[1]}' ELSE '${DEVICES[2]}' END`;
const DAY = 86_400_000;
/** v3.104: 2 projects a lane with 19 jobs each (4 open): the newest 90 jobs and the newest 12 pairs of open ones; the rest is on standing boards. */
const PROJECTS = 6;
const onProject = "(i <= 90 OR (i % 100 < 2 AND i <= 1201))";
const board = `CASE WHEN i % 3 < 2 THEN 'general-' || ${lane} ELSE CASE i / 3 % 3 WHEN 0 THEN 'hub-fixes' WHEN 1 THEN 'agent-improvement' ELSE 'general-hub' END END`;
const HOUR = 3_600_000;

/** devices.last_seen_at from the newest heartbeat, as POST /heartbeat keeps it (migration 0057's backfill). */
export const STAMP_LAST_SEEN = "UPDATE devices SET last_seen_at = m.at FROM (SELECT device_id, max(at) AS at FROM heartbeats GROUP BY device_id) m WHERE m.device_id = devices.id";

export async function seedBudgetDb(db: D1Database, nowMs: number, n: SeedSizes): Promise<void> {
  const at = new Date(nowMs).toISOString();
  const dayAgo = new Date(nowMs - DAY).toISOString();
  await db.batch([
    ...DEVICES.map((id, k) => db.prepare("INSERT INTO devices (id, name, lane, public_key, created_at) VALUES (?, ?, ?, 'x', ?)").bind(id, id, LANES[k], at)),
    // v3.75: Canvas set up on the personal PC and one finished sign-in request.
    db.prepare(`INSERT INTO pc_agent_settings (device_id, agent, version, settings, schedule, paused, changed_by, changed_at) VALUES ('${DEVICES[0]}', 'canvas', 1, '{}', '{}', 0, 'seed', ?)`).bind(at),
    db.prepare(`INSERT INTO pc_agent_run_requests (id, device_id, agent, action, label, state, created_by, created_at, result) VALUES ('seed-login', '${DEVICES[0]}', 'canvas', 'login', 'school', 'done', 'seed', ?, '{"ok":true,"note":"signed in"}')`).bind(at),
    // 15 connections per device (the report's usual size).
    db.prepare(`${series(15 * DEVICES.length)} INSERT INTO connections (device_id, name, kind, state, checked_at, changed_at)
      SELECT ${device}, 'conn-' || i, 'mcp_server', 'connected', ?2, ?2 FROM s`).bind(nowMs, at),
    db.prepare(`${series(n.heartbeats)} INSERT INTO heartbeats (device_id, at, running_jobs, disk_free_gb, cpu_pct, mem_pct, load1)
      SELECT ${device}, ${ago(7 * DAY, n.heartbeats)}, '[]', 100, 10, 50, 0.5 FROM s`).bind(nowMs),
    // v3.104: every project managed or classic, active or paused, with 3 finished sections, a running one and 50 changes, 5 by its manager.
    db.prepare(`${series(PROJECTS)} INSERT INTO projects (id, lane, title, proposal, drive, state, mode, goal, repos, idempotency_key, created_by, created_at, updated_at)
      SELECT 'seed-p' || (i % ${PROJECTS}), ${lane}, 'Project ' || i, 'p', 'auto', CASE WHEN i <= 3 THEN 'active' ELSE 'paused' END, CASE WHEN i <= 3 THEN 'managed' ELSE 'classic' END, 'g', '["o/repo1"]', 'seed-p' || i, 'seed', ?2, ?2 FROM s`).bind(nowMs, at),
    db.prepare(`${series(50 * PROJECTS)} INSERT INTO project_changes (project_id, kind, text, actor, created_at)
      SELECT 'seed-p' || (i % ${PROJECTS}), 'note', CASE WHEN i % 60 < 6 THEN 'manager: step done' ELSE 'job started' END, 'seed', ?2 FROM s`).bind(nowMs, at),
    // About 1% of jobs open, the rest done.
    db.prepare(`${series(n.jobs)} INSERT INTO jobs (id, lane, repo, path, title, prompt, idempotency_key, state, created_at, updated_at, closed_at, flow, handoff, project_id, project_role, standing_board)
      SELECT 'job-' || i, ${lane}, 'o/repo' || (i % 12), '.', 'Job ' || i, 'do the thing ' || i, 'idem-' || i,
        CASE WHEN i % 100 = 0 THEN 'building' WHEN i % 100 = 1 THEN 'awaiting_approval' ELSE 'done' END,
        ${ago(180 * DAY, n.jobs)}, ${ago(180 * DAY, n.jobs)}, CASE WHEN i % 100 > 1 THEN ${ago(180 * DAY, n.jobs)} END, 'v3', '# handoff',
        CASE WHEN ${onProject} THEN 'seed-p' || (i % ${PROJECTS}) END, CASE WHEN ${onProject} THEN CASE WHEN i <= 18 OR i BETWEEN 100 AND 301 THEN 'section' WHEN i <= 24 THEN 'plan' ELSE 'change' END END,
        CASE WHEN NOT ${onProject} THEN ${board} END FROM s`).bind(nowMs),
    db.prepare(`${series(4 * PROJECTS)} INSERT INTO project_sections (id, project_id, key, position, title, summary, repo, job_id, tries, logged_state, created_at, updated_at)
      SELECT 'seed-s' || i, j.project_id, 's' || i, i, 'S', 's', 'o/repo1', j.id, 1, 'done', ?2, ?2
      FROM s JOIN jobs j ON j.id = 'job-' || CASE WHEN i <= 18 THEN i ELSE 100 * ((i - 19) / 2 + 1) + (i - 19) % 2 END`).bind(nowMs, at),
    // v3.115: each managed project has 2 fast fixes that wait and 8 ended ones.
    db.prepare(`${series(10)} INSERT INTO fast_fixes (id, project_id, job_id, lane, repo, reason, fast_pr, fast_sha, state, starter, started_by, created_at, updated_at, ended_at)
      SELECT p.id || '-ff-' || i, p.id, (SELECT id FROM jobs WHERE project_id = p.id LIMIT 1), p.lane, 'o/repo1', 'r', p.id || '-pr-' || i, 'a', CASE WHEN i <= 2 THEN 'open' ELSE 'dropped' END,
        'devops', 'seed', ?2, ?2, CASE WHEN i > 2 THEN ?2 END FROM s JOIN projects p ON p.mode = 'managed'`).bind(nowMs, at),
    // Two owner questions, two of BigBossSteven's and two HELPMEE flags are open.
    db.prepare(`${series(4)} INSERT INTO questions (id, job_id, text, asked_at, audience) SELECT 'seed-q' || i, 'job-' || (100 * i), 'q?', ?2, CASE WHEN i <= 2 THEN 'owner' ELSE 'steven' END FROM s`).bind(nowMs, dayAgo),
    db.prepare(`${series(2)} INSERT INTO job_flags (id, job_id, kind, reason, set_by, set_at) SELECT 'seed-f' || i, 'job-' || (300 * i), 'helpmee', 'r', 'seed', ?2 FROM s`).bind(nowMs, dayAgo),
    db.prepare(`${series(n.agent_runs)} INSERT INTO agent_runs (device_id, lane, run_key, role, agent, job_id, repo, started_at, ended_at, outcome,
        model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost_usd, num_turns, duration_ms, updated_at)
      SELECT ${device}, ${lane}, 'run-' || i, 'builder', 'ops-builder', 'job-' || (1 + i % ${n.jobs}), 'o/repo' || (i % 12),
        ${ago(30 * DAY, n.agent_runs)}, ${ago(30 * DAY, n.agent_runs)}, 'done', 'opus', 100, 100, 1000, 10, 0.5, 5, 60000, ${ago(30 * DAY, n.agent_runs)} FROM s`).bind(nowMs),
    // v3.120: every job has older runs that are cleaned up already.
    db.prepare(`${series(n.job_usage)} INSERT INTO job_usage (job_id, runs, cost_usd, input_tokens, output_tokens) SELECT 'job-' || i, 4, 2, 400, 400 FROM s`),
    db.prepare(`${series(n.events)} INSERT INTO events (at, actor, type, subject_id, data)
      SELECT ${ago(14 * DAY, n.events)}, 'hub', CASE WHEN i % 2 = 0 THEN 'job.renewed' ELSE 'job.progress' END, 'job-' || (1 + i % ${n.jobs}), '{}' FROM s`).bind(nowMs),
    db.prepare(`${series(n.job_progress)} INSERT INTO job_progress (id, job_id, at, actor, text)
      SELECT 'jp-' || i, 'job-' || (1 + i % ${n.jobs}), ${ago(30 * DAY, n.job_progress)}, 'builder', 'step done' FROM s`).bind(nowMs),
    db.prepare(`${series(200)} INSERT INTO tasks (id, source, source_id, lane, kind, title, status, important, created_at, updated_at)
      SELECT 'task-' || i, 'manual', 'src-' || i, ${lane}, 'personal', 'Task ' || i, CASE WHEN i % 4 = 0 THEN 'open' ELSE 'done' END, 0, ?2, ?2 FROM s`).bind(nowMs, at),
    db.prepare(`${series(n.progress)} INSERT INTO progress (task_id, at, answer, actor)
      SELECT 'task-' || (1 + i % 200), ${ago(60 * DAY, n.progress)}, 'done', 'owner' FROM s`).bind(nowMs),
    db.prepare(`${series(n.notifications)} INSERT INTO notifications (id, kind, dedupe_key, title, body, state, created_at, sent_at)
      SELECT 'n-' || i, 'warning', 'seed:' || i, 'T', 'B', 'sent', ${ago(60 * DAY, n.notifications)}, ${ago(60 * DAY, n.notifications)} FROM s`).bind(nowMs),
    db.prepare(`${series(n.heartbeat_hourly)} INSERT OR IGNORE INTO heartbeat_hourly (device_id, hour, cpu_pct, mem_pct, disk_free_gb, load1)
      SELECT ${device}, strftime('%Y-%m-%dT%H:00:00.000Z', (?1 - ((i + 2) / 3) * ${HOUR}) / 1000, 'unixepoch'), 10, 50, 100, 0.5 FROM s`).bind(nowMs),
    db.prepare(`${series(n.usage_daily)} INSERT OR IGNORE INTO usage_daily (day, agent, role, lane, repo, model, runs, tokens, cost_usd)
      SELECT substr(${ago(365 * DAY, n.usage_daily)}, 1, 10), 'ops-builder', 'builder', ${lane}, 'o/repo' || (i % 12), 'opus', 3, 1000, 1.5 FROM s`).bind(nowMs),
    db.prepare(STAMP_LAST_SEEN),
    // The Taskmaster's queue in steady state: its one-time backlog is seeded.
    db.prepare("INSERT INTO kv (key, value) VALUES ('checks_cursor', ?)").bind(at),
  ]);
}

/** v3.120: the runs of one hour that are past the 30 days at endMs, at the seed's rate, each of another job. */
export async function seedOldRuns(db: D1Database, endMs: number, n: SeedSizes): Promise<void> {
  const runs = Math.ceil(n.agent_runs / (30 * 24));
  await db.prepare(`${series(runs)} INSERT INTO agent_runs (device_id, lane, run_key, role, job_id, started_at, ended_at, outcome, cost_usd, updated_at)
    SELECT ${device}, ${lane}, 'old-' || i, 'builder', 'job-' || i, ${ago(HOUR, runs)}, ?2, 'done', 0.5, ?2 FROM s`).bind(endMs - 30 * DAY, new Date(endMs).toISOString()).run();
}

/** One hour of heartbeats, hourly rows and events (half job.renewed) ending at endMs, at the seed's rates (heartbeats over 7 days, events over 14). */
export async function seedHourIntake(db: D1Database, endMs: number, n: SeedSizes): Promise<void> {
  const hb = Math.ceil(n.heartbeats / (7 * 24));
  const ev = Math.ceil(n.events / (14 * 24));
  await db.batch([
    db.prepare(`${series(hb)} INSERT INTO heartbeats (device_id, at, running_jobs, disk_free_gb, cpu_pct, mem_pct, load1)
      SELECT ${device}, ${ago(HOUR, hb)}, '[]', 100, 10, 50, 0.5 FROM s`).bind(endMs),
    db.prepare(`${series(ev)} INSERT INTO events (at, actor, type, subject_id, data)
      SELECT ${ago(HOUR, ev)}, 'hub', CASE WHEN i % 2 = 0 THEN 'job.renewed' ELSE 'job.progress' END, 'job-' || (1 + i % ${n.jobs}), '{}' FROM s`).bind(endMs),
    db.prepare(`${series(DEVICES.length)} INSERT OR IGNORE INTO heartbeat_hourly (device_id, hour, cpu_pct)
      SELECT ${device}, strftime('%Y-%m-%dT%H:00:00.000Z', (?1 - ${HOUR}) / 1000, 'unixepoch'), 10 FROM s`).bind(endMs),
    db.prepare(STAMP_LAST_SEEN),
  ]);
}

/**
 * v3.118: over 100 closed jobs a side for GET and PUT /managed-mode, each with 4 runs as in seedBudgetDb. Each managed job has one
 * ended case (a question, a flag or a failure with its retry) and an entry of the PM. All of it is over a day old: the one-day usage summary counts its own runs.
 * The events' actor is a console: any other leaves an unread console message, which the routes measured after this one would read.
 */
export async function seedManagedMode(db: D1Database, nowMs: number): Promise<void> {
  const jobs = 40 * PROJECTS;
  const end = nowMs - DAY;
  const at = ago(20 * DAY, jobs);
  const runAt = ago(20 * DAY, 4 * jobs);
  const managed = "FROM jobs j JOIN projects p ON p.id = j.project_id AND p.mode = 'managed' WHERE j.id LIKE 'mm-%'";
  const third = (n: number) => `${managed} AND substr(j.id, 4) / ${PROJECTS} % 3 = ${n}`;
  await db.batch([
    db.prepare(`${series(jobs)} INSERT INTO jobs (id, lane, repo, path, title, prompt, idempotency_key, state, created_at, updated_at, closed_at, flow, project_id, project_role)
      SELECT 'mm-' || i, ${lane}, 'o/repo1', '.', 'Job', 'p', 'mm-' || i, CASE WHEN i % 10 = 0 THEN 'failed' ELSE 'done' END, ${at}, ${at}, ${at}, 'v3', 'seed-p' || (i % ${PROJECTS}), 'section' FROM s`).bind(end),
    db.prepare(`${series(4 * jobs)} INSERT INTO agent_runs (device_id, lane, run_key, role, job_id, started_at, ended_at, cost_usd, updated_at)
      SELECT ${device}, ${lane}, 'mm-' || i, 'builder', 'mm-' || (1 + i % ${jobs}), ${runAt}, ${runAt}, 0.5, ${runAt} FROM s`).bind(end),
    db.prepare(`INSERT INTO questions (id, job_id, text, answer, asked_at, answered_at) SELECT 'q-' || j.id, j.id, 'q?', 'a', j.created_at, j.closed_at ${third(0)}`),
    db.prepare(`INSERT INTO job_flags (id, job_id, kind, reason, set_by, set_at, cleared_at) SELECT 'f-' || j.id, j.id, 'devops', 'r', 'seed', j.created_at, j.closed_at ${third(1)}`),
    ...["job.failed", "job.claimed"].map((type) => db.prepare(`INSERT INTO events (at, actor, type, subject_id, data) SELECT j.closed_at, 'console:seed', '${type}', j.id, '{}' ${third(2)}`)),
    db.prepare(`INSERT INTO events (at, actor, type, subject_id, data) SELECT j.closed_at, 'console:seed', 'job.done', j.id, '{}' ${managed}`),
    db.prepare(`INSERT INTO project_changes (project_id, kind, job_id, text, actor, created_at) SELECT j.project_id, 'note', j.id, 'manager: retry: r (job x)', 'device:seed', j.closed_at ${managed}`),
  ]);
}
