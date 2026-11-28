import { iso } from "../time";
import type { Caller } from "../auth";
import { eventFor, newToken, type EventMeta } from "../events";
import { HttpError, json, notFound } from "../http";
import { jsonBody, type Ctx, type Route } from "../router";
import { int, LANES, oneOf, onlyKeys, prUrls, relatedRepos, repoName, reqStr, str } from "../validate";
import { loadSettings } from "../settings";
import { usagePaused } from "./settings";
import { wrongLane } from "./tasks";

export const LEASE_MS = 10 * 60 * 1000;
/** A job whose attempts reach this goes to dead instead of back to ready. */
export const MAX_ATTEMPTS = 3;

const V1_COLS = ["id", "lane", "repo", "path", "title", "prompt", "idempotency_key", "state", "lease_expires_at", "attempts", "pr_url", "note"] as const;
/** Contract v3.2: carried by v3 jobs only, so v1 jobs keep exactly the v1 shape. */
const V3_COLS = ["flow", "handoff", "brief", "agent", "tier", "reasoning", "decision_note", "session_ref", "branch", "last_activity_at", "created_by"] as const;
/** JSON-text columns (migration 0005): the job shape turns them into arrays. */
const JSON_COLS = ["related_repos", "pr_urls"] as const;
const JOB_COLS = [...V1_COLS, ...V3_COLS, ...JSON_COLS].join(", ");
const Q_COLS = "id, job_id, text, answer, asked_at, answered_at, audience, answered_by";
/** Event data for a job change. */
export const JOB_DATA = "json_object('state', state, 'attempts', attempts)";
/** Job states in which the holder works under a lease (v1 and v3). */
const RUNNING = "('claimed', 'questions', 'running', 'building')";

type JobRow = Record<(typeof V1_COLS)[number] | (typeof V3_COLS)[number] | (typeof JSON_COLS)[number], unknown> & { id: string; lane: string; flow: string; state: string };
const FLAG_COLS = "id, job_id, kind, reason, set_by, set_at, cleared_at, cleared_by";
interface FlagRow { id: string; job_id: string; kind: string; reason: string; set_by: string; set_at: string; cleared_at: string | null; cleared_by: string | null }
export const FLAG_KINDS = ["stalled", "question", "helpmee", "devops"] as const;
export const STATES = ["ready", "claimed", "questions", "running", "draft", "qualifying", "needs_answers", "awaiting_approval", "approved", "building", "review", "done", "failed", "dead"] as const;

/**
 * Statements that set flag `kind` on job `jobId` unless one is active (v3.6), with a flag.set event.
 * `guard` is an SQL condition (with its binds) the insert also needs, e.g. that the job update in the batch matched.
 */
export function setFlag(db: D1Database, jobId: string, kind: string, reason: string, m: EventMeta, guard = "1", gb: unknown[] = []): D1PreparedStatement[] {
  const token = newToken();
  return [
    db.prepare(`INSERT OR IGNORE INTO job_flags (id, job_id, kind, reason, set_by, set_at, wtoken) SELECT ?, ?, ?, ?, ?, ?, ? WHERE ${guard}`)
      .bind(crypto.randomUUID(), jobId, kind, reason.slice(0, 2000), m.actor, m.at, token, ...gb),
    eventFor(db, "job_flags", token, { ...m, type: "flag.set" }, "json_object('job_id', job_id, 'kind', kind)"),
  ];
}

/** Statements that clear the active flag `kind` of job `jobId` (when `guard` holds), with a flag.cleared event. */
export function clearFlag(db: D1Database, jobId: string, kind: string, m: EventMeta, guard = "1", gb: unknown[] = []): D1PreparedStatement[] {
  const token = newToken();
  return [
    db.prepare(`UPDATE job_flags SET cleared_at = ?, cleared_by = ?, wtoken = ? WHERE job_id = ? AND kind = ? AND cleared_at IS NULL AND ${guard}`)
      .bind(m.at, m.actor, token, jobId, kind, ...gb),
    eventFor(db, "job_flags", token, { ...m, type: "flag.cleared" }, "json_object('job_id', job_id, 'kind', kind)"),
  ];
}

interface QuestionRow { id: string; job_id: string; text: string; answer: string | null; asked_at: string; answered_at: string | null; audience: string; answered_by: string | null }

