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

const JOB_COLS = "id, lane, repo, path, title, prompt, idempotency_key, state, lease_expires_at, attempts, pr_url, note";
const Q_COLS = "id, job_id, text, answer, asked_at, answered_at";
/** Event data for a job change. */
export const JOB_DATA = "json_object('state', state, 'attempts', attempts)";

interface JobRow { id: string; lane: string; repo: string; path: string; title: string; prompt: string; idempotency_key: string; state: string; lease_expires_at: string | null; attempts: number; pr_url: string | null; note: string | null }
interface QuestionRow { id: string; job_id: string; text: string; answer: string | null; asked_at: string; answered_at: string | null }

const leaseLost = () => new HttpError(409, "lease_lost", "this device does not hold a live lease on the job");
const iso = (ms: number) => new Date(ms).toISOString();
const meta = (c: Ctx, type: string): EventMeta => ({ at: iso(c.now), actor: c.caller.actor, type });

/** Jobs with their questions (oldest question first), in the order given. */
async function withQuestions(db: D1Database, rows: JobRow[]) {
  if (rows.length === 0) return [];
  const byJob = new Map<string, QuestionRow[]>(rows.map((r) => [r.id, []]));
  const { results } = await db
    .prepare(`SELECT ${Q_COLS} FROM questions WHERE job_id IN (SELECT value FROM json_each(?)) ORDER BY asked_at, rowid`)
    .bind(JSON.stringify(rows.map((r) => r.id)))
    .all<QuestionRow>();
  for (const q of results) byJob.get(q.job_id)!.push(q);
  return rows.map((r) => ({ ...r, questions: byJob.get(r.id)! }));
}

/** Text that closes a question left open when its job leaves the run (failed, completed or lease expired). */
export const CLOSED_ANSWER = "(closed: the job left this run unanswered)";

/**
 * Statements that close the open questions of the job rows carrying `jobToken`, one event each, so a job
 * back in the queue starts its next run with no open question. Run in the same batch after the job update.
 */
export function closeQuestions(db: D1Database, jobToken: string, m: EventMeta): D1PreparedStatement[] {
  const qtoken = newToken();
  return [
    db.prepare(
      `UPDATE questions SET answer = ?, answered_at = ?, wtoken = ?
       WHERE answer IS NULL AND job_id IN (SELECT id FROM jobs WHERE wtoken = ?)`,
    ).bind(CLOSED_ANSWER, m.at, qtoken, jobToken),
    eventFor(db, "questions", qtoken, m, "json_object('job_id', job_id)"),
  ];
}

async function oneJob(db: D1Database, id: string) {
  const row = await db.prepare(`SELECT ${JOB_COLS} FROM jobs WHERE id = ?`).bind(id).first<JobRow>();
  if (!row) throw notFound("no such job");
  return (await withQuestions(db, [row]))[0];
}

