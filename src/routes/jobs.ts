import { iso } from "../time";
import type { Caller } from "../auth";
import { eventFor, newToken, type EventMeta } from "../events";
import { HttpError, json, notFound } from "../http";
import { jsonBody, type Ctx, type Route } from "../router";
import { LANES, oneOf, onlyKeys, reqStr, str } from "../validate";
import { usagePaused } from "./settings";
import { wrongLane } from "./tasks";

export const LEASE_MS = 10 * 60 * 1000;
/** A job whose attempts reach this goes to dead instead of back to ready. */
export const MAX_ATTEMPTS = 3;

const V1_COLS = ["id", "lane", "repo", "path", "title", "prompt", "idempotency_key", "state", "lease_expires_at", "attempts", "pr_url", "note"] as const;
/** Contract v3.2: carried by v3 jobs only, so v1 jobs keep exactly the v1 shape. */
const V3_COLS = ["flow", "handoff", "brief", "agent", "tier", "reasoning", "decision_note", "session_ref", "branch", "last_activity_at"] as const;
const JOB_COLS = [...V1_COLS, ...V3_COLS].join(", ");
const Q_COLS = "id, job_id, text, answer, asked_at, answered_at, audience, answered_by";
/** Event data for a job change. */
export const JOB_DATA = "json_object('state', state, 'attempts', attempts)";
/** Job states in which the holder works under a lease (v1 and v3). */
const RUNNING = "('claimed', 'questions', 'running', 'building')";

type JobRow = Record<(typeof V1_COLS)[number] | (typeof V3_COLS)[number], unknown> & { id: string; lane: string; flow: string; state: string };
interface QuestionRow { id: string; job_id: string; text: string; answer: string | null; asked_at: string; answered_at: string | null; audience: string; answered_by: string | null }

const leaseLost = () => new HttpError(409, "lease_lost", "this device does not hold a live lease on the job");
const badState = (detail: string) => new HttpError(409, "bad_state", detail);
const meta = (c: Ctx, type: string): EventMeta => ({ at: iso(c.now), actor: c.caller.actor, type });
/** Contract v3.7: device writes on a job set last_activity_at (bound value; null keeps the old one). */
const activity = (c: Ctx) => (c.caller.kind === "device" ? iso(c.now) : null);

/** The JSON of a job: the v1 shape for v1 jobs, plus the v3 fields, flags and progress for v3 jobs. */
function shape(r: JobRow, qs: QuestionRow[]) {
  const v1 = Object.fromEntries(V1_COLS.map((k) => [k, r[k]]));
  if (r.flow !== "v3") return { ...v1, questions: qs.map(({ audience: _a, answered_by: _b, ...q }) => q) };
  return { ...v1, ...Object.fromEntries(V3_COLS.map((k) => [k, r[k]])), questions: qs };
}

/** Jobs with their questions (oldest question first), in the order given. */
async function withQuestions(db: D1Database, rows: JobRow[]) {
  if (rows.length === 0) return [];
  const byJob = new Map<string, QuestionRow[]>(rows.map((r) => [r.id, []]));
  const { results } = await db
    .prepare(`SELECT ${Q_COLS} FROM questions WHERE job_id IN (SELECT value FROM json_each(?)) ORDER BY asked_at, rowid`)
    .bind(JSON.stringify(rows.map((r) => r.id)))
    .all<QuestionRow>();
  for (const q of results) byJob.get(q.job_id)!.push(q);
  return rows.map((r) => shape(r, byJob.get(r.id)!));
}

/** Text that closes a question left open when its job leaves the run (failed, completed or lease expired). */
export const CLOSED_ANSWER = "(closed: the job left this run unanswered)";

/**
 * Statements that close the open questions of the job rows carrying `jobToken`, one event each, so a job
 * back in the queue starts its next run with no open question. Run in the same batch after the job update.
 * A v3 job keeps its open questions on a retry (v3.3): only done and dead close them.
 */
