/**
 * v3.57: the scheduled loop (every 5 minutes). It releases each held job that is due into its normal flow, the way
 * submit does (draft to qualifying), or to approved when its handoff, agent, tier and mode are already set. A job whose
 * after-trigger ended failed, dead or cancelled stays held with trigger_failed_at set, and the owner is told once.
 */
import { newToken } from "../events";
import { enqueue } from "../notify";
import { BUILD_SET, moveJob } from "../routes/jobs/shared";
import { iso } from "../time";

const HUB = "service:hub";
/** SQL on `jobs`: a held job that may skip qualifying (approve's checks, and never a PLAN job, which the owner approves). */
const QUALIFIED = `handoff IS NOT NULL AND handoff != '' AND repo != '' AND drive = 'auto' AND ${BUILD_SET}`;

interface Due { id: string; qualified: number }
interface Waiting { id: string; title: string; after_job_id: string; after_delay_min: number; t_state: string; t_at: string; t_note: string | null }

export async function scheduledLoop(db: D1Database, nowMs: number): Promise<boolean> {
  const now = iso(nowMs);
  const [{ results: byTime }, { results: waiting }] = await db.batch([
    db.prepare(`SELECT id, ${QUALIFIED} AS qualified FROM jobs WHERE state = 'draft' AND released_at IS NULL AND start_at <= ?`).bind(now),
    db.prepare(
      `SELECT h.id, h.title, h.after_job_id, h.after_delay_min, t.state AS t_state, t.updated_at AS t_at, t.note AS t_note
       FROM jobs h JOIN jobs t ON t.id = h.after_job_id
       WHERE h.state = 'draft' AND h.released_at IS NULL AND h.after_job_id IS NOT NULL AND h.trigger_failed_at IS NULL AND t.state IN ('done', 'failed', 'dead')`,
    ),
  ]) as [D1Result<Due>, D1Result<Waiting>];
  const after = waiting.filter((w) => w.t_state === "done" && Date.parse(w.t_at) + w.after_delay_min * 60_000 <= nowMs);
  const failed = waiting.filter((w) => w.t_state !== "done");
  const quals = after.length
    ? (await db.prepare(`SELECT id, ${QUALIFIED} AS qualified FROM jobs WHERE id IN (SELECT value FROM json_each(?))`).bind(JSON.stringify(after.map((w) => w.id))).all<Due>()).results
    : [];
  const stmts = [...byTime, ...quals].flatMap((j) => release(db, j, now));
  for (const w of failed) {
    const why = w.t_state === "failed" && (w.t_note ?? "").startsWith("cancelled") ? "cancelled" : w.t_state;
    stmts.push(
      db.prepare("UPDATE jobs SET trigger_failed_at = ?, updated_at = ? WHERE id = ? AND state = 'draft' AND released_at IS NULL AND trigger_failed_at IS NULL AND after_job_id = ?")
        .bind(now, now, w.id, w.after_job_id),
      ...enqueue(db, {
        kind: "warning", dedupe_key: `sched_trigger:${w.id}:${w.after_job_id}`, title: "Scheduled job held",
        body: `"${w.title.slice(0, 200)}" waits on job ${w.after_job_id}, which ended ${why}. It stays held: reschedule or cancel it.`,
      }, nowMs),
    );
  }
  if (stmts.length) await db.batch(stmts);
  return stmts.length > 0;
}

/** Submit (or approve) one held job as the hub, only while it is still held, so a second run never releases it twice. */
function release(db: D1Database, j: Due, now: string): D1PreparedStatement[] {
  const [set, type] = j.qualified ? ["state = 'approved', attempts = 0, released_at = ?", "job.approved"] : ["state = 'qualifying', released_at = ?", "job.submitted"];
  return moveJob(db, j.id, "draft", set, [now], { at: now, actor: HUB, type }, newToken(), null, " AND released_at IS NULL");
}
