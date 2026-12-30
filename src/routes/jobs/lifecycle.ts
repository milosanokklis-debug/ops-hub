import { eventFor, newToken } from "../../events";
import { HttpError, json } from "../../http";
import { APPROVES_ITSELF } from "../../limits";
import { jsonBody, type Ctx } from "../../router";
import { badBody, oneOf, onlyKeys, prUrls, reqStr, str } from "../../validate";
import { FOR_PM } from "../../owner-path";
import { lanePermission, loadSettings } from "../../settings";
import { AFTER_MERGE_OPEN, afterMergeKeys, AGENT_REMOVED, APPROVED, activity, type Audited, auditRow, BUILD_SET, badState, clearFlag, CLOSED_ANSWER, closeQuestions, conciergeLog, deviceId, DRIVES, DRIVE_STATES, forbidden, isDevice, JOB_DATA, jobHead, jobPrs, meta, oneJob, ownerOnPlan, ownerTurnOnly, resetJob, RETRYABLE, setFlag, transition } from "./shared";

export const submit = (c: Ctx) => {
  onlyKeys(jsonBody(c), []);
  return transition(c, c.params[0], "draft", "state = 'qualifying'", [], "job.submitted");
};

/**
 * v3.109, SQL on `jobs`: an AUTO section or change job of an active managed project the owner decided on (AUTO drive or
 * limits, which no device sets; a device may start a project of its own). `also` is a condition on that project.
 */
const inManagedProject = (also: string) => `drive = 'auto' AND project_role IN ('section', 'change') AND project_id IN (SELECT id FROM projects WHERE mode = 'managed' AND state = 'active' AND (drive = 'auto' OR limits IS NOT NULL) AND ${also})`;

/**
 * v3.11: a device may approve or reject only with its lane's self-approve switch on (v3.13: device_self_approve for
 * personal, device_self_approve_work for work), and only a job of its lane it created itself; 403 otherwise.
 * v3.109: whether it approves an AUTO job of an active managed project is that project's approve limit alone.
 * Undefined for a person.
 */
export async function selfDecision(c: Ctx, id: string, verb: "approved" | "rejected", note: string | null): Promise<Audited | undefined> {
  if (c.caller.kind !== "device") return undefined;
  await jobHead(c, id);
  const audited = (how: string, guard = "", gb: unknown[] = []): Audited => ({ text: `${verb} by ${c.caller.actor}${how}${note ? `: ${note}` : ""}`, guard, gb });
  // v3.16: the lane console decides any job of its lane (jobHead checked the lane); no Setting is involved.
  if (c.caller.console) return audited("");
  const job = (await c.env.DB.prepare(`SELECT created_by, ${inManagedProject("1")} AS managed, ${inManagedProject(APPROVES_ITSELF)} AS allowed FROM jobs WHERE id = ?`)
    .bind(id).first<{ created_by: string | null; managed: number; allowed: number }>())!;
  if (verb === "approved" && job.managed) {
    if (!job.allowed) throw forbidden("the project's limits leave approvals to the owner");
    return audited(" (managed project)", ` AND ${inManagedProject(APPROVES_ITSELF)}`);
  }
  const lane = c.caller.lane;
  const perm = lane ? lanePermission(await loadSettings(c.env.DB), lane, "self_approve") : null;
  if (!c.caller.deviceId || !perm?.on || job.created_by !== c.caller.actor) throw forbidden("a device approves or rejects only its own jobs of its lane, with that lane's self-approve setting on");
  return audited(` (setting ${perm.key})`, " AND lane = ? AND created_by = ?", [lane, c.caller.actor]);
}

const APPROVE_STATES = ["qualifying", "needs_answers", "awaiting_approval"];
const APPROVED_ANSWER = "(closed: the owner approved the handoff)";

