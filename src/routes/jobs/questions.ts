import { iso } from "../../time";
import { eventFor, newToken } from "../../events";
import { HttpError, json, notFound } from "../../http";
import { jsonBody, type Ctx } from "../../router";
import { oneOf, onlyKeys, reqStr } from "../../validate";
import { lanePermission, loadSettings } from "../../settings";
import { FOR_PM, marked, OWNER_ONLY_PREFIXES } from "../../owner-path";
import { nextAsk } from "../branch-repairs";
import { wrongLane } from "../tasks";
import { activity, auditRow, badState, clearFlag, conciergeLog, deviceId, forbidden, isDevice, JOB_DATA, LEASE_MS, leaseOp, meta, noUnreadChat, oneJob, ownerOnPlan, PLAN_UNREAD, setFlag } from "./shared";

/** v3.23: states in which a lane device that does not hold the job may still ask (not the Qualifier's). */
const QUALIFIER_STATES = ["draft", "qualifying", "needs_answers"];

/** v3.117: how a Job-planner's two questions to the project manager start (opsctl/agents.py has the same two). */
const MANAGER_PREFIXES = ["Does not fit:", "More jobs:"];

interface Asked {
  job_id: string; text: string; audience: string; answered: number; lane: string; flow: string; state: string; drive: string;
  project_id: string | null; project_role: string | null;
}

/** v3.117: on a PLAN job of a managed project a lane device may answer these two for its project manager. MCP has no device id. */
async function forManager(c: Ctx, q: Asked): Promise<boolean> {
  if (!c.caller.deviceId || !isDevice(c) || q.drive !== "plan" || q.audience !== "owner" || q.state !== "needs_answers") return false;
  if (q.project_role !== "section" && q.project_role !== "change") return false;
  if (!MANAGER_PREFIXES.some((p) => q.text.startsWith(p))) return false;
  const project = await c.env.DB.prepare("SELECT mode FROM projects WHERE id = ?").bind(q.project_id).first<{ mode: string | null }>();
  return project?.mode === "managed";
}