export function closeQuestions(db: D1Database, jobToken: string, m: EventMeta): D1PreparedStatement[] {
  const qtoken = newToken();
  return [
    db.prepare(
      `UPDATE questions SET answer = ?, answered_at = ?, answered_by = ?, wtoken = ?
       WHERE answer IS NULL AND job_id IN (SELECT id FROM jobs WHERE wtoken = ? AND (flow = 'v1' OR state IN ('done', 'dead')))`,
    ).bind(CLOSED_ANSWER, m.at, m.actor, qtoken, jobToken),
    eventFor(db, "questions", qtoken, m, "json_object('job_id', job_id)"),
  ];
}

export async function oneJob(db: D1Database, id: string) {
  const row = await db.prepare(`SELECT ${JOB_COLS} FROM jobs WHERE id = ?`).bind(id).first<JobRow>();
  if (!row) throw notFound("no such job");
  return (await withQuestions(db, [row]))[0];
}

/** The job's lane, flow and state; 404 when unknown, 403 when a device of the other lane asks. */
export async function jobHead(c: Ctx, id: string): Promise<{ lane: string; flow: string; state: string }> {
  const cur = await c.env.DB.prepare("SELECT lane, flow, state FROM jobs WHERE id = ?").bind(id).first<{ lane: string; flow: string; state: string }>();
  if (!cur) throw notFound("no such job");
  if (c.caller.lane && cur.lane !== c.caller.lane) throw wrongLane();
  return cur;
}

async function create(c: Ctx): Promise<Response> {
  const b = jsonBody(c);
  onlyKeys(b, ["lane", "repo", "path", "title", "prompt", "idempotency_key", "flow"]);
  const flow = b.flow === undefined ? "v1" : oneOf(b.flow, "flow", ["v1", "v3"] as const);
  const j = {
    lane: oneOf(b.lane, "lane", LANES),
    repo: reqStr(b.repo, "repo", 500),
    path: reqStr(b.path, "path", 1000),
    title: reqStr(b.title, "title", 1000),
    prompt: reqStr(b.prompt, "prompt", 100_000),
    idempotency_key: reqStr(b.idempotency_key, "idempotency_key", 500),
  };
  // v3.1: a device creates only v3 drafts, in its own lane (a person still approves before anything builds).
  if (c.caller.kind === "device") {
    if (flow !== "v3") throw notFound("a device creates only flow v3 jobs");
    if (j.lane !== c.caller.lane) throw wrongLane();
  }
  const db = c.env.DB;
  const at = iso(c.now);
  const token = newToken();
  const [, , sel] = await db.batch([
    db.prepare(
      `INSERT INTO jobs (id, lane, repo, path, title, prompt, idempotency_key, state, attempts, created_at, updated_at, wtoken, flow, last_activity_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?) ON CONFLICT (idempotency_key) DO NOTHING`,
    ).bind(crypto.randomUUID(), j.lane, j.repo, j.path, j.title, j.prompt, j.idempotency_key, flow === "v3" ? "draft" : "ready", at, at, token, flow, activity(c)),
    eventFor(db, "jobs", token, meta(c, "job.created"), JOB_DATA),
    db.prepare(`SELECT ${JOB_COLS}, wtoken FROM jobs WHERE idempotency_key = ?`).bind(j.idempotency_key),
  ]);
  const { wtoken, ...row } = (sel.results as (JobRow & { wtoken: string })[])[0];
  if (c.caller.lane && row.lane !== c.caller.lane) throw wrongLane();
  return json((await withQuestions(db, [row as JobRow]))[0], wtoken === token ? 201 : 200);
}

async function list(c: Ctx): Promise<Response> {
  onlyKeys(Object.fromEntries(c.url.searchParams), []);
  const lane = c.caller.lane;
  const { results } = await c.env.DB
    .prepare(`SELECT ${JOB_COLS} FROM jobs WHERE ?1 IS NULL OR lane = ?1 ORDER BY created_at, id LIMIT 1000`)
    .bind(lane)
    .all<JobRow>();
  return json(await withQuestions(c.env.DB, results));
}

