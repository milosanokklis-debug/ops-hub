/** v3.41: daily run totals (usage_daily), kept 365 days while raw runs go after 30. */
import { iso } from "./time";

const DAY_MS = 86_400_000;
/** v3.41: usage_daily rows are kept this long. */
export const USAGE_KEEP_DAYS = 365;
const D1_KEYS_KEEP_DAYS = 14;

/**
 * v3.43: recomputes usage_daily for yesterday and today (UTC). Older days are frozen: their runs no longer change and
 * may be partly pruned, and re-reading 30 days of runs on every rollup used most of the D1 daily read limit.
 */
export async function rollupUsage(db: D1Database, nowMs: number): Promise<void> {
  const cutoff = iso((Math.floor(nowMs / DAY_MS) - 1) * DAY_MS);
  const day = cutoff.slice(0, 10);
  await db.batch([
    db.prepare("DELETE FROM usage_daily WHERE day >= ?").bind(day),
    db.prepare(
      `INSERT INTO usage_daily (day, agent, role, lane, repo, model, project, runs, failures, input_tokens, output_tokens,
         cache_read_tokens, cache_write_tokens, tokens, cost_usd, num_turns, duration_ms)
       SELECT substr(r.started_at, 1, 10), COALESCE(r.agent, ''), r.role, r.lane, COALESCE(r.repo, ''), COALESCE(r.model, ''),
         COALESCE(j.project_id, ''), count(*), COALESCE(sum(r.outcome IN ('error', 'killed')), 0),
         COALESCE(sum(r.input_tokens), 0), COALESCE(sum(r.output_tokens), 0), COALESCE(sum(r.cache_read_tokens), 0), COALESCE(sum(r.cache_write_tokens), 0),
         COALESCE(sum(r.input_tokens), 0) + COALESCE(sum(r.output_tokens), 0) + COALESCE(sum(r.cache_read_tokens), 0) + COALESCE(sum(r.cache_write_tokens), 0),
         COALESCE(sum(r.cost_usd), 0), COALESCE(sum(r.num_turns), 0), COALESCE(sum(r.duration_ms), 0)
       FROM agent_runs r LEFT JOIN jobs j ON j.id = r.job_id
       WHERE r.started_at >= ?
       GROUP BY 1, 2, 3, 4, 5, 6, 7`,
    ).bind(cutoff),
  ]);
}

/** v3.41: usage_daily rows more than 365 days back go; a669afb0: d1_usage_keys rows more than 14 days back go. */
export async function pruneUsage(db: D1Database, nowMs: number): Promise<void> {
  await db.batch([
    db.prepare("DELETE FROM usage_daily WHERE day < ?").bind(iso(nowMs - USAGE_KEEP_DAYS * DAY_MS).slice(0, 10)),
    db.prepare("DELETE FROM d1_usage_keys WHERE day < ?").bind(iso(nowMs - D1_KEYS_KEEP_DAYS * DAY_MS).slice(0, 10)),
  ]);
}