export async function ask(c: Ctx): Promise<Response> {
  const b = jsonBody(c);
  onlyKeys(b, ["text", "audience"]);
  const text = reqStr(b.text, "text", 10_000);
  const audience = b.audience === undefined ? null : oneOf(b.audience, "audience", ["owner", "steven"] as const);
  // The lane console reports a `question.asked` to the owner; what waits for the project manager gets that event when it is raised.
  const asked = (aud: string) => meta(c, aud === "steven" && marked(text) ? "question.for_pm" : "question.asked");
  const [id] = c.params;
  const db = c.env.DB;
  const me = deviceId(c.caller);
  const row = await db.prepare("SELECT lane, flow, state, claimed_by FROM jobs WHERE id = ?")
    .bind(id).first<{ lane: string; flow: string; state: string; claimed_by: string | null }>();
  if (!row) throw notFound("no such job");
  if (c.caller.lane && row.lane !== c.caller.lane) throw wrongLane();
  const holder = row.claimed_by === me && (row.state === "building" || row.state === "review");
  if (row.flow === "v3" && !holder && !QUALIFIER_STATES.includes(row.state)) {
    // v3.23: any lane device (Devops) asks without touching the job's state, holder or lease.
    const aud = audience ?? "steven";
    const qtoken = newToken();
    await db.batch([
      db.prepare(`INSERT INTO questions (id, job_id, text, asked_at, wtoken, audience) SELECT ?, id, ?, ?, ?, ? FROM jobs WHERE id = ? AND state = ?`)
        .bind(crypto.randomUUID(), text, iso(c.now), qtoken, aud, id, row.state),
      eventFor(db, "questions", qtoken, asked(aud), "json_object('job_id', job_id)"),
      ...setFlag(db, id, aud === "steven" ? "question" : "helpmee", text, meta(c, "flag.set"),
        "EXISTS (SELECT 1 FROM questions WHERE wtoken = ?)", [qtoken]),
    ]);
    const q = await db.prepare("SELECT 1 FROM questions WHERE wtoken = ?").bind(qtoken).first();
    if (!q) throw badState(`the job is no longer ${row.state}`);
    return json(await oneJob(db, id));
  }
  if (row.state === "qualifying") await noUnreadChat(db, id);
  const fresh = iso(c.now + LEASE_MS);
  return leaseOp(c, "job.asked", (cur) => {
    const insert = (aud: string) => (token: string) => {
      const qtoken = newToken();
      return [
        db.prepare(`INSERT INTO questions (id, job_id, text, asked_at, wtoken, audience) SELECT ?, id, ?, ?, ?, ? FROM jobs WHERE id = ? AND wtoken = ?`)
          .bind(crypto.randomUUID(), text, iso(c.now), qtoken, aud, id, token),
        eventFor(db, "questions", qtoken, asked(aud), "json_object('job_id', job_id)"),
      ];
    };
    if (cur.flow !== "v3") {
      if (audience === "steven") throw new HttpError(422, "bad_body", "a v1 job asks the owner only");
      // Asking is the holder at work: start a fresh lease (a review job may hold a lease that already ran out).
      return { set: "state = 'questions', lease_expires_at = ?", binds: [fresh], extra: insert("owner") };
    }
    if (cur.state === "qualifying") {
      // v3.122: on a board with a project manager its questions go to the manager, marked, and wait like the owner's.
      if (audience === "steven" && !marked(text)) throw new HttpError(422, "bad_body", "a qualifying job asks the owner only");
      // v3.5: the Qualifier's run ends here; the last answer puts the job back in the queue.
      return { set: "state = 'needs_answers', lease_expires_at = NULL, claimed_by = NULL", binds: [], guard: `NOT ${PLAN_UNREAD}`, extra: insert(audience ?? "owner") };
    }
    if (cur.state === "building" || cur.state === "review") {
      // v3.5: a steven question raises the question flag; an owner question here is a HELPMEE.
      const aud = audience ?? "steven";
      return {
        set: "lease_expires_at = ?", binds: [fresh],
        extra: (token) => [...insert(aud)(token), ...setFlag(db, id, aud === "steven" ? "question" : "helpmee", text, meta(c, "flag.set"),
          "EXISTS (SELECT 1 FROM jobs WHERE id = ? AND wtoken = ?)", [id, token])],
      };
    }
    throw badState(`a ${cur.state} job cannot ask`);
  });
}