/** Runs one guarded state change on job `id`: `set` applies only while the job is in `from`; 409 bad_state otherwise. */
async function transition(c: Ctx, id: string, from: string, set: string, binds: unknown[], type: string): Promise<Response> {
  const cur = await jobHead(c, id);
  if (cur.flow !== "v3" || cur.state !== from) throw badState(`the job is ${cur.state}, not ${from}`);
  const db = c.env.DB;
  const token = newToken();
  const now = iso(c.now);
  const [upd] = await db.batch([
    db.prepare(
      `UPDATE jobs SET ${set}, updated_at = ?, wtoken = ?, last_activity_at = COALESCE(?, last_activity_at)
       WHERE id = ? AND flow = 'v3' AND state = ? RETURNING id`,
    ).bind(...binds, now, token, activity(c), id, from),
    eventFor(db, "jobs", token, meta(c, type), JOB_DATA),
  ]);
  if (upd.results.length === 0) throw badState(`the job is no longer ${from}`);
  return json(await oneJob(db, id));
}

const submit = (c: Ctx) => {
  onlyKeys(jsonBody(c), []);
  return transition(c, c.params[0], "draft", "state = 'qualifying'", [], "job.submitted");
};

function approve(c: Ctx): Promise<Response> {
  const b = jsonBody(c);
  onlyKeys(b, ["note"]);
  const note = str(b.note, "note", { optional: true, max: 10_000 }) ?? null;
  // v3.4: approval starts a new stage, so the attempts count starts again.
  return transition(c, c.params[0], "awaiting_approval", "state = 'approved', attempts = 0, decision_note = ?", [note], "job.approved");
}

function reject(c: Ctx): Promise<Response> {
  const b = jsonBody(c);
  onlyKeys(b, ["note"]);
  const note = reqStr(b.note, "note", 10_000);
  return transition(c, c.params[0], "awaiting_approval", "state = 'qualifying', claimed_by = NULL, lease_expires_at = NULL, decision_note = ?", [note], "job.rejected");
}

const STAGES = ["qualifying", "approved"] as const;

async function claim(c: Ctx): Promise<Response> {
  // The v1 claim ignored its body; only an object with a stage picks a v3 stage (v3.3).
  let b: unknown = null;
  try { b = c.body ? JSON.parse(c.body) : null; } catch { /* v1: the body is ignored */ }
  const given = b && typeof b === "object" && !Array.isArray(b) ? (b as Record<string, unknown>).stage : undefined;
  const stage = given === undefined ? null : oneOf(given, "stage", STAGES);
  const db = c.env.DB;
  // v2.6: coding jobs pause while the lane is near its usage limit.
  if (await usagePaused(db, c.caller.lane!, c.now)) return new Response(null, { status: 204 });
  const token = newToken();
  // v3.3: no stage is the v1 claim (ready jobs only); qualifying keeps its state; approved moves to building.
  // A held qualifying job has a holder; one-job-per-repo-and-path applies to the claims that start work.
  const from = stage ?? "ready";
  const to = stage === "qualifying" ? "qualifying" : stage === "approved" ? "building" : "claimed";
  const pick = stage === "qualifying"
    ? "j.state = 'qualifying' AND j.claimed_by IS NULL"
    : `j.state = '${from}' AND NOT EXISTS (SELECT 1 FROM jobs r WHERE r.repo = j.repo AND r.path = j.path AND r.state IN ${RUNNING})`;
  const [upd] = await db.batch([
    // One statement: SQLite runs it atomically and D1 serialises writes, so two devices never get the same job.
    db.prepare(
      `UPDATE jobs SET state = ?6, claimed_by = ?1, lease_expires_at = ?2, updated_at = ?3, wtoken = ?4, last_activity_at = ?3
       WHERE id = (SELECT id FROM jobs j WHERE ${pick} AND j.lane = ?5 ORDER BY j.created_at, j.id LIMIT 1)
         AND state = ?7 ${stage === "qualifying" ? "AND claimed_by IS NULL" : ""}
       RETURNING id`,
    ).bind(deviceId(c.caller), iso(c.now + LEASE_MS), iso(c.now), token, c.caller.lane, to, from),
    eventFor(db, "jobs", token, meta(c, "job.claimed"), JOB_DATA),
  ]);
  const got = (upd.results as { id: string }[])[0];
  if (!got) return new Response(null, { status: 204 });
  return json(await oneJob(db, got.id));
}

