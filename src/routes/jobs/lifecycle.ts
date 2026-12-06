import { eventFor, newToken } from "../../events";
import { HttpError, json } from "../../http";
import { jsonBody, type Ctx } from "../../router";
import { oneOf, onlyKeys, reqStr, str } from "../../validate";
import { lanePermission, loadSettings } from "../../settings";
import { activity, AGENT_SQL, auditRow, badState, CLOSED_ANSWER, DRIVES, DRIVE_STATES, forbidden, JOB_DATA, jobHead, meta, oneJob, ownerOnPlan, ownerTurnOnly, resetJob, RETRYABLE, transition } from "./shared";

export const submit = (c: Ctx) => {
  onlyKeys(jsonBody(c), []);
  return transition(c, c.params[0], "draft", "state = 'qualifying'", [], "job.submitted");
};

/**
 * v3.11: a device may approve or reject only with its lane's self-approve switch on (v3.13: device_self_approve for
 * personal, device_self_approve_work for work), and only a job of its lane it created itself; 403 otherwise.
 * Returns the audit text for a device, undefined for a person.
 */
export async function selfDecision(c: Ctx, id: string, verb: "approved" | "rejected", note: string | null): Promise<string | undefined> {
  if (c.caller.kind !== "device") return undefined;
  await jobHead(c, id);
  // v3.16: the lane console decides any job of its lane (jobHead checked the lane); no Setting is involved.
  if (c.caller.console) return `${verb} by ${c.caller.actor}${note ? `: ${note}` : ""}`;
  const job = await c.env.DB.prepare("SELECT lane, created_by FROM jobs WHERE id = ?").bind(id).first<{ lane: string; created_by: string | null }>();
  const lane = c.caller.lane;
  const perm = lane ? lanePermission(await loadSettings(c.env.DB), lane, "self_approve") : null;
  const allowed = !!c.caller.deviceId && !!perm?.on && job?.lane === lane && job.created_by === c.caller.actor;
  if (!allowed || !perm) throw forbidden("a device approves or rejects only its own jobs of its lane, with that lane's self-approve setting on");
  return `${verb} by ${c.caller.actor} (setting ${perm.key})${note ? `: ${note}` : ""}`;
}

export async function approve(c: Ctx): Promise<Response> {
  const b = jsonBody(c);
  onlyKeys(b, ["note"]);
  const note = str(b.note, "note", { optional: true, max: 10_000 }) ?? null;
  const audit = await selfDecision(c, c.params[0], "approved", null);
  // A job is approved only with an agent, a tier and a mode (a row from before they were required is fixed by migration 0012).
  const row = await c.env.DB.prepare(`SELECT state, drive, repo, agent IN ${AGENT_SQL} AND tier IN ('opus', 'sonnet') AND mode IN ('light', 'critical') AS ok FROM jobs WHERE id = ?`).bind(c.params[0]).first<{ state: string; drive: string; repo: string; ok: number | null }>();
  ownerOnPlan(c, row?.drive, "approves");
  if (row?.state === "awaiting_approval" && !row.ok) throw badState("the job has no valid agent, tier and mode; qualify it again");
  // v3.51: a Builder never starts without a main repo.
  if (row?.state === "awaiting_approval" && !row.repo) throw new HttpError(409, "no_repo", "the job has no main repo; qualify it again with a repo");
  // v3.4: approval starts a new stage, so the attempts count starts again.
  return transition(c, c.params[0], "awaiting_approval", "state = 'approved', attempts = 0, decision_note = ?", [note], "job.approved", audit);
}

export async function reject(c: Ctx): Promise<Response> {
  const b = jsonBody(c);
  onlyKeys(b, ["note"]);
  const note = reqStr(b.note, "note", 10_000);
  const audit = await selfDecision(c, c.params[0], "rejected", note);
  return transition(c, c.params[0], "awaiting_approval", "state = 'qualifying', claimed_by = NULL, lease_expires_at = NULL, decision_note = ?", [note], "job.rejected", audit);
}

/**
 * Retires a job that is not terminal: it is stored as failed (the existing terminal state, so no migration) with a
 * "cancelled" note, which reads show as `cancelled` (v3.24), no holder and its open questions closed. A job already
 * done, failed or dead (or cancelled) is returned unchanged.
 */
