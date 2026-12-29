import { iso } from "../../time";
import type { Caller } from "../../auth";
import { eventFor, newToken, type EventMeta } from "../../events";
import { HttpError, json, notFound } from "../../http";
import type { Ctx } from "../../router";
import { enqueue, helpmeeNotice } from "../../notify";
import { badBody, LANES, PR_URL, prUrls } from "../../validate";
import { wrongLane } from "../tasks";

export const LEASE_MS = 10 * 60 * 1000;
/** A job whose attempts reach this goes to dead instead of back to ready. */
export const MAX_ATTEMPTS = 3;

export const V1_COLS = ["id", "lane", "repo", "path", "title", "prompt", "idempotency_key", "state", "lease_expires_at", "attempts", "pr_url", "note"] as const;
/** Contract v3.2: carried by v3 jobs only, so v1 jobs keep exactly the v1 shape. */
export const V3_COLS = ["flow", "handoff", "brief", "agent", "tier", "mode", "reasoning", "decision_note", "session_ref", "branch", "last_activity_at", "created_by", "drive", "merge_allowed_at", "merge_allowed_by", "project_id", "section_key", "project_role", "auditor", "test_target", "handoff_at", "requested_agent", "created_at", "priority", "board_id"] as const;
/** A column that holds JSON text or null (the estimate, not_met, the infra review), as the job shape shows it. */
export const parsedOrNull = (v: unknown): unknown => (typeof v === "string" ? JSON.parse(v) : null);
/** JSON-text columns (migration 0005): the job shape turns them into arrays. */
export const JSON_COLS = ["related_repos", "pr_urls", "after_merge"] as const;
/**
 * Contract v3.24: the job state as reads show it. Cancel stores `failed` with a note starting "cancelled"; reads show
 * that as `cancelled`. Writes and guards use the stored `state`.
 */
export const READ_STATE = "CASE WHEN state = 'failed' AND note LIKE 'cancelled%' THEN 'cancelled' ELSE state END";
/** v3.25: SQL (in a query FROM jobs) for "a PLAN job with an owner chat message its Qualifier has not read". */
export const PLAN_UNREAD = "(drive = 'plan' AND EXISTS (SELECT 1 FROM job_messages m WHERE m.job_id = jobs.id AND m.role = 'owner' AND m.seq > jobs.chat_read_seq))";
/** v3.25: the chat summary of a job, as columns of a query FROM jobs. */
const CHAT_COLS = `COALESCE((SELECT MAX(seq) FROM job_messages m WHERE m.job_id = jobs.id), 0) AS chat_last_seq,
  (SELECT COUNT(*) FROM job_messages m WHERE m.job_id = jobs.id AND m.role = 'owner' AND m.seq > jobs.chat_read_seq) AS chat_unread,
  chat_read_seq`;
/** v3.51: a job without a repo stores "" and reads as null. */
export const REPO_COL = "NULLIF(repo, '') AS repo";
/** v3.103: the project's board, else the standing board. */
export const BOARD_COL = "COALESCE(project_id, standing_board) AS board_id";
const READ_COLS: Record<string, string> = { state: `${READ_STATE} AS state`, repo: REPO_COL, board_id: BOARD_COL };
/**
 * v3.57: a scheduled job's schedule as JSON text (NULL for an unscheduled job), as a column of a query FROM jobs. due_at
 * is start_at, or the after-job's done time plus the delay (NULL while that job is not done).
 */
export const SCHED_COL = `CASE WHEN start_at IS NULL AND after_job_id IS NULL THEN NULL ELSE json_object('start_at', start_at, 'after_job_id', after_job_id,
  'after_delay_min', after_delay_min, 'trigger_failed', json(CASE WHEN trigger_failed_at IS NULL THEN 'false' ELSE 'true' END), 'released_at', released_at,
  'due_at', COALESCE(start_at, (SELECT strftime('%Y-%m-%dT%H:%M:%fZ', t.updated_at, '+' || jobs.after_delay_min || ' minutes') FROM jobs t WHERE t.id = jobs.after_job_id AND t.state = 'done'))) END AS scheduled`;
