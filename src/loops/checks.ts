/** v3.97: the Taskmaster's queue. It queues finished jobs once, requeues a job after its fixes or a ticked to-do, and frees dead runs. */
import type { Lane } from "../auth";
import { enqueue } from "../notify";
import { iso } from "../time";
import { LANES } from "../validate";

/** Runs that ended without a result before a check settles as cannot_verify. */
const MAX_TRIES = 2;
const BACKLOG_PER_LANE = 20;
const BACKLOG_MS = 7 * 86_400_000;
/** The loop looks this far behind its cursor: a job's closed_at is set a moment before its row is committed. */
const OVERLAP_MS = 10 * 60_000;
/** Longer than a run's 90-minute lease: a check that was running when its job was cancelled is waiting again by then. */
const CANCELLED_MS = 2 * 3_600_000;

/** SQL on `jobs j`: a finished job that gets a check. */
const CHECKABLE = `j.state = 'done' AND j.flow = 'v3' AND COALESCE(j.handoff, '') != '' AND j.auditor IS NULL AND j.project_role IS NOT 'plan'
  AND j.title NOT LIKE 'update notices: %' AND NOT EXISTS (SELECT 1 FROM check_fixes m WHERE m.fix_job_id = j.id AND m.created = 1)`;
/** SQL on `jobs j`: this finish of the job has no check yet. */
const NEW_FINISH = "NOT EXISTS (SELECT 1 FROM job_checks c WHERE c.job_id = j.id AND c.job_closed_at IS j.closed_at)";
/** SQL on `jobs j`: v3.116, a managed project gets one check at its end (queueProjectEnd), not one per finished job. */
const NOT_MANAGED = "NOT EXISTS (SELECT 1 FROM projects mp WHERE mp.id = j.project_id AND mp.mode = 'managed')";
/** The partial index jobs_closed needs its predicate and expression spelled literally: https://www.sqlite.org/expridx.html */
const CLOSED_JOBS = "jobs j INDEXED BY jobs_closed WHERE j.state IN ('done', 'failed')";
export const ENDED = "('done', 'failed', 'dead')";

/** Inserts one waiting check per job `from` (SQL after FROM, with the job as `j`) yields; a job with an open check keeps it. */
function queue(db: D1Database, trigger: string, at: string, from: string, binds: unknown[]): D1PreparedStatement {
  return db.prepare(
    `INSERT INTO job_checks (id, job_id, lane, round, trigger, queued_at, job_closed_at)
     SELECT lower(hex(randomblob(16))), j.id, j.lane, COALESCE((SELECT MAX(p.round) FROM job_checks p WHERE p.job_id = j.id), 0) + 1, ?, ?, j.closed_at
     FROM ${from} ON CONFLICT DO NOTHING`,
  ).bind(trigger, at, ...binds);
}

/** Queues the check of one job that finished again while its last check ran. */
export const queueFinish = (db: D1Database, jobId: string, at: string) =>
  queue(db, "done", at, `jobs j WHERE j.id = ? AND ${CHECKABLE} AND ${NEW_FINISH} AND ${NOT_MANAGED}`, [jobId]);

/** SQL on `projects`: v3.116, a managed project's end waits for a running recheck of a section job: that job could not get the end's check. */
export const CAN_END = `(mode IS NOT 'managed' OR NOT EXISTS (SELECT 1 FROM project_sections s CROSS JOIN job_checks c ON c.job_id = s.job_id
  WHERE s.project_id = projects.id AND s.skipped_at IS NULL AND c.state = 'checking'))`;

/** Queues the one check of a managed project whose end was written with `token`: on its section job that finished last. */
export const queueProjectEnd = (db: D1Database, projectId: string, token: string, at: string) =>
  queue(db, "done", at, `projects p CROSS JOIN project_sections s ON s.project_id = p.id CROSS JOIN jobs j ON j.id = s.job_id
    WHERE p.id = ? AND p.wtoken = ? AND p.mode = 'managed' AND s.skipped_at IS NULL AND ${CHECKABLE}
    ORDER BY COALESCE(j.closed_at, '') DESC LIMIT 1`, [projectId, token]);

/** Queues a fresh check for each job (or only `jobId`) with a ticked to-do no check has covered yet: claiming a check covers them. */
export const queueTicked = (db: D1Database, at: string, jobId?: string) =>
  queue(db, "todo_ticked", at, `owner_todos t CROSS JOIN jobs j ON j.id = t.job_id WHERE t.recheck_due = 1 ${jobId === undefined ? "" : "AND t.job_id = ?"} AND ${CHECKABLE} GROUP BY j.id`,
    jobId === undefined ? [] : [jobId]);

const queueFixed = (db: D1Database, at: string) =>
  queue(db, "fix_done", at, `check_fixes f CROSS JOIN jobs j ON j.id = f.job_id CROSS JOIN jobs x ON x.id = f.fix_job_id
    WHERE f.recheck_due = 1 AND ${CHECKABLE} GROUP BY j.id HAVING SUM(x.state NOT IN ${ENDED}) = 0`, []);

