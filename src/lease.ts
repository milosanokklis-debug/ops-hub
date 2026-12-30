import { eventFor, newToken } from "./events";
import { FOR_PM } from "./owner-path";
import { AGENT_REMOVED, closeQuestions, JOB_DATA, KEEP_LIVE_REQUEST, MAX_ATTEMPTS } from "./routes/jobs/shared";

const EXPIRED = "state IN ('claimed', 'questions', 'running', 'qualifying', 'building') AND lease_expires_at IS NOT NULL AND lease_expires_at <= ?";
const OWNER_WAIT = `(flow = 'v3' AND state = 'building' AND EXISTS (SELECT 1 FROM questions q WHERE q.job_id = jobs.id AND (q.audience = 'owner' OR ${FOR_PM}) AND q.answer IS NULL))`;

/**
 * Lease rule (contract v1): any job in claimed, questions or running whose lease has expired goes back to ready
 * with attempts + 1; when attempts reaches MAX_ATTEMPTS it goes to dead instead (A1). Its open questions are
 * closed. v3 (contract v3.3): a held qualifying job stays qualifying with no holder and a building job returns to
 * approved, under the same attempts rule; their open questions stay unless the job went dead.
 * v3.26: a building job with an open owner question (the Builder waits on the owner) returns to approved with its
 * attempts unchanged, so a PC off while the owner thinks never kills it.
 * v3.122: so does one whose question waits for the project manager (owner-path.ts).
 * v3.100: a building job whose agent was removed from the hub goes to qualifying instead of approved, or to
 * needs_answers while its owner question is open.
 * One batch, one event per changed job or question. True when a lease expired.
 */
export async function expireLeases(db: D1Database, nowMs: number): Promise<boolean> {
  const now = new Date(nowMs).toISOString();
  // a669afb0: the planner prefers jobs_state_updated (every leased job); the partial index reads only expired leases.
  // INDEXED BY: https://www.sqlite.org/lang_indexedby.html
  if (!(await db.prepare(`SELECT 1 FROM jobs INDEXED BY jobs_lease WHERE ${EXPIRED} LIMIT 1`).bind(now).first())) return false;
  const token = newToken();
  await db.batch([
    db.prepare(
      `UPDATE jobs SET attempts = attempts + CASE WHEN ${OWNER_WAIT} THEN 0 ELSE 1 END,
         state = CASE WHEN ${OWNER_WAIT} THEN CASE WHEN ${AGENT_REMOVED} THEN 'needs_answers' ELSE 'approved' END WHEN attempts + 1 >= ? THEN 'dead' WHEN state = 'qualifying' OR (state = 'building' AND ${AGENT_REMOVED}) THEN 'qualifying' WHEN state = 'building' THEN 'approved' ELSE 'ready' END,
         ${KEEP_LIVE_REQUEST},
         closed_at = CASE WHEN NOT ${OWNER_WAIT} AND attempts + 1 >= ? THEN ? ELSE closed_at END,
         lease_expires_at = NULL, claimed_by = NULL, updated_at = ?, wtoken = ?
       WHERE ${EXPIRED}`,
    ).bind(MAX_ATTEMPTS, MAX_ATTEMPTS, now, now, token, now),
    eventFor(db, "jobs", token, { at: now, actor: "hub", type: "job.lease_expired" }, JOB_DATA),
    ...closeQuestions(db, token, { at: now, actor: "hub", type: "question.closed" }),
  ]);
  return true;
}