/** v3.64: the work-lane infra estimate and review, JSON text on the row, objects (or null) in the job shape. */
export const INFRA_COLS = ["infra_estimate", "infra_review"] as const;
export const JOB_COLS = [...[...V1_COLS, ...V3_COLS, ...JSON_COLS, "estimate", "not_met", ...INFRA_COLS].map((k) => READ_COLS[k] ?? k), CHAT_COLS, SCHED_COL].join(", ");
export const Q_COLS = "id, job_id, text, answer, asked_at, answered_at, audience, answered_by";
/** Event data for a job change. */
export const JOB_DATA = `json_object('state', ${READ_STATE}, 'attempts', attempts)`;
/** Job states in which the holder works under a lease (v1 and v3). */
export const RUNNING_STATES = ["claimed", "questions", "running", "building"];
export const RUNNING = `('${RUNNING_STATES.join("', '")}')`;
/** An open job of a project: not done, dead or cancelled, so a failed one still counts. Comparisons, not an IN list: D1 counts a row read for each evaluation of one. */
export const PROJECT_JOB_OPEN = "state <> 'done' AND state <> 'dead' AND NOT (state = 'failed' AND COALESCE(note, '') LIKE 'cancelled%')";

export type JobRow = Record<(typeof V1_COLS)[number] | (typeof V3_COLS)[number] | (typeof JSON_COLS)[number] | "estimate" | "not_met" | (typeof INFRA_COLS)[number], unknown> & { id: string; lane: string; flow: string; state: string; scheduled?: string | null; chat_last_seq?: number; chat_unread?: number; chat_read_seq?: number };
export const FLAG_COLS = "id, job_id, kind, reason, set_by, set_at, cleared_at, cleared_by";
export interface FlagRow { id: string; job_id: string; kind: string; reason: string; set_by: string; set_at: string; cleared_at: string | null; cleared_by: string | null }
export const FLAG_KINDS = ["stalled", "question", "helpmee", "devops", "usage"] as const;
export const STATES = ["ready", "claimed", "questions", "running", "draft", "qualifying", "needs_answers", "awaiting_approval", "approved", "building", "review", "done", "failed", "dead", "cancelled"] as const;

/**
 * Statements that set flag `kind` on job `jobId` unless one is active (v3.6), with a flag.set event.
 * `guard` is an SQL condition (with its binds) the insert also needs, e.g. that the job update in the batch matched.
 */
