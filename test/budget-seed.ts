/** Seeds the D1 budget test with production-like table sizes (budget/d1-budget.json `seed`). */

export interface SeedSizes { heartbeats: number; jobs: number; agent_runs: number; events: number; job_progress: number; progress: number; notifications: number; usage_daily: number; heartbeat_hourly: number }

export const DEVICES = ["seed-personal", "seed-work", "seed-hub"] as const;
const LANES = ["personal", "work", "hub"] as const;

/** `n` rows numbered i = 1..n, spread over `spanMs` back from nowMs (newest first). */
const series = (n: number) => `WITH RECURSIVE s(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM s WHERE i < ${n})`;
const ago = (spanMs: number, n: number) => `strftime('%Y-%m-%dT%H:%M:%fZ', (?1 - i * ${Math.floor(spanMs / n)}) / 1000.0, 'unixepoch')`;
const lane = `CASE i % 3 WHEN 0 THEN 'personal' WHEN 1 THEN 'work' ELSE 'hub' END`;
const device = `CASE i % 3 WHEN 0 THEN '${DEVICES[0]}' WHEN 1 THEN '${DEVICES[1]}' ELSE '${DEVICES[2]}' END`;
const DAY = 86_400_000;
const HOUR = 3_600_000;

/** devices.last_seen_at from the newest heartbeat, as POST /heartbeat keeps it (migration 0057's backfill). */
export const STAMP_LAST_SEEN = "UPDATE devices SET last_seen_at = m.at FROM (SELECT device_id, max(at) AS at FROM heartbeats GROUP BY device_id) m WHERE m.device_id = devices.id";

export async function seedBudgetDb(db: D1Database, nowMs: number, n: SeedSizes): Promise<void> {
  const at = new Date(nowMs).toISOString();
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
    // About 1% of jobs open, the rest done.
    db.prepare(`${series(n.jobs)} INSERT INTO jobs (id, lane, repo, path, title, prompt, idempotency_key, state, created_at, updated_at, closed_at, flow, handoff)
      SELECT 'job-' || i, ${lane}, 'o/repo' || (i % 12), '.', 'Job ' || i, 'do the thing ' || i, 'idem-' || i,
        CASE WHEN i % 100 = 0 THEN 'building' WHEN i % 100 = 1 THEN 'awaiting_approval' ELSE 'done' END,
        ${ago(180 * DAY, n.jobs)}, ${ago(180 * DAY, n.jobs)}, CASE WHEN i % 100 > 1 THEN ${ago(180 * DAY, n.jobs)} END, 'v3', '# handoff' FROM s`).bind(nowMs),
    db.prepare(`${series(n.agent_runs)} INSERT INTO agent_runs (device_id, lane, run_key, role, agent, job_id, repo, started_at, ended_at, outcome,
        model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost_usd, num_turns, duration_ms, updated_at)
      SELECT ${device}, ${lane}, 'run-' || i, 'builder', 'ops-builder', 'job-' || (1 + i % ${n.jobs}), 'o/repo' || (i % 12),
        ${ago(30 * DAY, n.agent_runs)}, ${ago(30 * DAY, n.agent_runs)}, 'done', 'opus', 100, 100, 1000, 10, 0.5, 5, 60000, ${ago(30 * DAY, n.agent_runs)} FROM s`).bind(nowMs),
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