function deviceId(caller: Caller): string {
  if (!caller.deviceId) throw notFound();
  return caller.deviceId;
}

interface Head { lane: string; flow: string; state: string }
interface LeaseChange { set: string; binds: unknown[]; extra?: (token: string) => D1PreparedStatement[] }

/**
 * Runs a lease operation on job `id` for the calling device. `plan` sees the job's flow and state and returns the
 * SQL SET list (bound to `binds`) and `extra` statements that run in the same batch after the job update and only
 * act when the job row carries the token. The job must be held by this device: claimed, questions, running,
 * qualifying or building under a live lease, or review (outside the lease timer, so only the holder is checked),
 * and still in the state `plan` saw.
 */
async function leaseOp(c: Ctx, type: string, plan: (cur: Head) => LeaseChange): Promise<Response> {
  const [id] = c.params;
  const db = c.env.DB;
  const cur = await jobHead(c, id);
  const p = plan(cur);
  const token = newToken();
  const now = iso(c.now);
  const [upd] = await db.batch([
    db.prepare(
      `UPDATE jobs SET ${p.set}, updated_at = ?, wtoken = ?, last_activity_at = ?
       WHERE id = ? AND claimed_by = ? AND state = ? AND state IN ('claimed', 'questions', 'running', 'qualifying', 'building', 'review')
         AND (state = 'review' OR lease_expires_at > ?)
       RETURNING id`,
    ).bind(...p.binds, now, token, now, id, deviceId(c.caller), cur.state, now),
    eventFor(db, "jobs", token, meta(c, type), JOB_DATA),
    ...(p.extra?.(token) ?? []),
  ]);
  if (upd.results.length === 0) throw leaseLost();
  return json(await oneJob(db, id));
}

const renew = (c: Ctx) => leaseOp(c, "job.renewed", () => ({ set: "lease_expires_at = ?", binds: [iso(c.now + LEASE_MS)] }));

function ask(c: Ctx): Promise<Response> {
  const b = jsonBody(c);
  onlyKeys(b, ["text", "audience"]);
  const text = reqStr(b.text, "text", 10_000);
  const audience = b.audience === undefined ? null : oneOf(b.audience, "audience", ["owner", "steven"] as const);
  const [id] = c.params;
  const db = c.env.DB;
  const fresh = iso(c.now + LEASE_MS);
  return leaseOp(c, "job.asked", (cur) => {
    const insert = (aud: string) => (token: string) => {
      const qtoken = newToken();
      return [
        db.prepare(`INSERT INTO questions (id, job_id, text, asked_at, wtoken, audience) SELECT ?, id, ?, ?, ?, ? FROM jobs WHERE id = ? AND wtoken = ?`)
          .bind(crypto.randomUUID(), text, iso(c.now), qtoken, aud, id, token),
        eventFor(db, "questions", qtoken, meta(c, "question.asked"), "json_object('job_id', job_id)"),
      ];
    };
    if (cur.flow !== "v3") {
      if (audience === "steven") throw new HttpError(422, "bad_body", "a v1 job asks the owner only");
      // Asking is the holder at work: start a fresh lease (a review job may hold a lease that already ran out).
      return { set: "state = 'questions', lease_expires_at = ?", binds: [fresh], extra: insert("owner") };
    }
    if (cur.state === "qualifying") {
      if (audience === "steven") throw new HttpError(422, "bad_body", "a qualifying job asks the owner only");
      // v3.5: the Qualifier's run ends here; the last answer puts the job back in the queue.
      return { set: "state = 'needs_answers', lease_expires_at = NULL, claimed_by = NULL", binds: [], extra: insert("owner") };
    }
    throw badState(`a ${cur.state} job cannot ask`);
  });
}