/** Once a lane's last backlog check settled: one notification with the counts (the dedupe key keeps it at one). */
export async function backlogSummary(db: D1Database, lane: Lane, nowMs: number): Promise<void> {
  const { results } = await db.prepare("SELECT COALESCE(outcome, 'open') AS outcome, COUNT(*) AS n FROM job_checks WHERE lane = ? AND trigger = 'backlog' GROUP BY 1")
    .bind(lane).all<{ outcome: string; n: number }>();
  const n = Object.fromEntries(results.map((r) => [r.outcome, r.n]));
  if (results.length === 0 || n.open) return;
  const total = results.reduce((sum, r) => sum + r.n, 0);
  const body = `${n.confirmed ?? 0} confirmed, ${n.problems ?? 0} with problems, ${n.waits_owner ?? 0} waiting for you, ${n.cannot_verify ?? 0} could not be verified`;
  await db.batch(enqueue(db, {
    kind: "summary", dedupe_key: `checks-backlog:${lane}`, title: `Taskmaster checked ${total} older ${lane} jobs`,
    // As in notify.ts: a work-lane push carries no text, FCM is a third party.
    body: lane === "work" ? "" : body, link: "/ops/work-mode",
  }, nowMs));
}

/** Ends the runs `where` selects: back to waiting, or cannot_verify after MAX_TRIES. */
export async function endRuns(db: D1Database, why: string, where: string, binds: unknown[], nowMs: number) {
  const at = iso(nowMs);
  const { results } = await db.prepare(
    `UPDATE job_checks SET state = CASE WHEN tries >= ${MAX_TRIES} THEN 'settled' ELSE 'waiting' END,
       outcome = CASE WHEN tries >= ${MAX_TRIES} THEN 'cannot_verify' END, settled_at = CASE WHEN tries >= ${MAX_TRIES} THEN ? END,
       reason = ?, token_hash = NULL, lease_expires_at = NULL
     WHERE state = 'checking' AND ${where} RETURNING id, job_id, lane, trigger, state`,
  ).bind(at, why, ...binds).all<{ id: string; job_id: string; lane: Lane; trigger: string; state: string }>();
  const settled = results.filter((r) => r.state === "settled");
  if (settled.length) await db.batch(settled.map((r) => queueFinish(db, r.job_id, at)));
  for (const lane of new Set(settled.filter((r) => r.trigger === "backlog").map((r) => r.lane))) await backlogSummary(db, lane, nowMs);
  return results;
}

/** Settles the waiting checks of the jobs cancelled since `since`: nothing would ever claim them. */
async function settleCancelled(db: D1Database, since: string, nowMs: number): Promise<boolean> {
  const settled = await db.batch(LANES.map((lane) => db.prepare(
    `UPDATE job_checks SET state = 'settled', outcome = 'cannot_verify', reason = 'the job was cancelled', settled_at = ?
     FROM (SELECT j.id FROM ${CLOSED_JOBS} AND j.lane = ? AND COALESCE(j.closed_at, '') >= ? AND j.state = 'failed' AND j.note LIKE 'cancelled%') x
     WHERE job_checks.job_id = x.id AND job_checks.state = 'waiting'`,
  ).bind(iso(nowMs), lane, since)));
  const lanes = LANES.filter((_, i) => settled[i].meta.changes > 0);
  for (const lane of lanes) await backlogSummary(db, lane, nowMs);
  return lanes.length > 0;
}

/** Every 5 minutes. True when it changed a check. */
export async function checksLoop(db: D1Database, nowMs: number): Promise<boolean> {
  const at = iso(nowMs);
  const ended = await endRuns(db, "the Taskmaster's run ended without a result", "lane IN ('personal', 'work', 'hub') AND lease_expires_at <= ?", [at], nowMs);
  const { results: marks } = await db.prepare("SELECT key, value FROM kv WHERE key IN ('checks_from', 'checks_cursor')").all<{ key: string; value: string }>();
  const kv = Object.fromEntries(marks.map((m) => [m.key, m.value]));
  const from = kv.checks_from;
  const back = (ms: number) => kv.checks_cursor === undefined ? from : [from, iso(Date.parse(kv.checks_cursor) - ms)].sort()[1];
  const since = back(OVERLAP_MS);
  const cancelled = await settleCancelled(db, back(CANCELLED_MS), nowMs);
  const queued = await db.batch([
    ...LANES.map((lane) => queue(db, "done", at, `${CLOSED_JOBS} AND j.lane = ? AND COALESCE(j.closed_at, '') >= ? AND ${CHECKABLE} AND ${NEW_FINISH} AND ${NOT_MANAGED}`, [lane, since])),
    ...(kv.checks_cursor === undefined ? LANES.map((lane) => queue(db, "backlog", at,
      `${CLOSED_JOBS} AND j.lane = ? AND COALESCE(j.closed_at, '') >= ? AND COALESCE(j.closed_at, '') < ? AND ${CHECKABLE} AND ${NEW_FINISH} AND ${NOT_MANAGED}
       ORDER BY COALESCE(j.closed_at, '') DESC LIMIT ${BACKLOG_PER_LANE}`, [lane, iso(Date.parse(from) - BACKLOG_MS), from])) : []),
    queueFixed(db, at),
    queueTicked(db, at),
    db.prepare("INSERT INTO kv (key, value) VALUES ('checks_cursor', ?1) ON CONFLICT (key) DO UPDATE SET value = ?1").bind(at),
  ]);
  return ended.length > 0 || cancelled || queued.slice(0, -1).some((r) => r.meta.changes > 0);
}