const leaseLost = () => new HttpError(409, "lease_lost", "this device does not hold a live lease on the job");
export const badState = (detail: string) => new HttpError(409, "bad_state", detail);
export const forbidden = (detail: string) => new HttpError(403, "forbidden", detail);
/** v3.11: an audit entry in the job's progress log, by the caller, for each row of `table` carrying `token`. */
const auditRow = (db: D1Database, c: Ctx, text: string, table: "jobs" | "questions", token: string) =>
  db.prepare(`INSERT INTO job_progress (id, job_id, at, actor, text) SELECT ?, ${table === "jobs" ? "id" : "job_id"}, ?, ?, ? FROM ${table} WHERE wtoken = ?`)
    .bind(crypto.randomUUID(), iso(c.now), c.caller.actor, text, token);
const meta = (c: Ctx, type: string): EventMeta => ({ at: iso(c.now), actor: c.caller.actor, type });
/** Contract v3.7: device writes on a job set last_activity_at (bound value; null keeps the old one). */
const activity = (c: Ctx) => (c.caller.deviceId ? iso(c.now) : null);

/** The JSON of a job: the v1 shape for v1 jobs, plus the v3 fields, flags and progress for v3 jobs. */
function shape(r: JobRow, qs: QuestionRow[], flags: FlagRow[], progress: unknown[]) {
  const v1 = Object.fromEntries(V1_COLS.map((k) => [k, r[k]]));
  if (r.flow !== "v3") return { ...v1, questions: qs.map(({ audience: _a, answered_by: _b, ...q }) => q) };
  const list = (v: unknown): string[] => {
    try { return typeof v === "string" ? JSON.parse(v) : []; } catch { return []; }
  };
  const related = list(r.related_repos);
  // v3 jobs list every repo they touch in `repos` (primary first), so a device can lock them all.
  return { ...v1, ...Object.fromEntries(V3_COLS.map((k) => [k, r[k]])), related_repos: related, pr_urls: list(r.pr_urls), repos: [r.repo as string, ...related], questions: qs, flags, progress };
}

/** Rows of `table` for the given jobs, grouped by job_id, in the SQL order given. */
async function byJob<T extends { job_id: string }>(db: D1Database, ids: string[], cols: string, table: string, order: string) {
  const out = new Map<string, T[]>(ids.map((id) => [id, []]));
  const { results } = await db.prepare(`SELECT ${cols} FROM ${table} WHERE job_id IN (SELECT value FROM json_each(?)) ORDER BY ${order}`)
    .bind(JSON.stringify(ids)).all<T>();
  for (const r of results) out.get(r.job_id)!.push(r);
  return out;
}

/** Jobs with their questions (oldest question first) and, for v3 jobs, their flags and progress, in the order given. */
async function withQuestions(db: D1Database, rows: JobRow[]) {
  if (rows.length === 0) return [];
  const ids = rows.map((r) => r.id);
  const v3 = rows.filter((r) => r.flow === "v3").map((r) => r.id);
  const qs = await byJob<QuestionRow>(db, ids, Q_COLS, "questions", "asked_at, rowid");
  const none = new Map<string, never[]>();
  const flags = v3.length ? await byJob<FlagRow>(db, v3, FLAG_COLS, "job_flags", "set_at, rowid") : none;
  const progress = v3.length ? await byJob<{ job_id: string }>(db, v3, "id, job_id, at, actor, text, issue_url, pr_url, step, of", "job_progress", "at, rowid") : none;
  return rows.map((r) => shape(r, qs.get(r.id)!, flags.get(r.id) ?? [], progress.get(r.id) ?? []));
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
export async function jobHead(c: Ctx, id: string): Promise<Head> {
  const cur = await c.env.DB.prepare("SELECT lane, flow, state FROM jobs WHERE id = ?").bind(id).first<Head>();
  if (!cur) throw notFound("no such job");
  if (c.caller.lane && cur.lane !== c.caller.lane) throw wrongLane();
  return cur;
}

async function create(c: Ctx): Promise<Response> {
  const b = jsonBody(c);
  onlyKeys(b, ["lane", "repo", "path", "title", "prompt", "idempotency_key", "flow", "related_repos"]);
  const flow = b.flow === undefined ? "v3" : oneOf(b.flow, "flow", ["v1", "v3"] as const);
  const j = {
    lane: oneOf(b.lane, "lane", LANES),
    repo: repoName(b.repo, "repo"),
    path: reqStr(b.path, "path", 1000),
    title: reqStr(b.title, "title", 1000),
    prompt: reqStr(b.prompt, "prompt", 100_000),
    idempotency_key: reqStr(b.idempotency_key, "idempotency_key", 500),
  };
  if (b.related_repos !== undefined && flow !== "v3") throw new HttpError(422, "bad_body", "related_repos is for v3 jobs");
  const related = b.related_repos === undefined ? null : JSON.stringify(relatedRepos(b.related_repos, j.repo));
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
      `INSERT INTO jobs (id, lane, repo, path, title, prompt, idempotency_key, state, attempts, created_at, updated_at, wtoken, flow, last_activity_at, related_repos, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (idempotency_key) DO NOTHING`,
    ).bind(crypto.randomUUID(), j.lane, j.repo, j.path, j.title, j.prompt, j.idempotency_key, flow === "v3" ? "draft" : "ready", at, at, token, flow, activity(c), related, c.caller.actor),
    eventFor(db, "jobs", token, meta(c, "job.created"), JOB_DATA),
    db.prepare(`SELECT ${JOB_COLS}, wtoken FROM jobs WHERE idempotency_key = ?`).bind(j.idempotency_key),
  ]);
  const { wtoken, ...row } = (sel.results as (JobRow & { wtoken: string })[])[0];
  if (c.caller.lane && row.lane !== c.caller.lane) throw wrongLane();
  return json((await withQuestions(db, [row as JobRow]))[0], wtoken === token ? 201 : 200);
}