function report(c: Ctx): Promise<Response> {
  const b = jsonBody(c);
  onlyKeys(b, ["note", "state", "pr_url"]);
  const note = reqStr(b.note, "note", 10_000);
  // v2: report may set pr_url, so a job in review can be matched when its PR merges.
  const pr = str(b.pr_url, "pr_url", { optional: true, nullable: true, max: 2000 });
  const state = b.state === undefined ? null : oneOf(b.state, "state", ["running", "review"] as const);
  const prSet = "pr_url = CASE WHEN ? THEN ? ELSE pr_url END";
  const prBinds = [pr !== undefined ? 1 : 0, pr ?? null];
  const fresh = iso(c.now + LEASE_MS);
  return leaseOp(c, "job.reported", (cur) => {
    if (cur.flow === "v3") {
      // v3.3: running means building; only a building or review job changes state by report.
      const to = state === "running" ? "building" : state;
      if (to && cur.state !== "building" && cur.state !== "review") throw badState(`a ${cur.state} job cannot report a state`);
      return {
        set: ["note = ?", prSet, "state = COALESCE(?, state)", "lease_expires_at = CASE WHEN state = 'review' AND ? = 'building' THEN ? ELSE lease_expires_at END"].join(", "),
        binds: [note, ...prBinds, to, to, fresh],
      };
    }
    // A job with an open question stays in questions (an answer moves it on). Leaving review starts a fresh lease,
    // since the timer does not watch review jobs. SET reads the old row values.
    const sets = [
      "note = ?",
      prSet,
      "state = CASE WHEN ? IS NOT NULL AND NOT EXISTS (SELECT 1 FROM questions WHERE job_id = jobs.id AND answer IS NULL) THEN ? ELSE state END",
      "lease_expires_at = CASE WHEN state = 'review' AND ? = 'running' THEN ? ELSE lease_expires_at END",
    ];
    return { set: sets.join(", "), binds: [note, ...prBinds, state, state, state, fresh] };
  });
}

function complete(c: Ctx): Promise<Response> {
  const b = jsonBody(c);
  onlyKeys(b, ["result", "pr_url", "note"]);
  const result = oneOf(b.result, "result", ["done", "failed"] as const);
  const pr = str(b.pr_url, "pr_url", { optional: true, nullable: true, max: 2000 });
  const note = str(b.note, "note", { optional: true, nullable: true, max: 10_000 });
  return leaseOp(c, result === "done" ? "job.done" : "job.failed", (cur) => {
    // Fields not given keep their value.
    const sets = ["pr_url = CASE WHEN ? THEN ? ELSE pr_url END", "note = CASE WHEN ? THEN ? ELSE note END", "lease_expires_at = NULL"];
    const binds: unknown[] = [pr !== undefined ? 1 : 0, pr ?? null, note !== undefined ? 1 : 0, note ?? null];
    if (result === "done") sets.push("state = 'done'");
    else {
      // v1 retries from ready; v3 retries its stage (v3.3).
      const retry = cur.flow !== "v3" ? "ready" : cur.state === "qualifying" ? "qualifying" : "approved";
      sets.push("attempts = attempts + 1", "state = CASE WHEN attempts + 1 >= ? THEN 'dead' ELSE ? END", "claimed_by = NULL");
      binds.push(MAX_ATTEMPTS, retry);
    }
    return { set: sets.join(", "), binds, extra: (token) => closeQuestions(c.env.DB, token, meta(c, "question.closed")) };
  });
}