export async function answer(c: Ctx): Promise<Response> {
  const [qid] = c.params;
  const b = jsonBody(c);
  onlyKeys(b, ["answer"]);
  const text = reqStr(b.answer, "answer", 10_000);
  const db = c.env.DB;
  const q = await db.prepare("SELECT q.job_id, q.text, q.audience, q.answer IS NOT NULL AS answered, j.lane, j.flow, j.state, j.drive, j.project_id, j.project_role FROM questions q JOIN jobs j ON j.id = q.job_id WHERE q.id = ?")
    .bind(qid).first<Asked>();
  if (!q) throw notFound("no such question");
  // v3.5: a device (Steven) answers only steven questions of its own lane. For a v1 job the route stays person-only (404).
  // MCP answer_question runs as a person route under its lane (src/mcp.ts checks the lane); it has no device id.
  // v3.11: with device_answer_personal on, a personal-lane device also answers owner questions of personal jobs;
  // v3.13: likewise device_answer_work for a work-lane device and work jobs.
  // v3.17: with no setting, a lane device (BigBossSteven) answers a Qualifier question (owner audience, job needs_answers).
  // A HELPMEE (owner question of a building/review job) still needs the lane's switch. An owner question that is
  // already answered (the owner was first, and the job left needs_answers) is the usual 422, not a 403.
  let audit: string | null = null;
  if (c.caller.deviceId) {
    if (q.flow !== "v3") throw notFound();
    if (q.lane !== c.caller.lane) throw wrongLane();
    if (q.audience !== "steven") {
      if (!q.answered && OWNER_ONLY_PREFIXES.some((p) => q.text.startsWith(p))) throw forbidden("only the owner answers an art-direction question");
      const perm = c.caller.lane ? lanePermission(await loadSettings(db), c.caller.lane, "answer_owner") : null;
      if (perm?.on) audit = `answered owner question ${qid} as ${c.caller.actor} (setting ${perm.key})`;
      else if (q.state === "needs_answers" || q.answered) audit = `answered qualifier question ${qid} as ${c.caller.actor} (BigBossSteven, v3.17)`;
      else throw forbidden("only a person answers this owner question (a HELPMEE)");
    } else {
      const m = marked(q.text);
      if (m?.exact && !q.answered) throw forbidden("only the owner answers this: the project manager raises it (POST /questions/:id/raise)");
    }
  }
  // v3.16: any other caller with a lane (MCP, the lane console) answers only questions of its own lane.
  if (c.caller.lane && q.lane !== c.caller.lane) throw wrongLane();
  // v3.25: a Builder's steven question stays a device's to answer; anything else on a PLAN job is the owner's,
  // except a Job-planner's two questions to the project manager (v3.117).
  if (await forManager(c, q)) audit = `answered qualifier question ${qid} as ${c.caller.actor} (project manager, v3.117)`;
  else if (q.audience !== "steven" || c.caller.console) ownerOnPlan(c, q.drive, "answers for");
  const qtoken = newToken();
  const jtoken = newToken();
  const v3token = newToken();
  const at = iso(c.now);
  const answered = "EXISTS (SELECT 1 FROM questions WHERE id = ? AND wtoken = ?)";
  const [upd] = await db.batch([
    db.prepare("UPDATE questions SET answer = ?, answered_at = ?, answered_by = ?, wtoken = ? WHERE id = ? AND answer IS NULL RETURNING id")
      .bind(text, at, c.caller.actor, qtoken, qid),
    eventFor(db, "questions", qtoken, meta(c, "question.answered"), "json_object('job_id', job_id)"),
    // When this answer closed the last open question, a v1 job goes back to running.
    db.prepare(
      `UPDATE jobs SET state = 'running', updated_at = ?, wtoken = ?
       WHERE id = ? AND state = 'questions' AND ${answered}
         AND NOT EXISTS (SELECT 1 FROM questions WHERE job_id = ? AND answer IS NULL)`,
    ).bind(at, jtoken, q.job_id, qid, qtoken, q.job_id),
    eventFor(db, "jobs", jtoken, meta(c, "job.running"), JOB_DATA),
    // v3.5: the last open owner question of a needs_answers job puts it back in the queue for a Qualifier.
    db.prepare(
      `UPDATE jobs SET state = 'qualifying', claimed_by = NULL, lease_expires_at = NULL, updated_at = ?, wtoken = ?
       WHERE id = ? AND flow = 'v3' AND state = 'needs_answers' AND ${answered}
         AND NOT EXISTS (SELECT 1 FROM questions WHERE job_id = ? AND answer IS NULL AND (audience = 'owner' OR ${FOR_PM}))`,
    ).bind(at, v3token, q.job_id, qid, qtoken, q.job_id),
    eventFor(db, "jobs", v3token, meta(c, "job.qualifying"), JOB_DATA),
    // v3.5: the last open steven question clears the question flag; the last owner question of a build clears helpmee.
    ...clearFlag(db, q.job_id, "question", meta(c, "flag.cleared"),
      `EXISTS (SELECT 1 FROM questions WHERE id = ? AND wtoken = ? AND audience = 'steven')
       AND NOT EXISTS (SELECT 1 FROM questions WHERE job_id = ? AND answer IS NULL AND audience = 'steven')`, [qid, qtoken, q.job_id]),
    ...clearFlag(db, q.job_id, "helpmee", meta(c, "flag.cleared"),
      `EXISTS (SELECT 1 FROM questions WHERE id = ? AND wtoken = ? AND audience = 'owner')
       AND EXISTS (SELECT 1 FROM jobs WHERE id = ? AND state NOT IN ('draft', 'qualifying', 'needs_answers'))
       AND NOT EXISTS (SELECT 1 FROM questions WHERE job_id = ? AND answer IS NULL AND audience = 'owner')`, [qid, qtoken, q.job_id, q.job_id]),
    ...(q.audience === "steven" ? [] : await nextAsk(db, q.job_id, meta(c, "flag.set"), null)),
    // v3.7: a device answer is activity on the job.
    db.prepare(`UPDATE jobs SET last_activity_at = ? WHERE id = ? AND ? IS NOT NULL AND ${answered}`).bind(activity(c), q.job_id, activity(c), qid, qtoken),
    // v3.11: a device answer to an owner question leaves an audit row, only when the answer was written.
    ...(audit ? [auditRow(db, c, audit, "questions", qtoken)] : []),
    ...conciergeLog(db, c, "questions", qtoken),
  ]);
  if (upd.results.length === 0) throw new HttpError(422, "bad_body", "the question is already answered");
  return json(await oneJob(db, q.job_id));
}

