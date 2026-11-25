import { eventFor, newToken } from "./events";
import { closeQuestions, JOB_DATA, MAX_ATTEMPTS } from "./routes/jobs";

/**
 * Lease rule (contract v1): any job in claimed, questions or running whose lease has expired goes back to ready
 * with attempts + 1; when attempts reaches MAX_ATTEMPTS it goes to dead instead (A1). Its open questions are
 * closed. v3 (contract v3.3): a held qualifying job stays qualifying with no holder and a building job returns to
 * approved, under the same attempts rule; their open questions stay unless the job went dead.
 * One batch, one event per changed job or question.
 */
export async function expireLeases(db: D1Database, nowMs: number): Promise<void> {
  const now = new Date(nowMs).toISOString();
  const token = newToken();
  await db.batch([
    db.prepare(
      `UPDATE jobs SET attempts = attempts + 1,
         state = CASE WHEN attempts + 1 >= ? THEN 'dead' WHEN state = 'building' THEN 'approved' WHEN state = 'qualifying' THEN 'qualifying' ELSE 'ready' END,
         lease_expires_at = NULL, claimed_by = NULL, updated_at = ?, wtoken = ?
       WHERE state IN ('claimed', 'questions', 'running', 'qualifying', 'building') AND lease_expires_at IS NOT NULL AND lease_expires_at <= ?`,
    ).bind(MAX_ATTEMPTS, now, token, now),
    eventFor(db, "jobs", token, { at: now, actor: "hub", type: "job.lease_expired" }, JOB_DATA),
    ...closeQuestions(db, token, { at: now, actor: "hub", type: "question.closed" }),
  ]);
}