export async function cancel(c: Ctx): Promise<Response> {
  const raw = jsonBody(c);
  onlyKeys(raw, ["note"]);
  const why = str(raw.note, "note", { optional: true, max: 5_000 });
  const id = c.params[0];
  await jobHead(c, id);
  const db = c.env.DB;
  const token = newToken();
  const qtoken = newToken();
  const m = meta(c, "job.cancelled");
  await db.batch([
    db.prepare(
      `UPDATE jobs SET state = 'failed', note = ?, claimed_by = NULL, lease_expires_at = NULL, updated_at = ?, wtoken = ?,
         last_activity_at = COALESCE(?, last_activity_at)
       WHERE id = ? AND state NOT IN ('done', 'failed', 'dead')`,
    ).bind(why ? `cancelled: ${why}` : "cancelled", m.at, token, activity(c), id),
    eventFor(db, "jobs", token, m, JOB_DATA),
    // Unlike a retry, a cancelled job (v1 or v3) is out of the run for good, so its open questions close.
    db.prepare("UPDATE questions SET answer = ?, answered_at = ?, answered_by = ?, wtoken = ? WHERE answer IS NULL AND job_id = ? AND ? IN (SELECT wtoken FROM jobs WHERE id = ?)")
      .bind(CLOSED_ANSWER, m.at, m.actor, qtoken, id, token, id),
    eventFor(db, "questions", qtoken, { ...m, type: "question.closed" }, "json_object('job_id', job_id)"),
  ]);
  // upd is empty when the job was already terminal (or lost a race): nothing changed, answer with it as it is.
  return json(await oneJob(db, id));
}

/** v3.48: puts a dead or failed (not cancelled) job back to its start state for a new run, with a fresh auto-retry budget. */
export async function retry(c: Ctx): Promise<Response> {
  const raw = jsonBody(c);
  onlyKeys(raw, ["note"]);
  const note = str(raw.note, "note", { optional: true, max: 5_000 });
  const id = c.params[0];
  await jobHead(c, id);
  const db = c.env.DB;
  const token = newToken();
  const [upd] = await db.batch([
    ...resetJob(db, id, token, meta(c, "job.retried"), "0", RETRYABLE),
    auditRow(db, c, `retried by ${c.caller.actor}${note ? `: ${note}` : ""}`, "jobs", token),
  ]);
  if (upd.results.length === 0) throw badState("only a dead or failed job can be retried");
  return json(await oneJob(db, id));
}

/** v3.25: the owner (a person, or the console in an owner turn) sets a v3 job's drive before approval. */
export async function setDrive(c: Ctx): Promise<Response> {
  const b = jsonBody(c);
  onlyKeys(b, ["drive"]);
  const drive = oneOf(b.drive, "drive", DRIVES);
  ownerTurnOnly(c, "changes a job's drive");
  const id = c.params[0];
  const cur = await jobHead(c, id);
  if (cur.flow !== "v3" || !DRIVE_STATES.includes(cur.state)) throw badState(`the drive of a ${cur.state} job cannot change`);
  const db = c.env.DB;
  const token = newToken();
  const m = meta(c, "job.drive");
  const [upd] = await db.batch([
    db.prepare(`UPDATE jobs SET drive = ?, updated_at = ?, wtoken = ? WHERE id = ? AND flow = 'v3' AND state IN (SELECT value FROM json_each(?)) RETURNING id`)
      .bind(drive, m.at, token, id, JSON.stringify(DRIVE_STATES)),
    eventFor(db, "jobs", token, m, JOB_DATA),
    auditRow(db, c, `drive set to ${drive} by ${c.caller.actor}`, "jobs", token),
  ]);
  if (upd.results.length === 0) throw badState("the job is past approval");
  return json(await oneJob(db, id));
}

/** v3.25: the owner (a person, or the console in an owner turn) lets a PLAN job merge; the listener merges it. */
export async function allowMerge(c: Ctx): Promise<Response> {
  const b = jsonBody(c);
  onlyKeys(b, ["note"]);
  const note = str(b.note, "note", { optional: true, max: 2000 }) ?? null;
  ownerTurnOnly(c, "allows a merge");
  const id = c.params[0];
  await jobHead(c, id);
  const db = c.env.DB;
  const token = newToken();
  const m = meta(c, "job.merge_allowed");
  const [upd] = await db.batch([
    db.prepare(
      `UPDATE jobs SET merge_allowed_at = ?, merge_allowed_by = ?, updated_at = ?, wtoken = ?
       WHERE id = ? AND flow = 'v3' AND drive = 'plan' AND merge_allowed_at IS NULL AND state NOT IN ('done', 'failed', 'dead') RETURNING id`,
    ).bind(m.at, m.actor, m.at, token, id),
    eventFor(db, "jobs", token, m, JOB_DATA),
    auditRow(db, c, `merge allowed by ${m.actor}${note ? `: ${note}` : ""}`, "jobs", token),
  ]);
  if (upd.results.length === 0) throw badState("only a PLAN job not yet done or allowed can be allowed to merge");
  return json(await oneJob(db, id));
}