async function list(c: Ctx): Promise<Response> {
  const q = Object.fromEntries(c.url.searchParams);
  onlyKeys(q, ["flag", "state"]);
  // v3.6: filter by an active flag and by state.
  const flag = q.flag === undefined ? null : oneOf(q.flag, "flag", FLAG_KINDS);
  const state = q.state === undefined ? null : oneOf(q.state, "state", STATES);
  const { results } = await c.env.DB
    .prepare(
      `SELECT ${JOB_COLS} FROM jobs WHERE (?1 IS NULL OR lane = ?1) AND (?2 IS NULL OR state = ?2)
         AND (?3 IS NULL OR EXISTS (SELECT 1 FROM job_flags f WHERE f.job_id = jobs.id AND f.kind = ?3 AND f.cleared_at IS NULL))
       ORDER BY created_at, id LIMIT 1000`,
    )
    .bind(c.caller.lane, state, flag)
    .all<JobRow>();
  return json(await withQuestions(c.env.DB, results));
}

/** Runs one guarded state change on job `id`: `set` applies only while the job is in `from`; 409 bad_state otherwise. */
async function transition(c: Ctx, id: string, from: string, set: string, binds: unknown[], type: string, audit?: string): Promise<Response> {
  const cur = await jobHead(c, id);
  if (cur.flow !== "v3" || cur.state !== from) throw badState(`the job is ${cur.state}, not ${from}`);
  const db = c.env.DB;
  const token = newToken();
  const now = iso(c.now);
  // An audited (device self-approval) change also needs the job to still be the caller's own personal job.
  const own = audit ? " AND lane = 'personal' AND created_by = ?" : "";
  const [upd] = await db.batch([
    db.prepare(
      `UPDATE jobs SET ${set}, updated_at = ?, wtoken = ?, last_activity_at = COALESCE(?, last_activity_at)
       WHERE id = ? AND flow = 'v3' AND state = ?${own} RETURNING id`,
    ).bind(...binds, now, token, activity(c), id, from, ...(audit ? [c.caller.actor] : [])),
    eventFor(db, "jobs", token, meta(c, type), JOB_DATA),
    ...(audit ? [auditRow(db, c, audit, "jobs", token)] : []),
  ]);
  if (upd.results.length === 0) throw badState(`the job is no longer ${from}`);
  return json(await oneJob(db, id));
}

const submit = (c: Ctx) => {
  onlyKeys(jsonBody(c), []);
  return transition(c, c.params[0], "draft", "state = 'qualifying'", [], "job.submitted");
};

/**
 * v3.11: a device may approve or reject only with device_self_approve on, as a personal-lane device, and only a
 * personal job it created itself; 403 otherwise. Returns the audit text for a device, undefined for a person.
 */