async function create(c: Ctx): Promise<Response> {
  const b = jsonBody(c);
  onlyKeys(b, ["lane", "repo", "path", "title", "prompt", "idempotency_key"]);
  const j = {
    lane: oneOf(b.lane, "lane", LANES),
    repo: reqStr(b.repo, "repo", 500),
    path: reqStr(b.path, "path", 1000),
    title: reqStr(b.title, "title", 1000),
    prompt: reqStr(b.prompt, "prompt", 100_000),
    idempotency_key: reqStr(b.idempotency_key, "idempotency_key", 500),
  };
  const db = c.env.DB;
  const at = iso(c.now);
  const token = newToken();
  const [, , sel] = await db.batch([
    db.prepare(
      `INSERT INTO jobs (id, lane, repo, path, title, prompt, idempotency_key, state, attempts, created_at, updated_at, wtoken)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'ready', 0, ?, ?, ?) ON CONFLICT (idempotency_key) DO NOTHING`,
    ).bind(crypto.randomUUID(), j.lane, j.repo, j.path, j.title, j.prompt, j.idempotency_key, at, at, token),
    eventFor(db, "jobs", token, meta(c, "job.created"), JOB_DATA),
    db.prepare(`SELECT ${JOB_COLS}, wtoken FROM jobs WHERE idempotency_key = ?`).bind(j.idempotency_key),
  ]);
  const { wtoken, ...row } = (sel.results as (JobRow & { wtoken: string })[])[0];
  return json((await withQuestions(db, [row]))[0], wtoken === token ? 201 : 200);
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

async function claim(c: Ctx): Promise<Response> {
  const db = c.env.DB;
  // v2.6: coding jobs pause while the lane is near its usage limit.
  if (await usagePaused(db, c.caller.lane!, c.now)) return new Response(null, { status: 204 });
  const token = newToken();
  const [upd] = await db.batch([
    // One statement: SQLite runs it atomically and D1 serialises writes, so two devices never get the same job.
    db.prepare(
      `UPDATE jobs SET state = 'claimed', claimed_by = ?1, lease_expires_at = ?2, updated_at = ?3, wtoken = ?4
       WHERE id = (SELECT id FROM jobs j WHERE j.state = 'ready' AND j.lane = ?5
                     AND NOT EXISTS (SELECT 1 FROM jobs r WHERE r.repo = j.repo AND r.path = j.path AND r.state IN ('claimed', 'questions', 'running'))
                   ORDER BY j.created_at, j.id LIMIT 1)
         AND state = 'ready'
       RETURNING id`,
    ).bind(deviceId(c.caller), iso(c.now + LEASE_MS), iso(c.now), token, c.caller.lane),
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

/**
 * Runs a lease operation on job `id` for the calling device. `set` is the SQL SET list (bound to `binds`);
 * `extra` runs in the same batch after the job update and only acts when the job row carries `token`.
 * The job must be held by this device: state claimed, questions, running or review, and a live lease
 * (review jobs are outside the lease timer, so only the holder is checked there).
 */
async function leaseOp(c: Ctx, type: string, set: string, binds: unknown[], extra: (token: string) => D1PreparedStatement[] = () => []): Promise<Response> {
  const [id] = c.params;
  const db = c.env.DB;
  const cur = await db.prepare("SELECT lane FROM jobs WHERE id = ?").bind(id).first<{ lane: string }>();
  if (!cur) throw notFound("no such job");
  if (cur.lane !== c.caller.lane) throw wrongLane();
  const token = newToken();
  const now = iso(c.now);
  const [upd] = await db.batch([
    db.prepare(
      `UPDATE jobs SET ${set}, updated_at = ?, wtoken = ?
       WHERE id = ? AND claimed_by = ? AND state IN ('claimed', 'questions', 'running', 'review')
         AND (state = 'review' OR lease_expires_at > ?)
       RETURNING id`,
    ).bind(...binds, now, token, id, deviceId(c.caller), now),
    eventFor(db, "jobs", token, meta(c, type), JOB_DATA),
    ...extra(token),
  ]);
  if (upd.results.length === 0) throw leaseLost();
  return json(await oneJob(db, id));
}

const renew = (c: Ctx) => leaseOp(c, "job.renewed", "lease_expires_at = ?", [iso(c.now + LEASE_MS)]);

function ask(c: Ctx): Promise<Response> {
  const b = jsonBody(c);
  onlyKeys(b, ["text"]);
  const text = reqStr(b.text, "text", 10_000);
  const [id] = c.params;
  const db = c.env.DB;
  // Asking is the holder at work: start a fresh lease (a review job may hold a lease that already ran out).
  return leaseOp(c, "job.asked", "state = 'questions', lease_expires_at = ?", [iso(c.now + LEASE_MS)], (token) => {
    const qtoken = newToken();
    return [
      db.prepare(`INSERT INTO questions (id, job_id, text, asked_at, wtoken) SELECT ?, id, ?, ?, ? FROM jobs WHERE id = ? AND wtoken = ?`)
        .bind(crypto.randomUUID(), text, iso(c.now), qtoken, id, token),
      eventFor(db, "questions", qtoken, meta(c, "question.asked"), "json_object('job_id', job_id)"),
    ];
  });
}

function report(c: Ctx): Promise<Response> {
  const b = jsonBody(c);
  onlyKeys(b, ["note", "state", "pr_url"]);
  const note = reqStr(b.note, "note", 10_000);
  // v2: report may set pr_url, so a job in review can be matched when its PR merges.
  const pr = str(b.pr_url, "pr_url", { optional: true, nullable: true, max: 2000 });
  const state = b.state === undefined ? null : oneOf(b.state, "state", ["running", "review"] as const);
  // A job with an open question stays in questions (an answer moves it on). Leaving review starts a fresh lease,
  // since the timer does not watch review jobs. SET reads the old row values.
  const sets = [
    "note = ?",
    "pr_url = CASE WHEN ? THEN ? ELSE pr_url END",
    "state = CASE WHEN ? IS NOT NULL AND NOT EXISTS (SELECT 1 FROM questions WHERE job_id = jobs.id AND answer IS NULL) THEN ? ELSE state END",
    "lease_expires_at = CASE WHEN state = 'review' AND ? = 'running' THEN ? ELSE lease_expires_at END",
  ];
  return leaseOp(c, "job.reported", sets.join(", "), [note, pr !== undefined ? 1 : 0, pr ?? null, state, state, state, iso(c.now + LEASE_MS)]);
}

function complete(c: Ctx): Promise<Response> {
  const b = jsonBody(c);
  onlyKeys(b, ["result", "pr_url", "note"]);
  const result = oneOf(b.result, "result", ["done", "failed"] as const);
  const pr = str(b.pr_url, "pr_url", { optional: true, nullable: true, max: 2000 });
  const note = str(b.note, "note", { optional: true, nullable: true, max: 10_000 });
  // Fields not given keep their value.
  const sets = ["pr_url = CASE WHEN ? THEN ? ELSE pr_url END", "note = CASE WHEN ? THEN ? ELSE note END", "lease_expires_at = NULL"];
  const binds: unknown[] = [pr !== undefined ? 1 : 0, pr ?? null, note !== undefined ? 1 : 0, note ?? null];
  if (result === "done") sets.push("state = 'done'");
  else {
    sets.push("attempts = attempts + 1", "state = CASE WHEN attempts + 1 >= ? THEN 'dead' ELSE 'ready' END", "claimed_by = NULL");
    binds.push(MAX_ATTEMPTS);
  }
  return leaseOp(c, result === "done" ? "job.done" : "job.failed", sets.join(", "), binds, (token) => closeQuestions(c.env.DB, token, meta(c, "question.closed")));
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
  const at = iso(c.now);
  const [upd] = await db.batch([
    db.prepare("UPDATE questions SET answer = ?, answered_at = ?, wtoken = ? WHERE id = ? AND answer IS NULL RETURNING id").bind(text, at, qtoken, qid),
    eventFor(db, "questions", qtoken, meta(c, "question.answered"), "json_object('job_id', job_id)"),
    // When this answer closed the last open question, the job goes back to running.
    db.prepare(
      `UPDATE jobs SET state = 'running', updated_at = ?, wtoken = ?
       WHERE id = ? AND state = 'questions'
         AND EXISTS (SELECT 1 FROM questions WHERE id = ? AND wtoken = ?)
         AND NOT EXISTS (SELECT 1 FROM questions WHERE job_id = ? AND answer IS NULL)`,
    ).bind(at, jtoken, q.job_id, qid, qtoken, q.job_id),
    eventFor(db, "jobs", jtoken, meta(c, "job.running"), JOB_DATA),
  ]);
  if (upd.results.length === 0) throw new HttpError(422, "bad_body", "the question is already answered");
  return json(await oneJob(db, q.job_id));
}

export const jobRoutes: Route[] = [
  { method: "POST", pattern: /^\/jobs$/, bases: ["person"], handler: create },
  { method: "GET", pattern: /^\/jobs$/, bases: ["device", "person"], handler: list },
  { method: "POST", pattern: /^\/queue\/claim$/, bases: ["device"], handler: claim },
  { method: "POST", pattern: /^\/queue\/([^/]+)\/renew$/, bases: ["device"], handler: renew },
  { method: "POST", pattern: /^\/queue\/([^/]+)\/ask$/, bases: ["device"], handler: ask },
  { method: "POST", pattern: /^\/queue\/([^/]+)\/report$/, bases: ["device"], handler: report },
  { method: "POST", pattern: /^\/queue\/([^/]+)\/complete$/, bases: ["device"], handler: complete },
  { method: "POST", pattern: /^\/questions\/([^/]+)\/answer$/, bases: ["person"], handler: answer },
];
