/** v3.57: scheduled jobs. A held job is a v3 draft with start_at or after_job_id set and released_at NULL. */
import { eventFor, newToken } from "../../events";
import { HttpError, json, notFound } from "../../http";
import { jsonBody, type Ctx } from "../../router";
import { loadSettings } from "../../settings";
import { iso, parseLocal } from "../../time";
import { badBody, int, onlyKeys } from "../../validate";
import { wrongLane } from "../tasks";
import { auditRow, badState, JOB_DATA, jobHead, meta, oneJob } from "./shared";

interface Schedule { start_at: string | null; after_job_id: string | null; after_delay_min: number | null }

/** SQL on `jobs`: a held (scheduled, not yet released) draft. */
export const HELD = "state = 'draft' AND released_at IS NULL AND (start_at IS NOT NULL OR after_job_id IS NOT NULL)";

const MAX_DELAY_MIN = 30 * 24 * 60;
const badTime = (detail: string) => new HttpError(400, "bad_time", detail);

/**
 * The schedule fields of a create or reschedule body, or null when it has none: `start_at` (a time in the hub time
 * zone or ISO with a zone, in the future) or `after: {job_id, delay_min}` (a job of the caller's lane `lane`).
 */
export async function scheduleBody(c: Ctx, b: Record<string, unknown>, lane: string): Promise<Schedule | null> {
  if (b.repeat !== undefined) throw new HttpError(400, "bad_body", "repeat is only for project schedules (POST /projects/:id/schedules)");
  if (b.start_at === undefined && b.after === undefined) return null;
  if (b.start_at !== undefined && b.after !== undefined) throw badBody("give start_at or after, not both");
  if (b.start_at !== undefined) {
    if (typeof b.start_at !== "string") throw badTime("start_at must be a time like 03:00, 2026-12-09T09:00 or an ISO time");
    const ms = parseLocal(b.start_at, c.now, (await loadSettings(c.env.DB)).timezone);
    if (Number.isNaN(ms)) throw badTime(`start_at ${b.start_at} is not a time like 03:00, 2026-12-09T09:00 or an ISO time`);
    if (ms <= c.now) throw badTime(`start_at ${b.start_at} is in the past`);
    return { start_at: iso(ms), after_job_id: null, after_delay_min: null };
  }
  const a = b.after;
  if (!a || typeof a !== "object" || Array.isArray(a)) throw badBody("after must be {job_id, delay_min}");
  const o = a as Record<string, unknown>;
  onlyKeys(o, ["job_id", "delay_min"]);
  if (typeof o.job_id !== "string" || !o.job_id) throw badBody("after.job_id must be a job id");
  const delay = o.delay_min === undefined ? 0 : int(o.delay_min, "after.delay_min");
  if (delay > MAX_DELAY_MIN) throw badBody(`after.delay_min must be at most ${MAX_DELAY_MIN}`);
  const trigger = await c.env.DB.prepare("SELECT lane FROM jobs WHERE id = ?").bind(o.job_id).first<{ lane: string }>();
  if (!trigger) throw notFound(`no such job: ${o.job_id}`);
  if (trigger.lane !== lane) throw wrongLane();
  return { start_at: null, after_job_id: o.job_id, after_delay_min: delay };
}

/** PATCH /jobs/:id/schedule: a new time or trigger for a draft not yet released (409 bad_state otherwise). */
export async function reschedule(c: Ctx): Promise<Response> {
  const b = jsonBody(c);
  onlyKeys(b, ["start_at", "after"]);
  const id = c.params[0];
  const head = await jobHead(c, id);
  const s = await scheduleBody(c, b, head.lane);
  if (!s) throw badBody("give start_at or after");
  if (s.after_job_id === id) throw badBody("a job cannot wait on itself");
  const db = c.env.DB;
  if (s.after_job_id) {
    // budget: one read per reschedule with after (a person action, a few a day), at most 101 rows by primary key (depth <= 100); no loop or poll.
    // shortcut: read-then-write, so two reschedules at once can still close a cycle; upgrade if that ever happens.
    // budget: one read per reschedule with after (a person action, a few a day), at most 101 rows by primary key (depth <= 100); no loop or poll.
    const loop = await db.prepare(
      `WITH RECURSIVE chain(id, depth) AS (
         SELECT ?, 0
         UNION ALL
         SELECT j.after_job_id, chain.depth + 1 FROM chain JOIN jobs j ON j.id = chain.id
         WHERE j.state = 'draft' AND j.released_at IS NULL AND j.after_job_id IS NOT NULL AND chain.depth < 100
       ) SELECT 1 AS hit FROM chain WHERE id = ? LIMIT 1`,
    ).bind(s.after_job_id, id).first();
    if (loop) throw badBody("a job cannot wait on a job that waits on it, directly or through other held jobs");
  }
  const token = newToken();
  const m = meta(c, "job.scheduled");
  const due = s.start_at ?? `after ${s.after_job_id} +${s.after_delay_min}m`;
  const [upd] = await db.batch([
    db.prepare(
      `UPDATE jobs SET start_at = ?, after_job_id = ?, after_delay_min = ?, trigger_failed_at = NULL, updated_at = ?, wtoken = ?
       WHERE id = ? AND flow = 'v3' AND state = 'draft' AND released_at IS NULL RETURNING id`,
    ).bind(s.start_at, s.after_job_id, s.after_delay_min, m.at, token, id),
    eventFor(db, "jobs", token, m, JOB_DATA),
    auditRow(db, c, `rescheduled by ${m.actor}: ${due}`, "jobs", token),
  ]);
  if (upd.results.length === 0) throw badState(`only a draft not yet released can be rescheduled; the job is ${head.state}`);
  return json(await oneJob(db, id));
}
