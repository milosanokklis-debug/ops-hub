/** Waiting jobs rise in their lane's queue: the level the claim sorts by is QUEUE_LEVEL (src/boards.ts). */
import { QUEUED } from "./boards";
import { iso } from "./time";

/** A waiting job goes one level up per full 24 hours of its current wait. */
const RISE_AFTER_S = 24 * 3600;

/**
 * Hourly: gives each waiting job the rise its wait has earned on top of what it kept, at most up to level 1; never lowers one.
 * `updated_at` stays, so a rise does not look like work on the job. True when a job rose.
 */
export async function raiseWaiting(db: D1Database, nowMs: number): Promise<boolean> {
  const earned = `MIN(priority - 1, queue_rise_kept + (unixepoch(?1) - unixepoch(COALESCE(waiting_since, created_at))) / ${RISE_AFTER_S})`;
  const r = await db.prepare(
    `UPDATE jobs INDEXED BY jobs_waiting SET queue_rise = ${earned}
     WHERE ${QUEUED} AND priority > 1 AND queue_rise < ${earned}`,
  ).bind(iso(nowMs)).run();
  return r.meta.changes > 0;
}