async function selfDecision(c: Ctx, id: string, verb: "approved" | "rejected", note: string | null): Promise<string | undefined> {
  if (c.caller.kind !== "device") return undefined;
  await jobHead(c, id);
  const job = await c.env.DB.prepare("SELECT lane, created_by FROM jobs WHERE id = ?").bind(id).first<{ lane: string; created_by: string | null }>();
  const allowed = !!c.caller.deviceId && c.caller.lane === "personal" && job?.lane === "personal"
    && job.created_by === c.caller.actor && (await loadSettings(c.env.DB)).device_self_approve === true;
  if (!allowed) throw forbidden("a device approves or rejects only its own personal jobs, with device_self_approve on");
  return `${verb} by ${c.caller.actor} (setting device_self_approve)${note ? `: ${note}` : ""}`;
}

async function approve(c: Ctx): Promise<Response> {
  const b = jsonBody(c);
  onlyKeys(b, ["note"]);
  const note = str(b.note, "note", { optional: true, max: 10_000 }) ?? null;
  const audit = await selfDecision(c, c.params[0], "approved", null);
  // v3.4: approval starts a new stage, so the attempts count starts again.
  return transition(c, c.params[0], "awaiting_approval", "state = 'approved', attempts = 0, decision_note = ?", [note], "job.approved", audit);
}

async function reject(c: Ctx): Promise<Response> {
  const b = jsonBody(c);
  onlyKeys(b, ["note"]);
  const note = reqStr(b.note, "note", 10_000);
  const audit = await selfDecision(c, c.params[0], "rejected", note);
  return transition(c, c.params[0], "awaiting_approval", "state = 'qualifying', claimed_by = NULL, lease_expires_at = NULL, decision_note = ?", [note], "job.rejected", audit);
}

/**
 * Retires a job that is not terminal: it goes to failed (the existing terminal state, so no migration) with a
 * "cancelled" note, no holder and its open questions closed. A job already done, failed or dead is returned unchanged.
 */