/**
 * v3.122: the project manager hands a question marked for it to the owner, with its note. The same row becomes an owner
 * question, so the asking agent gets the owner's own answer; from then on the rules of owner questions hold.
 */
export async function raise(c: Ctx): Promise<Response> {
  const [qid] = c.params;
  const b = jsonBody(c);
  onlyKeys(b, ["note"]);
  const note = reqStr(b.note, "note", 4000);
  const db = c.env.DB;
  const q = await db.prepare("SELECT q.job_id, q.text, q.audience, q.answer IS NOT NULL AS answered, j.lane, j.flow, j.state, j.drive, j.project_id, j.project_role FROM questions q JOIN jobs j ON j.id = q.job_id WHERE q.id = ?")
    .bind(qid).first<Asked>();
  if (!q || q.flow !== "v3") throw notFound("no such question");
  if (q.lane !== c.caller.lane) throw wrongLane();
  const m = marked(q.text);
  if (q.audience !== "steven" || q.answered || !m) throw badState("not an open question for the project manager");
  // A system notice keeps its own first words: the device and the site know a limit by them.
  const said = note.startsWith("PM limit:") ? note : `PM: ${note}`;
  const token = newToken();
  const mine = "EXISTS (SELECT 1 FROM questions WHERE id = ? AND wtoken = ?)";
  const planning = `state IN ('${QUALIFIER_STATES.join("', '")}')`;
  const [upd] = await db.batch([
    db.prepare(
      `UPDATE questions SET audience = 'owner', text = ?, wtoken = ? WHERE id = ? AND answer IS NULL AND audience = 'steven'
         AND (EXISTS (SELECT 1 FROM jobs WHERE id = ? AND ${planning}) OR NOT EXISTS (SELECT 1 FROM job_flags WHERE job_id = ? AND kind = 'helpmee' AND cleared_at IS NULL)) RETURNING id`,
    ).bind(m.exact ? m.text : `${m.text}\n\n${said}`, token, qid, q.job_id, q.job_id),
    eventFor(db, "questions", token, meta(c, "question.asked"), "json_object('job_id', job_id)"),
    ...clearFlag(db, q.job_id, "question", meta(c, "flag.cleared"),
      `${mine} AND NOT EXISTS (SELECT 1 FROM questions WHERE job_id = ? AND answer IS NULL AND audience = 'steven')`, [qid, token, q.job_id]),
    ...setFlag(db, q.job_id, "helpmee", `${said}\n\n${m.text}`, meta(c, "flag.set"),
      `${mine} AND NOT EXISTS (SELECT 1 FROM jobs WHERE id = ? AND ${planning})`, [qid, token, q.job_id]),
    auditRow(db, c, `raised to the owner: ${said}`, "questions", token),
  ]);
  if (!upd.results.length) throw badState("another HELPMEE of this job waits for the owner, or the question was just answered");
  return json(await oneJob(db, q.job_id));
}
