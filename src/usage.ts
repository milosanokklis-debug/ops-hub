/** v3.41: daily run totals (usage_daily), kept 365 days while raw runs go after 30. v3.120: a job's usage, kept for good. */
import { iso } from "./time";

const DAY_MS = 86_400_000;
/** Runs are kept this long (the timer cleans up by started_at). */
export const RUN_KEEP_MS = 30 * DAY_MS;
/** v3.120: a post adds no run that started longer ago: 2 hours less than RUN_KEEP_MS, as migration 0083 kept runs that far ahead. */
export const RUN_POST_MS = RUN_KEEP_MS - 2 * 3_600_000;
/** The timer rolls up every 15 minutes; a day it will not reach again is rolled up by the post itself. */
const ROLLUP_GAP_MS = 20 * 60_000;
/** v3.41: usage_daily rows are kept this long. */
export const USAGE_KEEP_DAYS = 365;
const D1_KEYS_KEEP_DAYS = 14;

const dayStart = (ms: number) => Math.floor(ms / DAY_MS) * DAY_MS;

/** Recomputes usage_daily from the live runs: for every day from `fromMs`, or for the one day `fromMs` when `oneDay`. */
function rollup(db: D1Database, fromMs: number, oneDay: boolean): D1PreparedStatement[] {
  const from = iso(fromMs);
  const end = oneDay ? [iso(fromMs + DAY_MS)] : [];
  return [
    db.prepare(`DELETE FROM usage_daily WHERE day >= ?${oneDay ? " AND day < ?" : ""}`).bind(from.slice(0, 10), ...end.map((d) => d.slice(0, 10))),
    db.prepare(
      `INSERT INTO usage_daily (day, agent, role, lane, repo, model, project, runs, failures, input_tokens, output_tokens,
         cache_read_tokens, cache_write_tokens, tokens, cost_usd, num_turns, duration_ms)
       SELECT substr(r.started_at, 1, 10), COALESCE(r.agent, ''), r.role, r.lane, COALESCE(r.repo, ''), COALESCE(r.model, ''),
         COALESCE(j.project_id, ''), count(*), COALESCE(sum(r.outcome IN ('error', 'killed')), 0),
         COALESCE(sum(r.input_tokens), 0), COALESCE(sum(r.output_tokens), 0), COALESCE(sum(r.cache_read_tokens), 0), COALESCE(sum(r.cache_write_tokens), 0),
         COALESCE(sum(r.input_tokens), 0) + COALESCE(sum(r.output_tokens), 0) + COALESCE(sum(r.cache_read_tokens), 0) + COALESCE(sum(r.cache_write_tokens), 0),
         COALESCE(sum(r.cost_usd), 0), COALESCE(sum(r.num_turns), 0), COALESCE(sum(r.duration_ms), 0)
       FROM agent_runs r LEFT JOIN jobs j ON j.id = r.job_id
       WHERE r.started_at >= ?${oneDay ? " AND r.started_at < ?" : ""}
       GROUP BY 1, 2, 3, 4, 5, 6, 7`,
    ).bind(from, ...end),
  ];
}

/**
 * v3.43: recomputes usage_daily for yesterday and today (UTC). Older days are frozen for the timer: their runs may be
 * partly pruned, and re-reading 30 days of runs on every rollup used most of the D1 daily read limit.
 */
export async function rollupUsage(db: D1Database, nowMs: number): Promise<void> {
  await db.batch(rollup(db, dayStart(nowMs) - DAY_MS, false));
}

/** v3.120: true for a run whose day the timer does not roll up again. */
export const pastRollup = (startedAt: string, nowMs: number): boolean => Date.parse(startedAt) < dayStart(nowMs + ROLLUP_GAP_MS) - DAY_MS;

/** v3.120: rolls up the one frozen day of a run that a post changed, only while none of that day's runs can be cleaned up yet. */
export async function rollupLateRun(db: D1Database, startedAt: string, nowMs: number): Promise<void> {
  const day = dayStart(Date.parse(startedAt));
  if (day >= nowMs - RUN_POST_MS) await db.batch(rollup(db, day, true));
}

/** The numbers of a job's runs, live and kept (job_usage). A sum is null when no run reported it. */
export interface JobUsage {
  runs: number; runs_without_cost: number; cost_usd: number | null; input_tokens: number | null; output_tokens: number | null;
  cache_read_tokens: number | null; cache_write_tokens: number | null; builder_ms: number | null; incomplete: number;
}

const SUMS = ["cost_usd", "input_tokens", "output_tokens", "cache_read_tokens", "cache_write_tokens", "builder_ms"];
const BUILDER_MS = "CASE role WHEN 'builder' THEN duration_ms END";

/** v3.120: SQL for the JobUsage of the job whose id is the column `jobId`, as JSON text. */
export const jobUsageSql = (jobId: string): string => `(SELECT json_object('runs', TOTAL(runs), 'runs_without_cost', TOTAL(runs_without_cost), 'incomplete', TOTAL(incomplete),
    ${SUMS.map((k) => `'${k}', SUM(${k})`).join(", ")}) FROM (
    SELECT 1 AS runs, ended_at IS NOT NULL AND cost_usd IS NULL AS runs_without_cost, 0 AS incomplete, cost_usd, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
      ${BUILDER_MS} AS builder_ms FROM agent_runs INDEXED BY agent_runs_job WHERE job_id = ${jobId}
    UNION ALL SELECT runs, runs_without_cost, incomplete, ${SUMS.join(", ")} FROM job_usage WHERE job_id = ${jobId}))`;

/**
 * v3.120: adds the runs that started before `cutoff` to their jobs' kept usage and deletes them. Both must run in one
 * db.batch, so each run counts once. A run deleted without a cost can report none any more, so it counts as without cost.
 */
export const keepAndDeleteRuns = (db: D1Database, cutoff: string): D1PreparedStatement[] => [
  db.prepare(
    `INSERT INTO job_usage (job_id, runs, runs_without_cost, ${SUMS.join(", ")})
     SELECT job_id, COUNT(*), SUM(cost_usd IS NULL), ${SUMS.map((k) => `SUM(${k === "builder_ms" ? BUILDER_MS : k})`).join(", ")}
     FROM agent_runs INDEXED BY agent_runs_started WHERE started_at < ? AND job_id IS NOT NULL GROUP BY job_id
     ON CONFLICT (job_id) DO UPDATE SET runs = runs + excluded.runs, runs_without_cost = runs_without_cost + excluded.runs_without_cost,
       ${SUMS.map((k) => `${k} = COALESCE(${k} + excluded.${k}, ${k}, excluded.${k})`).join(", ")}`,
  ).bind(cutoff),
  db.prepare("DELETE FROM agent_runs WHERE started_at < ?").bind(cutoff),
];

/** v3.41: usage_daily rows more than 365 days back go; a669afb0: d1_usage_keys rows more than 14 days back go. */
export async function pruneUsage(db: D1Database, nowMs: number): Promise<void> {
  await db.batch([
    db.prepare("DELETE FROM usage_daily WHERE day < ?").bind(iso(nowMs - USAGE_KEEP_DAYS * DAY_MS).slice(0, 10)),
    db.prepare("DELETE FROM d1_usage_keys WHERE day < ?").bind(iso(nowMs - D1_KEYS_KEEP_DAYS * DAY_MS).slice(0, 10)),
  ]);
}