export async function approve(c: Ctx): Promise<Response> {
  const b = jsonBody(c);
  onlyKeys(b, ["note"]);
  const note = str(b.note, "note", { optional: true, max: 10_000 }) ?? null;
  const audit = await selfDecision(c, c.params[0], "approved", note);
  // A job is approved only with an agent, a tier and a mode (a row from before they were required is fixed by migration 0012).
  const id = c.params[0];
  const db = c.env.DB;
  const row = await db.prepare(
    `SELECT state, drive, repo, agent, (SELECT kind FROM projects WHERE id = jobs.project_id) AS kind, handoff IS NOT NULL AS stored, ${BUILD_SET} AS ok FROM jobs WHERE id = ?`,
  ).bind(id).first<{ state: string; drive: string; repo: string; agent: string | null; kind: string | null; stored: number; ok: number | null }>();
  ownerOnPlan(c, row?.drive, "approves");
  // v3.62: a person approves the latest stored handoff any time after the first qualify; devices and the console
  // keep awaiting_approval only, so they never approve a handoff the owner sent back.
  const person = !c.caller.deviceId && !c.caller.console;
  const from = person && row?.stored ? APPROVE_STATES : ["awaiting_approval"];
  const open = row && from.includes(row.state);
  if (open && !row.ok) throw badState("the job has no valid agent, tier and mode; qualify it again");
  // v3.76: a workspace's local-builder job is the one job that runs without a repo.
  if (open && !row.repo && !(row.kind === "workspace" && row.agent === "local-builder")) throw new HttpError(409, "no_repo", "the job has no main repo; qualify it again with a repo");
  if (open && row.kind === "workspace" && (row.repo || row.agent !== "local-builder")) throw badState("a workspace job runs on local-builder with no repo; qualify it again");
  // v3.4: approval starts a new stage, so the attempts count starts again. v3.62: it ends a running Qualifier (its
  // lease goes, so its next renew is lease_lost) and closes the job's open owner questions,
  // v3.122: and, when a person approves, those that wait for the project manager.
  const m = meta(c, "question.closed");
  return transition(c, id, from, "state = 'approved', attempts = 0, decision_note = ?, claimed_by = NULL, lease_expires_at = NULL", [note], "job.approved", audit, (token) => {
    const qtoken = newToken();
    return [
      db.prepare(`UPDATE questions SET answer = ?, answered_at = ?, answered_by = ?, wtoken = ? WHERE job_id = ? AND answer IS NULL AND (audience = 'owner'${person ? ` OR ${FOR_PM}` : ""}) AND ? IN (SELECT wtoken FROM jobs WHERE id = ?)`)
        .bind(APPROVED_ANSWER, m.at, m.actor, qtoken, id, token, id),
      eventFor(db, "questions", qtoken, m, "json_object('job_id', job_id)"),
      ...clearFlag(db, id, "question", meta(c, "flag.cleared"),
        `EXISTS (SELECT 1 FROM questions WHERE job_id = ? AND wtoken = ? AND audience = 'steven')
         AND NOT EXISTS (SELECT 1 FROM questions WHERE job_id = ? AND answer IS NULL AND audience = 'steven')`, [id, qtoken, id]),
    ];
  });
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
      `UPDATE jobs SET state = 'failed', note = ?, claimed_by = NULL, lease_expires_at = NULL, closed_at = ?, updated_at = ?, wtoken = ?,
         last_activity_at = COALESCE(?, last_activity_at)
       WHERE id = ? AND state NOT IN ('done', 'failed', 'dead')`,
    ).bind(why ? `cancelled: ${why}` : "cancelled", m.at, m.at, token, activity(c), id),
    eventFor(db, "jobs", token, m, JOB_DATA),
    // Unlike a retry, a cancelled job (v1 or v3) is out of the run for good, so its open questions close.
    db.prepare("UPDATE questions SET answer = ?, answered_at = ?, answered_by = ?, wtoken = ? WHERE answer IS NULL AND job_id = ? AND ? IN (SELECT wtoken FROM jobs WHERE id = ?)")
      .bind(CLOSED_ANSWER, m.at, m.actor, qtoken, id, token, id),
    eventFor(db, "questions", qtoken, { ...m, type: "question.closed" }, "json_object('job_id', job_id)"),
    ...conciergeLog(db, c, "jobs", token),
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
    ...conciergeLog(db, c, "jobs", token),
  ]);
  if (upd.results.length === 0) throw badState("only a dead or failed job can be retried");
  return json(await oneJob(db, id));
}

/** After this many reopens a job no longer goes back to a Builder: it waits in review for Devops. */
const MAX_REOPENS = 2;
/** SQL on `jobs`: reopening gives the job to Devops, not to a Builder. */
const PARKED = `(reopens >= ${MAX_REOPENS} OR ${AGENT_REMOVED} OR (project_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM projects WHERE id = jobs.project_id AND state = 'active')))`;
/**
 * SQL on `jobs`: another open job of the lane that lists a PR of the JSON list `?`, or names one or this job in its text.
 * shortcut: a longer PR number with the same start also matches, when a refusal until that job closes is a problem.
 */