async function cancel(c: Ctx): Promise<Response> {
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

/** Optional `pr_urls` of a v3 job write: [bound-as-flag, JSON]; a v1 job has no list (422). */
function prUrlsParam(b: Record<string, unknown>, flow: string): { set: string; binds: unknown[] } | null {
  if (b.pr_urls === undefined) return null;
  const list = prUrls(b.pr_urls);
  if (flow !== "v3") throw new HttpError(422, "bad_body", "pr_urls is for v3 jobs");
  return { set: "pr_urls = ?", binds: [JSON.stringify(list)] };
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
         AND state = ?7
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

function report(c: Ctx): Promise<Response> {
  const b = jsonBody(c);
  onlyKeys(b, ["note", "state", "pr_url", "pr_urls"]);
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
      const urls = prUrlsParam(b, cur.flow);
      return {
        set: ["note = ?", prSet, "state = COALESCE(?, state)", "lease_expires_at = CASE WHEN state = 'review' AND ? = 'building' THEN ? ELSE lease_expires_at END", ...(urls ? [urls.set] : [])].join(", "),
        binds: [note, ...prBinds, to, to, fresh, ...(urls?.binds ?? [])],
      };
    }
    prUrlsParam(b, cur.flow);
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
  onlyKeys(b, ["result", "pr_url", "pr_urls", "note"]);
  const result = oneOf(b.result, "result", ["done", "failed"] as const);
  const pr = str(b.pr_url, "pr_url", { optional: true, nullable: true, max: 2000 });
  const note = str(b.note, "note", { optional: true, nullable: true, max: 10_000 });
  return leaseOp(c, result === "done" ? "job.done" : "job.failed", (cur) => {
    // Fields not given keep their value.
    const sets = ["pr_url = CASE WHEN ? THEN ? ELSE pr_url END", "note = CASE WHEN ? THEN ? ELSE note END", "lease_expires_at = NULL"];
    const binds: unknown[] = [pr !== undefined ? 1 : 0, pr ?? null, note !== undefined ? 1 : 0, note ?? null];
    const urls = prUrlsParam(b, cur.flow);
    if (urls) { sets.push(urls.set); binds.push(...urls.binds); }
    // A Qualifier cannot finish a job: building needs the owner's approval (v3.3).
    if (result === "done" && cur.flow === "v3" && cur.state === "qualifying") throw badState("a qualifying job is qualified, not completed");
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

async function qualify(c: Ctx): Promise<Response> {
  const b = jsonBody(c);
  onlyKeys(b, ["handoff", "brief", "agent", "tier", "reasoning", "related_repos"]);
  const handoff = reqStr(b.handoff, "handoff", 100_000);
  const brief = reqStr(b.brief, "brief", 2000);
  const agent = reqStr(b.agent, "agent", 100);
  const tier = oneOf(b.tier, "tier", ["opus", "sonnet"] as const);
  const reasoning = reqStr(b.reasoning, "reasoning", 500);
  if (/[\r\n]/.test(reasoning)) throw new HttpError(422, "bad_body", "reasoning must be one line");
  // v3.4: never while an owner question is open (lane and existence are checked first).
  await jobHead(c, c.params[0]);
  // The qualifier may name the other repos the job touches; they cannot include the job's own repo.
  let related: string | null = null;
  if (b.related_repos !== undefined) {
    const row = await c.env.DB.prepare("SELECT repo FROM jobs WHERE id = ?").bind(c.params[0]).first<{ repo: string }>();
    related = JSON.stringify(relatedRepos(b.related_repos, row!.repo));
  }
  const open = await c.env.DB.prepare("SELECT 1 FROM questions WHERE job_id = ? AND answer IS NULL AND audience = 'owner' LIMIT 1").bind(c.params[0]).first();
  if (open) throw badState("an owner question is still open");
  return leaseOp(c, "job.qualified", (cur) => {
    if (cur.flow !== "v3" || cur.state !== "qualifying") throw badState(`a ${cur.state} job cannot be qualified`);
    return {
      set: "handoff = ?, brief = ?, agent = ?, tier = ?, reasoning = ?, related_repos = COALESCE(?, related_repos), state = 'awaiting_approval', lease_expires_at = NULL, claimed_by = NULL",
      binds: [handoff, brief, agent, tier, reasoning, related],
    };
  });
}

function progress(c: Ctx): Promise<Response> {
  const b = jsonBody(c);
  onlyKeys(b, ["text", "issue_url", "pr_url", "pr_urls", "step", "of", "session_ref", "branch"]);
  const text = reqStr(b.text, "text", 10_000);
  const opt = (k: string, max: number) => (str(b[k], k, { optional: true, max }) ?? null) as string | null;
  const issue = opt("issue_url", 2000);
  const pr = opt("pr_url", 2000);
  const session = opt("session_ref", 500);
  const branch = opt("branch", 500);
  const num = (k: string) => {
    if (b[k] === undefined) return null;
    const n = int(b[k], k, 1);
    if (n > 10_000) throw new HttpError(422, "bad_body", `${k} must be at most 10000`);
    return n;
  };
  const step = num("step");
  const of = num("of");
  if (step !== null && of !== null && step > of) throw new HttpError(422, "bad_body", "step must be <= of");
  const [id] = c.params;
  const db = c.env.DB;
  // v3.8: an append-only entry; pr_url, session_ref and branch also go on the job so a fresh session can resume.
  return leaseOp(c, "job.progress", (cur) => {
    if (cur.flow !== "v3") throw badState("the progress log is for v3 jobs");
    const urls = prUrlsParam(b, cur.flow);
    return {
      set: "pr_url = COALESCE(?, pr_url), session_ref = COALESCE(?, session_ref), branch = COALESCE(?, branch)" + (urls ? `, ${urls.set}` : ""),
      binds: [pr, session, branch, ...(urls?.binds ?? [])],
      extra: (token) => [
        db.prepare(
          `INSERT INTO job_progress (id, job_id, at, actor, text, issue_url, pr_url, step, of)
           SELECT ?, id, ?, ?, ?, ?, ?, ?, ? FROM jobs WHERE id = ? AND wtoken = ?`,
        ).bind(crypto.randomUUID(), iso(c.now), c.caller.actor, text, issue, pr, step, of, id, token),
      ],
    };
  });
}

async function answer(c: Ctx): Promise<Response> {
  const [qid] = c.params;
  const b = jsonBody(c);
  onlyKeys(b, ["answer"]);
  const text = reqStr(b.answer, "answer", 10_000);
  const db = c.env.DB;
  const q = await db.prepare("SELECT q.job_id, q.audience, j.lane, j.flow FROM questions q JOIN jobs j ON j.id = q.job_id WHERE q.id = ?")
    .bind(qid).first<{ job_id: string; audience: string; lane: string; flow: string }>();
  if (!q) throw notFound("no such question");
  // v3.5: a device (Steven) answers only steven questions of its own lane. For a v1 job the route stays person-only (404).
  // MCP answer_question runs as a person route under its lane (src/mcp.ts checks the lane); it has no device id.
  // v3.11: with device_answer_personal on, a personal-lane device also answers owner questions of personal jobs.
  let audit: string | null = null;
  if (c.caller.deviceId) {
    if (q.flow !== "v3") throw notFound();
    if (q.lane !== c.caller.lane) throw wrongLane();
    if (q.audience !== "steven") {
      const allowed = c.caller.lane === "personal" && q.lane === "personal" && (await loadSettings(db)).device_answer_personal === true;
      if (!allowed) throw forbidden("only a person answers an owner question");
      audit = `answered owner question ${qid} as ${c.caller.actor} (setting device_answer_personal)`;
    }
  }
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
    // v3.5: the last open steven question clears the question flag; the last owner question of a build clears helpmee.
    ...clearFlag(db, q.job_id, "question", meta(c, "flag.cleared"),
      `EXISTS (SELECT 1 FROM questions WHERE id = ? AND wtoken = ? AND audience = 'steven')
       AND NOT EXISTS (SELECT 1 FROM questions WHERE job_id = ? AND answer IS NULL AND audience = 'steven')`, [qid, qtoken, q.job_id]),
    ...clearFlag(db, q.job_id, "helpmee", meta(c, "flag.cleared"),
      `EXISTS (SELECT 1 FROM questions WHERE id = ? AND wtoken = ? AND audience = 'owner')
       AND EXISTS (SELECT 1 FROM jobs WHERE id = ? AND state IN ('building', 'review'))
       AND NOT EXISTS (SELECT 1 FROM questions WHERE job_id = ? AND answer IS NULL AND audience = 'owner')`, [qid, qtoken, q.job_id, q.job_id]),
    // v3.7: a device answer is activity on the job.
    db.prepare(`UPDATE jobs SET last_activity_at = ? WHERE id = ? AND ? IS NOT NULL AND ${answered}`).bind(activity(c), q.job_id, activity(c), qid, qtoken),
    // v3.11: a device answer to an owner question leaves an audit row, only when the answer was written.
    ...(audit ? [auditRow(db, c, audit, "questions", qtoken)] : []),
  ]);
  if (upd.results.length === 0) throw new HttpError(422, "bad_body", "the question is already answered");
  return json(await oneJob(db, q.job_id));
}

export const jobRoutes: Route[] = [
  { method: "POST", pattern: /^\/jobs$/, bases: ["device", "person"], handler: create },
  { method: "GET", pattern: /^\/jobs$/, bases: ["device", "person"], handler: list },
  { method: "POST", pattern: /^\/jobs\/([^/]+)\/submit$/, bases: ["device", "person"], handler: submit },
  { method: "POST", pattern: /^\/jobs\/([^/]+)\/approve$/, bases: ["device", "person"], handler: approve },
  { method: "POST", pattern: /^\/jobs\/([^/]+)\/reject$/, bases: ["device", "person"], handler: reject },
  { method: "POST", pattern: /^\/jobs\/([^/]+)\/cancel$/, bases: ["device", "person"], handler: cancel },
  { method: "POST", pattern: /^\/queue\/claim$/, bases: ["device"], handler: claim },
  { method: "POST", pattern: /^\/queue\/([^/]+)\/renew$/, bases: ["device"], handler: renew },
  { method: "POST", pattern: /^\/queue\/([^/]+)\/ask$/, bases: ["device"], handler: ask },
  { method: "POST", pattern: /^\/queue\/([^/]+)\/report$/, bases: ["device"], handler: report },
  { method: "POST", pattern: /^\/queue\/([^/]+)\/complete$/, bases: ["device"], handler: complete },
  { method: "POST", pattern: /^\/queue\/([^/]+)\/qualify$/, bases: ["device"], handler: qualify },
  { method: "POST", pattern: /^\/queue\/([^/]+)\/progress$/, bases: ["device"], handler: progress },
  { method: "POST", pattern: /^\/questions\/([^/]+)\/answer$/, bases: ["device", "person"], handler: answer },
];