export function setFlag(db: D1Database, jobId: string, kind: string, reason: string, m: EventMeta, guard = "1", gb: unknown[] = []): D1PreparedStatement[] {
  const token = newToken();
  const flagId = crypto.randomUUID();
  // v3.88: a HELPMEE that really inserted queues one push; the job's lane (read in SQL) picks the content.
  const push = kind !== "helpmee" ? [] : LANES.flatMap((lane) =>
    enqueue(db, { kind: "helpmee", dedupe_key: `helpmee:${flagId}`, ...helpmeeNotice(lane, jobId, reason) }, Date.parse(m.at),
      "EXISTS (SELECT 1 FROM job_flags f JOIN jobs j ON j.id = f.job_id WHERE f.wtoken = ? AND j.lane = ?)", [token, lane]));
  return [
    db.prepare(`INSERT OR IGNORE INTO job_flags (id, job_id, kind, reason, set_by, set_at, wtoken) SELECT ?, ?, ?, ?, ?, ?, ? WHERE ${guard}`)
      .bind(flagId, jobId, kind, reason.slice(0, 2000), m.actor, m.at, token, ...gb),
    eventFor(db, "job_flags", token, { ...m, type: "flag.set" }, "json_object('job_id', job_id, 'kind', kind)"),
    ...push,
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

export interface QuestionRow { id: string; job_id: string; text: string; answer: string | null; asked_at: string; answered_at: string | null; audience: string; answered_by: string | null }

export const leaseLost = () => new HttpError(409, "lease_lost", "this device does not hold a live lease on the job");
export const badState = (detail: string) => new HttpError(409, "bad_state", detail);
export const forbidden = (detail: string) => new HttpError(403, "forbidden", detail);
/** v3.11: an audit entry in the job's progress log, by the caller, for each row of `table` carrying `token`. */
export const auditRow = (db: D1Database, c: Ctx, text: string, table: "jobs" | "questions", token: string) =>
  db.prepare(`INSERT INTO job_progress (id, job_id, at, actor, text) SELECT ?, ${table === "jobs" ? "id" : "job_id"}, ?, ?, ? FROM ${table} WHERE wtoken = ?`)
    .bind(crypto.randomUUID(), iso(c.now), c.caller.actor, text, token);
/** v3.92: the concierge.action event of a Concierge write, for each row of `table` carrying `token`; nothing for any other caller. */
export function conciergeLog(db: D1Database, c: Ctx, table: "jobs" | "questions", token: string): D1PreparedStatement[] {
  if (!c.caller.concierge) return [];
  const { command, turnId, owner } = c.caller.concierge;
  const job = table === "jobs" ? "id" : "job_id";
  const m = meta(c, "concierge.action");
  return [db.prepare(
    `INSERT INTO events (at, actor, type, subject_id, data)
     SELECT ?, ?, ?, ${job}, json_object('lane', ?, 'command', ?, 'job_id', ${job}, 'turn_id', ?, 'owner', ?) FROM ${table} WHERE wtoken = ?`,
  ).bind(m.at, m.actor, m.type, c.caller.lane, command, turnId, owner, token)];
}
export const meta = (c: Ctx, type: string): EventMeta => ({ at: iso(c.now), actor: c.caller.actor, type });
/** Contract v3.7: device writes on a job set last_activity_at (bound value; null keeps the old one). */
export const activity = (c: Ctx) => (c.caller.deviceId ? iso(c.now) : null);

/** The JSON of a job: the v1 shape for v1 jobs, plus the v3 fields, flags and progress for v3 jobs. */
export function shape(r: JobRow, qs: QuestionRow[], flags: FlagRow[], progress: unknown[], cursor: number | null = null) {
  const v1 = Object.fromEntries(V1_COLS.map((k) => [k, r[k]]));
  if (r.flow !== "v3") return { ...v1, questions: qs.map(({ audience: _a, answered_by: _b, ...q }) => q) };
  const list = (v: unknown): string[] => {
    try { return typeof v === "string" ? JSON.parse(v) : []; } catch { return []; }
  };
  const related = list(r.related_repos);
  // v3 jobs list every repo they touch in `repos` (primary first), so a device can lock them all.
  return { ...v1, ...Object.fromEntries(V3_COLS.map((k) => [k, r[k]])), related_repos: related, pr_urls: list(r.pr_urls), after_merge: list(r.after_merge), not_met: parsedOrNull(r.not_met), estimate: parsedOrNull(r.estimate), infra_estimate: parsedOrNull(r.infra_estimate), infra_review: parsedOrNull(r.infra_review), scheduled: r.scheduled ? JSON.parse(r.scheduled) : null, repos: r.repo ? [r.repo as string, ...related] : related, chat: { last_seq: r.chat_last_seq ?? 0, unread_owner: r.chat_unread ?? 0, read_seq: r.chat_read_seq ?? 0 }, questions: qs, flags, progress, ...(cursor === null ? {} : { progress_cursor: cursor }) };
}

/** Rows of `table` for the given jobs, grouped by job_id, in the SQL order given. */
export async function byJob<T extends { job_id: string }>(db: D1Database, ids: string[], cols: string, table: string, order: string) {
  const out = new Map<string, T[]>(ids.map((id) => [id, []]));
  const { results } = await db.prepare(`SELECT ${cols} FROM ${table} WHERE job_id IN (SELECT value FROM json_each(?)) ORDER BY ${order}`)
    .bind(JSON.stringify(ids)).all<T>();
  for (const r of results) out.get(r.job_id)!.push(r);
  return out;
}

const PROGRESS_COLS = "id, job_id, at, actor, text, issue_url, pr_url, step, of";
/**
 * v3.33: the progress rows of the jobs in JSON array ?3 with since ?1 < rowid <= ?2. A rowid range on the table
 * itself: SQLite cannot index rowid, and the unary + keeps the planner off the (job_id, at) index, which would
 * read every row of each job.
 */
export const SINCE_SQL = `SELECT rowid AS seq, ${PROGRESS_COLS} FROM job_progress
  WHERE rowid > ?1 AND rowid <= ?2 AND +job_id IN (SELECT value FROM json_each(?3)) ORDER BY at, rowid`;
/**
 * v3.33: SINCE_SQL for progress_since=0 (a full read), on the (job_id, at) index: a rowid range from 0 is the whole
 * table. The unary + keeps the planner off the rowid range.
 */
export const FULL_SEQ_SQL = `SELECT rowid AS seq, ${PROGRESS_COLS} FROM job_progress
  WHERE +rowid > ?1 AND +rowid <= ?2 AND job_id IN (SELECT value FROM json_each(?3)) ORDER BY at, rowid`;

/** v3.33: the optional progress_since query param: a decimal integer of at most 15 digits, or null when absent. */
export function progressSince(q: Record<string, string>): number | null {
  if (q.progress_since === undefined) return null;
  if (!/^\d{1,15}$/.test(q.progress_since)) throw new HttpError(422, "bad_body", "progress_since must be an integer from 0 with at most 15 digits");
  return Number(q.progress_since);
}

/** v3.33: the progress rows after `since`, grouped by job, and the cursor M (the newest rowid, 0 when none). */
async function progressAfter(db: D1Database, ids: string[], since: number) {
  const top = await db.prepare("SELECT COALESCE(MAX(rowid), 0) AS m FROM job_progress").first<{ m: number }>();
  const cursor = top!.m;
  const out = new Map<string, { job_id: string }[]>(ids.map((id) => [id, []]));
  const { results } = await db.prepare(since === 0 ? FULL_SEQ_SQL : SINCE_SQL).bind(since, cursor, JSON.stringify(ids)).all<{ job_id: string }>();
  for (const r of results) out.get(r.job_id)!.push(r);
  return { cursor, progress: out };
}

/**
 * Jobs with their questions (oldest question first) and, for v3 jobs, their flags and progress, in the order given.
 * With `since` (v3.33), each v3 job's progress holds only the entries after it, each with its seq, plus progress_cursor.
 */
export async function withQuestions(db: D1Database, rows: JobRow[], since: number | null = null, listing = false) {
  if (rows.length === 0) return [];
  const ids = rows.map((r) => r.id);
  const v3 = rows.filter((r) => r.flow === "v3").map((r) => r.id);
  const qs = await byJob<QuestionRow>(db, ids, Q_COLS, "questions", "asked_at, rowid");
  const none = new Map<string, never[]>();
  const flags = v3.length ? await byJob<FlagRow>(db, v3, FLAG_COLS, "job_flags", "set_at, rowid") : none;
  if (since !== null && v3.length) {
    const after = await progressAfter(db, v3, since);
    return rows.map((r) => shape(r, qs.get(r.id)!, flags.get(r.id) ?? [], after.progress.get(r.id) ?? [], after.cursor));
  }
  if (!listing) {
    const progress = v3.length ? await byJob<{ job_id: string }>(db, v3, PROGRESS_COLS, "job_progress", "at, rowid") : none;
    return rows.map((r) => shape(r, qs.get(r.id)!, flags.get(r.id) ?? [], progress.get(r.id) ?? []));
  }
  // v3.44: a list carries only the latest progress entry of a closed job, one index seek each.
  const closed = rows.filter((r) => r.flow === "v3" && CLOSED.has(r.state)).map((r) => r.id);
  const open = rows.filter((r) => r.flow === "v3" && !CLOSED.has(r.state)).map((r) => r.id);
  const progress = new Map<string, { job_id: string }[]>();
  if (closed.length) {
    const { results } = await db.prepare(LATEST_SQL).bind(JSON.stringify(closed)).all<{ job_id: string }>();
    for (const r of results) progress.set(r.job_id, [r]);
  }
  // v3.47: and the latest PROGRESS_LIMIT entries of an open job (one more read tells whether it cut), in one round trip.
  if (open.length) {
    const pages = await db.batch(open.map((id) => db.prepare(LATEST_OPEN_SQL).bind(id, PROGRESS_LIMIT + 1)));
    pages.forEach((p, k) => progress.set(open[k], (p.results as { job_id: string }[]).reverse()));
  }
  return rows.map((r) => {
    const p = progress.get(r.id) ?? [];
    const cut = p.length > PROGRESS_LIMIT;
    return { ...shape(r, qs.get(r.id)!, flags.get(r.id) ?? [], cut ? p.slice(1) : p), ...(cut ? { progress_truncated: true } : {}) };
  });
}

const CLOSED = new Set(["done", "failed", "dead", "cancelled"]);
/** v3.44: the latest progress row of each job in JSON array ?1, through the (job_id, at) index. */
const LATEST_SQL = `SELECT ${PROGRESS_COLS} FROM job_progress WHERE rowid IN
  (SELECT (SELECT p.rowid FROM job_progress p WHERE p.job_id = j.value ORDER BY p.at DESC, p.rowid DESC LIMIT 1) FROM json_each(?1) j)`;
/** v3.47: a job list carries at most this many progress entries of an open job (its latest); GET /jobs/:id has them all. */
const PROGRESS_LIMIT = 20;
/** The latest ?2 progress rows of job ?1, newest first, on the (job_id, at) index. */
const LATEST_OPEN_SQL = `SELECT ${PROGRESS_COLS} FROM job_progress WHERE job_id = ?1 ORDER BY at DESC, rowid DESC LIMIT ?2`;

/** Text that closes a question left open when its job leaves the run (failed, completed or lease expired). */
export const CLOSED_ANSWER = "(closed: the job left this run unanswered)";

/**
 * Statements that close the open questions of the job rows carrying `jobToken`, one event each, so a job
 * back in the queue starts its next run with no open question. Run in the same batch after the job update.
 * A v3 job keeps its open questions on a retry (v3.3): only done, dead and failed (not achieved, v3.102) close them.
 */
export function closeQuestions(db: D1Database, jobToken: string, m: EventMeta): D1PreparedStatement[] {
  const qtoken = newToken();
  return [
    db.prepare(
      `UPDATE questions SET answer = ?, answered_at = ?, answered_by = ?, wtoken = ?
       WHERE answer IS NULL AND job_id IN (SELECT id FROM jobs WHERE wtoken = ? AND (flow = 'v1' OR state IN ('done', 'dead', 'failed')))`,
    ).bind(CLOSED_ANSWER, m.at, m.actor, qtoken, jobToken),
    eventFor(db, "questions", qtoken, m, "json_object('job_id', job_id)"),
  ];
}

export async function oneJob(db: D1Database, id: string) {
  const row = await db.prepare(`SELECT ${JOB_COLS} FROM jobs WHERE id = ?`).bind(id).first<JobRow>();
  if (!row) throw notFound("no such job");
  return (await withQuestions(db, [row]))[0];
}

/** v3.48: the read states from which the board or the console may retry a job. */
export const RETRYABLE = `${READ_STATE} IN ('dead', 'failed')`;

/** SQL on `jobs`: the type of the job's latest decision event, null without one. */
const DECISION = "(SELECT type FROM events WHERE subject_id = jobs.id AND type IN ('job.approved', 'job.rejected') ORDER BY id DESC LIMIT 1)";
/** SQL on `jobs`: the job's handoff was approved; an audit or fix job is created `approved`, with no decision event. */
export const APPROVED = `COALESCE(${DECISION},
  (SELECT 'job.approved' FROM events WHERE subject_id = jobs.id AND type = 'job.created' AND json_extract(data, '$.state') = 'approved'), '') = 'job.approved'`;

/** The Builder definitions a job may name (the PC refuses any other), and the same list for SQL. */
export const AGENTS = ["ops-builder", "local-builder", "agent-researcher", "agent-maker", "ui-tokens", "ui-components", "ui-layout", "ui-state", "ui-qa"] as const;
export const AGENT_SQL = `(${AGENTS.map((a) => `'${a}'`).join(", ")})`;
/** v3.120: the agents the owner talks to in a PLAN job's chat; no other new job may be PLAN. */
export const TALK_AGENTS = ["ui-tokens", "ui-components", "ui-layout", "ui-state", "ui-qa"] as const satisfies readonly (typeof AGENTS)[number][];
/**
 * v3.120, SQL on `jobs`: a section or change job, which always runs in AUTO. Not a talk job, nor an audit proposal moved
 * to a project board: those wait for the owner. Migration 0083 has the same rule.
 */
const ALWAYS_AUTO = `project_role IN ('section', 'change') AND COALESCE(requested_agent, '') NOT IN (${TALK_AGENTS.map((a) => `'${a}'`).join(", ")})
  AND NOT EXISTS (SELECT 1 FROM findings WHERE fix_job_id = jobs.id)`;
/** SQL on `jobs`: its Builder was removed from the hub (an audit job's agent is its auditor). */
export const AGENT_REMOVED = `(auditor IS NULL AND agent NOT IN ${AGENT_SQL})`;
/** SQL assignment on `jobs`: drops a requested agent that was removed, which no qualify could match. */
export const KEEP_LIVE_REQUEST = `requested_agent = CASE WHEN requested_agent IN ${AGENT_SQL} THEN requested_agent END`;

const START_STATE = `CASE WHEN flow != 'v3' THEN 'ready'
  WHEN ${DECISION} = 'job.approved' AND NOT ${AGENT_REMOVED} THEN 'approved'
  ELSE 'qualifying' END`;
/**
 * v3.48: statements that put job `id` back to its start state for a new run, while `guard` (SQL on the job row)
 * holds: v1 ready; v3 approved when its latest decision event is an approval (the handoff stands), else qualifying.
 * Attempts restart, the holder is cleared, `retries` sets auto_retries, and an event of `m` follows the row.
 * v3.120: a PLAN section or change job becomes AUTO (ALWAYS_AUTO).
 * The section the job runs logs its next finish again. `to` (an SQL state) replaces the start state, `gb` binds `guard`.
 */
export function resetJob(db: D1Database, id: string, token: string, m: EventMeta, retries: string, guard: string, to: string = START_STATE, gb: unknown[] = []): D1PreparedStatement[] {
  return [
    db.prepare(
      `UPDATE jobs SET state = ${to}, drive = CASE WHEN ${ALWAYS_AUTO} THEN 'auto' ELSE drive END, ${KEEP_LIVE_REQUEST}, attempts = 0, claimed_by = NULL, lease_expires_at = NULL, closed_at = NULL, not_met = NULL, auto_retries = ${retries}, updated_at = ?, wtoken = ?
       WHERE id = ? AND ${guard} RETURNING id`,
    ).bind(m.at, token, id, ...gb),
    eventFor(db, "jobs", token, m, JOB_DATA),
    db.prepare("UPDATE project_sections SET logged_state = NULL WHERE (project_id, key) IN (SELECT project_id, section_key FROM jobs WHERE id = ? AND wtoken = ?) AND job_id = ?").bind(id, token, id),
  ];
}

/** The job's lane, flow and state; 404 when unknown, 403 when a device of the other lane asks. */
export async function jobHead(c: Ctx, id: string): Promise<Head> {
  const cur = await c.env.DB.prepare("SELECT lane, flow, state, agent, claimed_by, requested_agent, project_id, project_role FROM jobs WHERE id = ?").bind(id).first<Head>();
  if (!cur) throw notFound("no such job");
  if (c.caller.lane && cur.lane !== c.caller.lane) throw wrongLane();
  return cur;
}
/**
 * The statements of one guarded state change on v3 job `id`: `set` applies only while the job is in `from` (one
 * state or a list) and `guard` (SQL starting with " AND ", binds `gb`) holds; the update returns the id, and an
 * event of `m` follows it.
 */
export function moveJob(db: D1Database, id: string, from: string | string[], set: string, binds: unknown[], m: EventMeta, token: string, activityAt: string | null, guard = "", gb: unknown[] = []): D1PreparedStatement[] {
  return [
    db.prepare(
      `UPDATE jobs SET ${set}, updated_at = ?, wtoken = ?, last_activity_at = COALESCE(?, last_activity_at)
       WHERE id = ? AND flow = 'v3' AND state IN (SELECT value FROM json_each(?))${guard} RETURNING id`,
    ).bind(...binds, m.at, token, activityAt, id, JSON.stringify([from].flat()), ...gb),
    eventFor(db, "jobs", token, m, JOB_DATA),
  ];
}

/** An audited change: its progress text, and the condition on `jobs` (SQL starting with " AND ", binds `gb`) that still has to hold when it is written. */
export interface Audited { text: string; guard: string; gb: unknown[] }

/**
 * Runs one guarded state change on job `id`: `set` applies only while the job is in `from` (one state or a list);
 * 409 bad_state otherwise. `extra` statements run in the same batch and act only when the job row carries the token.
 */
export async function transition(c: Ctx, id: string, from: string | string[], set: string, binds: unknown[], type: string, audit?: Audited, extra?: (token: string) => D1PreparedStatement[]): Promise<Response> {
  const cur = await jobHead(c, id);
  const froms = [from].flat();
  if (cur.flow !== "v3" || !froms.includes(cur.state)) throw badState(`the job is ${cur.state}, not ${froms.join(" or ")}`);
  const db = c.env.DB;
  const token = newToken();
  const [upd] = await db.batch([
    ...moveJob(db, id, from, set, binds, meta(c, type), token, activity(c), audit?.guard, audit?.gb),
    ...(audit ? [auditRow(db, c, audit.text, "jobs", token)] : []),
    ...(extra?.(token) ?? []),
    ...conciergeLog(db, c, "jobs", token),
  ]);
  if (upd.results.length === 0) throw badState(`the job is no longer ${froms.join(" or ")}`);
  return json(await oneJob(db, id));
}

/** Optional `pr_urls` of a v3 job write: [bound-as-flag, JSON]; a v1 job has no list (422). */
export function prUrlsParam(b: Record<string, unknown>, flow: string): { set: string; binds: unknown[] } | null {
  if (b.pr_urls === undefined) return null;
  const list = prUrls(b.pr_urls);
  if (flow !== "v3") throw new HttpError(422, "bad_body", "pr_urls is for v3 jobs");
  return { set: "pr_urls = ?", binds: [JSON.stringify(list)] };
}

export const STAGES = ["qualifying", "approved", "audit"] as const;

export function deviceId(caller: Caller): string {
  if (!caller.deviceId) throw notFound();
  return caller.deviceId;
}

export interface Head { lane: string; flow: string; state: string; agent: string | null; claimed_by: string | null; requested_agent: string | null; project_id: string | null; project_role: string | null }
export interface LeaseChange { set: string; binds: unknown[]; /** An extra condition on the job row, ANDed into the update (with its binds): a lost race is a lost lease. */ guard?: string; guardBinds?: unknown[]; extra?: (token: string) => D1PreparedStatement[] }

/**
 * Runs a lease operation on job `id` for the calling device. `plan` sees the job's flow and state and returns the
 * SQL SET list (bound to `binds`) and `extra` statements that run in the same batch after the job update and only
 * act when the job row carries the token. The job must be held by this device: claimed, questions, running,
 * qualifying or building under a live lease, or review (outside the lease timer, so only the holder is checked),
 * and still in the state `plan` saw. With `orDone`, a done job held by this device also passes (progress only).
 */
export async function leaseOp(c: Ctx, type: string, plan: (cur: Head) => LeaseChange, orDone = false): Promise<Response> {
  const [id] = c.params;
  const db = c.env.DB;
  const cur = await jobHead(c, id);
  const p = plan(cur);
  const token = newToken();
  const now = iso(c.now);
  const [upd] = await db.batch([
    db.prepare(
      `UPDATE jobs SET ${p.set}, updated_at = ?, wtoken = ?, last_activity_at = ?
       WHERE id = ? AND claimed_by = ? AND state = ? AND state IN ('claimed', 'questions', 'running', 'qualifying', 'building', 'review'${orDone ? ", 'done'" : ""})
         AND (state IN ('review', 'done') OR lease_expires_at > ?)${p.guard ? ` AND ${p.guard}` : ""}
       RETURNING id`,
    ).bind(...p.binds, now, token, now, id, deviceId(c.caller), cur.state, now, ...(p.guardBinds ?? [])),
    eventFor(db, "jobs", token, meta(c, type), JOB_DATA),
    ...(p.extra?.(token) ?? []),
  ]);
  if (upd.results.length === 0) throw leaseLost();
  return json(await oneJob(db, id));
}

/**
 * v3.18: statements that record each GitHub PR url of a job write in job_prs (opened_at = now), only when the job
 * row carries `token` (the write went through). A url already recorded keeps its row; free-text pr_url is skipped.
 */
export function recordPrs(db: D1Database, id: string, token: string, now: string, urls: unknown[]): D1PreparedStatement[] {
  const good = [...new Set(urls.filter((u): u is string => typeof u === "string" && PR_URL.test(u)))];
  return good.map((u) =>
    db.prepare(
      `INSERT OR IGNORE INTO job_prs (url, job_id, repo, lane, opened_at, state)
       SELECT ?, id, ?, lane, ?, 'open' FROM jobs WHERE id = ? AND wtoken = ?`,
    ).bind(u, u.slice(19, u.indexOf("/pull/")), now, id, token),
  );
}

/** Marks PRs of the caller's lane merged, only when the job row carries `token`. */
export const mergedPrs = (db: D1Database, id: string, token: string, now: string, urls: string[]) =>
  db.prepare(
    `UPDATE job_prs SET state = 'merged', merged_at = COALESCE(merged_at, ?1), closed_at = COALESCE(closed_at, ?1)
     WHERE url IN (SELECT value FROM json_each(?2)) AND state != 'merged' AND lane = (SELECT lane FROM jobs WHERE id = ?3 AND wtoken = ?4)`,
  ).bind(now, JSON.stringify(urls), id, token);

/** SQL over a job_prs row: the PR is not settled (neither merged nor dropped with a reason). */
export const UNSETTLED = "state != 'merged' AND dropped_at IS NULL";
/**
 * SQL (one row, in a query on `jobs`): `total` and `urls` (a JSON list): the job's PRs, from pr_url (free text: only one
 * recordPrs recorded), pr_urls and its job_prs rows together; `open`: a JSON list of those not settled; `kept`: how many are not dropped. `given` and `settled` are SQL of JSON url lists: PRs this write adds, and PRs it settles.
 */
export const jobPrs = (given = "'[]'", settled = "'[]'") => `SELECT COUNT(*) AS total, json_group_array(u.url) AS urls,
    json_group_array(u.url) FILTER (WHERE NOT EXISTS (SELECT 1 FROM job_prs s WHERE s.url = u.url AND NOT (${UNSETTLED})) AND u.url NOT IN (SELECT value FROM json_each(${settled}))) AS open,
    COUNT(*) FILTER (WHERE NOT EXISTS (SELECT 1 FROM job_prs s WHERE s.url = u.url AND s.state != 'merged' AND s.dropped_at IS NOT NULL)) AS kept
  FROM (SELECT url FROM job_prs WHERE url = jobs.pr_url UNION SELECT value FROM json_each(COALESCE(jobs.pr_urls, '[]')) UNION SELECT url FROM job_prs WHERE job_id = jobs.id
    UNION SELECT value FROM json_each(${given})) u`;

/** v3.101: SQL on `jobs`: the after-merge items without a passing proof, as a JSON list (the same rule as opsctl's proof.py). */
export const AFTER_MERGE_OPEN = `(SELECT json_group_array(a.value) FROM json_each(jobs.after_merge) a WHERE NOT EXISTS (SELECT 1 FROM job_proofs f
  WHERE f.job_id = jobs.id AND f.step = a.value AND f.kind NOT IN ('test-red', 'rerun')
    AND (f.exit_code = 0 OR (f.exit_code IS NULL AND f.link IS NOT NULL AND f.kind IN ('screenshot', 'file', 'commit')))))`;
/** v3.101: SQL on `jobs`: no after-merge item is open. */
export const AFTER_MERGE_PROVEN = `(jobs.after_merge = '[]' OR ${AFTER_MERGE_OPEN} = '[]')`;
/** v3.101: SQL on `jobs`: no after-merge item holds `done`: none is open, or every PR of the job was dropped, so nothing shipped. A write that merges a PR uses AFTER_MERGE_PROVEN. */
export const AFTER_MERGE_CLEAR = `(${AFTER_MERGE_PROVEN} OR (SELECT p.total > 0 AND p.kept = 0 FROM (${jobPrs()}) p))`;

/** v3.101: a list of proof step keys, "1".."999" or "done:1".."done:999", each once. */
export function afterMergeKeys(v: unknown, name: string): string[] {
  if (!Array.isArray(v) || v.length > 100 || v.some((k) => typeof k !== "string" || !/^(done:)?[1-9]\d{0,2}$/.test(k)) || new Set(v).size !== v.length) {
    throw badBody(`${name} must be a list of at most 100 different step keys: 1..999 or done:1..done:999`);
  }
  return v as string[];
}

/** SQL on `jobs`: a valid agent, tier and mode, as approval needs. */
export const BUILD_SET = `agent IN ${AGENT_SQL} AND tier IN ('opus', 'sonnet') AND mode IN ('light', 'critical')`;

/** Contract v3.25: who drives a job: the owner with its Qualifier (plan) or the agents (auto). */
export const DRIVES = ["plan", "auto"] as const;
/** v3.25: the states in which the owner may take a job's drive to AUTO. */
export const DRIVE_STATES = ["draft", "qualifying", "needs_answers", "awaiting_approval"];

/** A lane device's own token: an agent or the listener, not a console turn. */
export const isDevice = (c: Ctx): boolean => c.caller.kind === "device" && !c.caller.console;

/** v3.25: a console event turn acts for no one; the routes the owner keeps for himself refuse it. */
export function ownerTurnOnly(c: Ctx, what: string): void {
  if (c.caller.console && c.caller.turnKind !== "owner") throw forbidden(`only the owner ${what}; a console event turn may not`);
}

/** v3.25: a PLAN Qualifier reads the owner's chat messages (opsctl job chat) before it asks or qualifies; 409 otherwise. */
export async function noUnreadChat(db: D1Database, id: string): Promise<void> {
  const r = await db.prepare(`SELECT 1 FROM jobs WHERE id = ? AND ${PLAN_UNREAD}`).bind(id).first();
  if (r) throw badState("an owner chat message is unread: read it with opsctl job chat first");
}

/** A lane device or a console event turn: the owner is not the one who asks. */
export const withoutOwner = (c: Ctx): boolean => !!c.caller.deviceId || (!!c.caller.console && c.caller.turnKind !== "owner");

/** v3.25: on a PLAN job a lane device or a console event turn never decides for the owner (403 forbidden). */
export function ownerOnPlan(c: Ctx, drive: string | null | undefined, what: string): void {
  if (drive === "plan" && withoutOwner(c)) throw forbidden(`only the owner ${what} a PLAN job`);
}

/** How a job is built: light (no reviewers) or critical. A builder may raise it, never lower it. */
export const MODES = ["light", "critical"] as const;