const TAKEN_BY = `(SELECT o.id FROM jobs o WHERE o.lane = jobs.lane AND o.state NOT IN ('done', 'failed', 'dead') AND o.id != jobs.id
  AND EXISTS (SELECT 1 FROM (SELECT jobs.id AS name UNION ALL SELECT value FROM json_each(?)) n
    WHERE instr(COALESCE(o.pr_url, '') || ' ' || COALESCE(o.pr_urls, '') || ' ' || o.prompt || ' ' || COALESCE(o.handoff, ''), n.name) > 0
      OR EXISTS (SELECT 1 FROM job_prs r WHERE r.job_id = o.id AND r.url = n.name)) LIMIT 1)`;
/** SQL on `jobs`: the PRs of the JSON list `?` that are not unsettled PRs of the job, as a JSON list. */
const NOT_OPEN = `(SELECT json_group_array(value) FROM json_each(?) WHERE value NOT IN (SELECT value FROM json_each((SELECT p.open FROM (${jobPrs()}) p))))`;

/**
 * Puts a done job (or a review job its holder has no Builder for) with an open PR back to approved, so a Builder
 * finishes it; PARKED ones go to review with a devops flag. One guarded UPDATE, so two devices never both reopen it.
 */
export async function reopen(c: Ctx): Promise<Response> {
  const b = jsonBody(c);
  onlyKeys(b, ["reason", "open_prs"]);
  const reason = reqStr(b.reason, "reason", 1000);
  const list = prUrls(b.open_prs, "open_prs");
  if (!list.length) throw badBody("open_prs must name at least one PR");
  const open = JSON.stringify(list);
  const id = c.params[0];
  await jobHead(c, id);
  const db = c.env.DB;
  const token = newToken();
  const m = meta(c, "job.reopened");
  const mine = ["EXISTS (SELECT 1 FROM jobs WHERE id = ? AND wtoken = ?)", [id, token]] as const;
  const [upd] = await db.batch([
    ...resetJob(db, id, token, m, "0", `flow = 'v3' AND (state = 'done' OR (state = 'review' AND claimed_by = ?)) AND reopen_hold IS NULL AND ${APPROVED} AND ${NOT_OPEN} = '[]' AND ${TAKEN_BY} IS NULL`,
      `CASE WHEN ${PARKED} THEN 'review' ELSE 'approved' END, reopens = reopens + 1`, [deviceId(c.caller), open, open]),
    ...["stalled", "devops", "usage"].flatMap((kind) => clearFlag(db, id, kind, { ...m, type: "flag.cleared" }, mine[0], [...mine[1]])),
    ...setFlag(db, id, "devops", `reopened with a PR still open and no Builder left to try: ${list.join(", ")}: ${reason}`, { ...m, type: "flag.set" },
      "EXISTS (SELECT 1 FROM jobs WHERE id = ? AND wtoken = ? AND state = 'review')", [id, token]),
    auditRow(db, c, `reopened by ${c.caller.actor}: ${reason} (${list.join(", ")})`, "jobs", token),
  ]);
  if (upd.results.length === 0) {
    const r = (await db.prepare(`SELECT state, reopen_hold, ${APPROVED} AS approved, ${NOT_OPEN} AS settled, ${TAKEN_BY} AS other FROM jobs WHERE id = ?`).bind(open, open, id)
      .first<{ state: string; reopen_hold: string | null; approved: number; settled: string; other: string | null }>())!;
    throw badState(r.reopen_hold ? `the job is not reopened: ${r.reopen_hold}`
      : !r.approved ? "the job was never approved, or was rejected since"
      : r.settled !== "[]" ? `not open PRs of the job: ${(JSON.parse(r.settled) as string[]).join(", ")}`
      : r.other ? `job ${r.other} is open and has the PR or names this job`
      : `only a done job, or a review job this device holds, can be reopened (it is ${r.state})`);
  }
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

const AFTER_MERGE_STATES = ["approved", "building", "review"];

/** v3.101: the owner (a person, or the console in an owner turn) replaces the list of steps and Done-when items proven only after the merge. */
export async function setAfterMerge(c: Ctx): Promise<Response> {
  if (isDevice(c)) throw forbidden("only the owner, or the console in an owner turn, marks after-merge items");
  ownerTurnOnly(c, "marks after-merge items");
  const b = jsonBody(c);
  onlyKeys(b, ["items", "reason"]);
  const items = afterMergeKeys(b.items, "items");
  const reason = reqStr(b.reason, "reason", 2000);
  const id = c.params[0];
  await jobHead(c, id);
  const db = c.env.DB;
  const token = newToken();
  const m = meta(c, "job.after_merge");
  const [upd] = await db.batch([
    db.prepare(
      `UPDATE jobs SET after_merge = ?, updated_at = ?, wtoken = ?
       WHERE id = ? AND flow = 'v3' AND agent IS NOT 'local-builder' AND state IN (SELECT value FROM json_each(?)) RETURNING id`,
    ).bind(JSON.stringify(items), m.at, token, id, JSON.stringify(AFTER_MERGE_STATES)),
    db.prepare(
      `INSERT INTO events (at, actor, type, subject_id, data)
       SELECT ?, ?, ?, id, json_object('state', state, 'attempts', attempts, 'after_merge', json(after_merge), 'reason', ?) FROM jobs WHERE wtoken = ?`,
    ).bind(m.at, m.actor, m.type, reason, token),
    auditRow(db, c, `after-merge items set to ${items.join(", ") || "none"} by ${m.actor}: ${reason}`, "jobs", token),
  ]);
  if (upd.results.length === 0) throw badState(`only an ${AFTER_MERGE_STATES.join(", ")} job that merges a PR takes after-merge items`);
  return json(await oneJob(db, id));
}

/** SQL on `jobs`: the open after-merge items, sorted, as a JSON list. */
const OPEN_ITEMS = `(SELECT json_group_array(value ORDER BY value) FROM json_each(${AFTER_MERGE_OPEN}))`;

/**
 * v3.106: the owner (a person, or the console in an owner turn) ends a merged job whose open after-merge items will not
 * be met. They are kept in `not_met` and get no proof, so nothing reads them as proven.
 */
export async function closeUnmet(c: Ctx): Promise<Response> {
  if (isDevice(c)) throw forbidden("only the owner, or the console in an owner turn, ends a job with items not met");
  ownerTurnOnly(c, "ends a job with items not met");
  const b = jsonBody(c);
  onlyKeys(b, ["items", "reason", "follow_up"]);
  const items = afterMergeKeys(b.items, "items").sort();
  if (!items.length) throw badBody("items must name at least one after-merge item");
  const reason = reqStr(b.reason, "reason", 2000);
  const followUp = b.follow_up === undefined ? null : reqStr(b.follow_up, "follow_up", 200);
  const id = c.params[0];
  await jobHead(c, id);
  const db = c.env.DB;
  if (followUp === id || (followUp && !(await db.prepare("SELECT 1 FROM jobs WHERE id = ?").bind(followUp).first()))) {
    throw badBody("follow_up must be the id of another job");
  }
  const token = newToken();
  const m = meta(c, "job.done");
  const text = `not met: ${items.join(", ")}${followUp ? `; follow-up ${followUp}` : ""}: ${reason}`;
  const [upd] = await db.batch([
    db.prepare(
      `UPDATE jobs SET state = 'done', not_met = ?, note = ?, closed_at = ?, claimed_by = NULL, lease_expires_at = NULL, updated_at = ?, wtoken = ?
       WHERE id = ? AND flow = 'v3' AND agent IS NOT 'local-builder' AND state = 'review'
         AND (SELECT p.open = '[]' AND p.kept > 0 FROM (${jobPrs()}) p) AND ${OPEN_ITEMS} = ? RETURNING id`,
    ).bind(JSON.stringify({ items, reason, follow_up: followUp, by: m.actor, at: m.at }), `done; ${text}`, m.at, m.at, token, id, JSON.stringify(items)),
    eventFor(db, "jobs", token, m, JOB_DATA),
    ...closeQuestions(db, token, { ...m, type: "question.closed" }),
    auditRow(db, c, `ended as done by ${m.actor}, ${text}`, "jobs", token),
  ]);
  if (upd.results.length === 0) {
    const r = (await db.prepare(
      `SELECT flow = 'v3' AND agent IS NOT 'local-builder' AND state = 'review' AS fits, (SELECT p.open FROM (${jobPrs()}) p) AS prs,
         (SELECT p.kept FROM (${jobPrs()}) p) AS kept, ${OPEN_ITEMS} AS items FROM jobs WHERE id = ?`,
    ).bind(id).first<{ fits: number; prs: string; kept: number; items: string }>())!;
    const [prs, open] = [r.prs, r.items].map((v) => JSON.parse(v) as string[]);
    throw badState(!r.fits ? "only a review job that merges a PR is ended with items not met"
      : prs.length ? `not merged on the hub yet: ${prs.join(", ")}; merge each one, or drop it with a reason`
      : !r.kept ? "the job has no merged PR"
      : `items must be exactly the job's open after-merge items: ${open.join(", ") || "none is open"}`);
  }
  return json(await oneJob(db, id));
}