function qualify(c: Ctx): Promise<Response> {
  const b = jsonBody(c);
  onlyKeys(b, ["handoff", "brief", "agent", "tier", "reasoning"]);
  const handoff = reqStr(b.handoff, "handoff", 100_000);
  const brief = reqStr(b.brief, "brief", 2000);
  const agent = reqStr(b.agent, "agent", 100);
  const tier = oneOf(b.tier, "tier", ["opus", "sonnet"] as const);
  const reasoning = reqStr(b.reasoning, "reasoning", 500);
  if (/[\r\n]/.test(reasoning)) throw new HttpError(422, "bad_body", "reasoning must be one line");
  return (async () => {
    // v3.4: never while an owner question is open.
    const open = await c.env.DB.prepare("SELECT 1 FROM questions WHERE job_id = ? AND answer IS NULL AND audience = 'owner' LIMIT 1").bind(c.params[0]).first();
    if (open) throw badState("an owner question is still open");
    return leaseOp(c, "job.qualified", (cur) => {
      if (cur.flow !== "v3" || cur.state !== "qualifying") throw badState(`a ${cur.state} job cannot be qualified`);
      return {
        set: "handoff = ?, brief = ?, agent = ?, tier = ?, reasoning = ?, state = 'awaiting_approval', lease_expires_at = NULL, claimed_by = NULL",
        binds: [handoff, brief, agent, tier, reasoning],
      };
    });
  })();
}

async function answer(c: Ctx): Promise<Response> {
  const [qid] = c.params;
  const b = jsonBody(c);
  onlyKeys(b, ["answer"]);
  const text = reqStr(b.answer, "answer", 10_000);
  const db = c.env.DB;
  const q = await db.prepare("SELECT job_id FROM questions WHERE id = ?").bind(qid).first<{ job_id: string }>();
  if (!q) throw notFound("no such question");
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
         AND NOT EXISTS (SELECT 1 FROM questions WHERE job_id = ? AND answer IS NULL AND audience = 'owner')`,
    ).bind(at, v3token, q.job_id, qid, qtoken, q.job_id),
    eventFor(db, "jobs", v3token, meta(c, "job.qualifying"), JOB_DATA),
  ]);
  if (upd.results.length === 0) throw new HttpError(422, "bad_body", "the question is already answered");
  return json(await oneJob(db, q.job_id));
}

export const jobRoutes: Route[] = [
  { method: "POST", pattern: /^\/jobs$/, bases: ["device", "person"], handler: create },
  { method: "GET", pattern: /^\/jobs$/, bases: ["device", "person"], handler: list },
  { method: "POST", pattern: /^\/jobs\/([^/]+)\/submit$/, bases: ["device", "person"], handler: submit },
  { method: "POST", pattern: /^\/jobs\/([^/]+)\/approve$/, bases: ["person"], handler: approve },
  { method: "POST", pattern: /^\/jobs\/([^/]+)\/reject$/, bases: ["person"], handler: reject },
  { method: "POST", pattern: /^\/queue\/claim$/, bases: ["device"], handler: claim },
  { method: "POST", pattern: /^\/queue\/([^/]+)\/renew$/, bases: ["device"], handler: renew },
  { method: "POST", pattern: /^\/queue\/([^/]+)\/ask$/, bases: ["device"], handler: ask },
  { method: "POST", pattern: /^\/queue\/([^/]+)\/report$/, bases: ["device"], handler: report },
  { method: "POST", pattern: /^\/queue\/([^/]+)\/complete$/, bases: ["device"], handler: complete },
  { method: "POST", pattern: /^\/queue\/([^/]+)\/qualify$/, bases: ["device"], handler: qualify },
  { method: "POST", pattern: /^\/questions\/([^/]+)\/answer$/, bases: ["person"], handler: answer },
];
