/**
 * Contract v3.25: a PLAN job's chat between the owner and its Qualifier. The owner (any person caller) writes from
 * draft to awaiting_approval; the device that last claimed the job's qualifying stage appends the Qualifier's output.
 */
import { iso } from "../time";
import { eventFor, newToken } from "../events";
import { HttpError, json, notFound } from "../http";
import { jsonBody, type Ctx, type Route } from "../router";
import { int, oneOf, onlyKeys, reqStr, str } from "../validate";
import { seqParam } from "./console-shared";
import { badState, deviceId, DRIVE_STATES, forbidden, JOB_DATA, jobHead, meta } from "./jobs/shared";
import { wrongLane } from "./tasks";

const bad = (detail: string) => new HttpError(422, "bad_body", detail);
const MAX_BATCH = 100;
const MAX_BODY = 16 * 1024;
const COLS = "seq, job_id, role, kind, body, actor, created_at";
interface ChatRow { seq: number; job_id: string; role: string; kind: string; body: string; actor: string | null; created_at: string }
const shape = (m: ChatRow) => ({ ...m, body: JSON.parse(m.body) as Record<string, unknown> });

async function summary(db: D1Database, id: string) {
  return db.prepare(
    `SELECT COALESCE((SELECT MAX(seq) FROM job_messages m WHERE m.job_id = jobs.id), 0) AS last_seq,
       (SELECT COUNT(*) FROM job_messages m WHERE m.job_id = jobs.id AND m.role = 'owner' AND m.seq > jobs.chat_read_seq) AS unread_owner,
       chat_read_seq AS read_seq
     FROM jobs WHERE id = ?`,
  ).bind(id).first<{ last_seq: number; unread_owner: number; read_seq: number }>();
}

/** GET (person, or a device of the job's lane): forward from `after`, or the newest before `before`, oldest first. */
async function list(c: Ctx): Promise<Response> {
  const q = Object.fromEntries(c.url.searchParams);
  onlyKeys(q, ["after", "before", "limit"]);
  const after = seqParam(q.after, "after", 0, 2 ** 53);
  const before = seqParam(q.before, "before", 0, 2 ** 53);
  if (after !== null && before !== null) throw bad("send after or before, not both");
  const limit = seqParam(q.limit, "limit", 1, 500) ?? 200;
  const id = c.params[0];
  await jobHead(c, id);
  const db = c.env.DB;
  const rows = after !== null
    ? (await db.prepare(`SELECT ${COLS} FROM job_messages WHERE job_id = ? AND seq > ? ORDER BY seq LIMIT ?`).bind(id, after, limit).all<ChatRow>()).results
    : (await db.prepare(`SELECT ${COLS} FROM job_messages WHERE job_id = ? AND (? IS NULL OR seq < ?) ORDER BY seq DESC LIMIT ?`)
      .bind(id, before, before, limit).all<ChatRow>()).results.reverse();
  return json(rows.map(shape));
}

/**
 * The owner's message. needs_answers: it also answers every open owner question; awaiting_approval: it rejects the
 * handoff with the text as the note. Either way the job goes back to qualifying, in the same batch.
 */
async function post(c: Ctx): Promise<Response> {
  const b = jsonBody(c);
  onlyKeys(b, ["text"]);
  const text = reqStr(b.text, "text", 20_000);
  const id = c.params[0];
  const db = c.env.DB;
  const cur = await db.prepare("SELECT flow, state, drive FROM jobs WHERE id = ?").bind(id).first<{ flow: string; state: string; drive: string }>();
  if (!cur) throw notFound("no such job");
  if (cur.flow !== "v3" || cur.drive !== "plan") throw badState("only a PLAN job has a chat");
  if (!DRIVE_STATES.includes(cur.state)) throw badState(`the chat of a ${cur.state} job is read-only`);
  const m = meta(c, "job.qualifying");
  // Every statement holds only while the job is still in the state read above (one D1 batch is one transaction).
  const still = "EXISTS (SELECT 1 FROM jobs WHERE id = ? AND state = ? AND drive = 'plan')";
  const insert = db.prepare(
    `INSERT INTO job_messages (job_id, role, kind, body, actor, created_at) SELECT ?, 'owner', 'text', ?, ?, ? WHERE ${still} RETURNING ${COLS}`,
  ).bind(id, JSON.stringify({ text }), m.actor, m.at, id, cur.state);
  const jtoken = newToken();
  const back = (type: string, set: string, binds: unknown[], guard = "1") => [
    db.prepare(
      `UPDATE jobs SET state = 'qualifying', claimed_by = NULL, lease_expires_at = NULL, ${set}updated_at = ?, wtoken = ?
       WHERE id = ? AND state = ? AND drive = 'plan' AND ${guard}`,
    ).bind(...binds, m.at, jtoken, id, cur.state),
    eventFor(db, "jobs", jtoken, { ...m, type }, JOB_DATA),
  ];
  const effects: D1PreparedStatement[] = [];
  if (cur.state === "needs_answers") {
    const qtoken = newToken();
    effects.push(
      db.prepare(`UPDATE questions SET answer = ?, answered_at = ?, answered_by = ?, wtoken = ? WHERE job_id = ? AND answer IS NULL AND audience = 'owner' AND ${still}`)
        .bind(text.slice(0, 10_000), m.at, m.actor, qtoken, id, id, cur.state),
      eventFor(db, "questions", qtoken, { ...m, type: "question.answered" }, "json_object('job_id', job_id)"),
      ...back("job.qualifying", "", [], "NOT EXISTS (SELECT 1 FROM questions WHERE job_id = jobs.id AND answer IS NULL AND audience = 'owner')"),
    );
  } else if (cur.state === "awaiting_approval") {
    effects.push(...back("job.rejected", "decision_note = ?, ", [text.slice(0, 10_000)]));
  }
  const [ins] = await db.batch([insert, ...effects]);
  const row = (ins.results as ChatRow[])[0];
  if (!row) throw badState(`the job is no longer ${cur.state}`);
  return json(shape(row), 201);
}

/** The job's lane and chat device; 403 unless the caller is the device that last claimed its qualifying stage. */
async function chatDevice(c: Ctx): Promise<{ id: string; me: string; drive: string }> {
  const id = c.params[0];
  const me = deviceId(c.caller);
  const row = await c.env.DB.prepare("SELECT lane, drive, chat_device_id FROM jobs WHERE id = ?").bind(id)
    .first<{ lane: string; drive: string; chat_device_id: string | null }>();
  if (!row) throw notFound("no such job");
  if (row.lane !== c.caller.lane) throw wrongLane();
  if (row.chat_device_id !== me) throw forbidden("only the device that last claimed the job's qualifying stage writes its chat");
  return { id, me, drive: row.drive };
}

/** The chat device appends the Qualifier's output; a repeated id from the same device is stored once. */
async function append(c: Ctx): Promise<Response> {
  const b = jsonBody(c);
  onlyKeys(b, ["messages"]);
  if (!Array.isArray(b.messages) || b.messages.length < 1 || b.messages.length > MAX_BATCH) throw bad(`messages must be an array of 1 to ${MAX_BATCH}`);
  const msgs = b.messages.map((m: unknown, i: number) => {
    if (!m || typeof m !== "object" || Array.isArray(m)) throw bad(`messages[${i}] must be an object`);
    const o = m as Record<string, unknown>;
    onlyKeys(o, ["kind", "body", "id"]);
    const kind = oneOf(o.kind, `messages[${i}].kind`, ["text", "tool", "status", "error"] as const);
    if (!o.body || typeof o.body !== "object" || Array.isArray(o.body)) throw bad(`messages[${i}].body must be a JSON object`);
    const body = JSON.stringify(o.body);
    if (new TextEncoder().encode(body).length > MAX_BODY) throw bad(`messages[${i}].body is over 16 KB`);
    return { kind, body, id: str(o.id, `messages[${i}].id`, { optional: true, max: 100 }) ?? null };
  });
  const { id, me, drive } = await chatDevice(c);
  if (drive !== "plan") throw badState("only a PLAN job has a chat");
  const db = c.env.DB;
  const at = iso(c.now);
  await db.batch(msgs.map((m) => db.prepare(
    `INSERT INTO job_messages (job_id, role, kind, body, actor, created_at, run_id, client_id)
     SELECT ?, 'qualifier', ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM jobs WHERE id = ? AND chat_device_id = ?)
     ON CONFLICT (job_id, run_id, client_id) WHERE client_id IS NOT NULL DO NOTHING`,
  ).bind(id, m.kind, m.body, c.caller.actor, at, me, m.id, id, me)));
  return json(await summary(db, id));
}

/** The chat device marks the owner's messages up to `seq` as read (never backwards, never past the last message). */
async function read(c: Ctx): Promise<Response> {
  const b = jsonBody(c);
  onlyKeys(b, ["seq"]);
  const seq = int(b.seq, "seq", 0);
  const { id, me } = await chatDevice(c);
  const db = c.env.DB;
  await db.prepare(
    `UPDATE jobs SET chat_read_seq = MAX(chat_read_seq, MIN(?, (SELECT COALESCE(MAX(seq), 0) FROM job_messages WHERE job_id = jobs.id)))
     WHERE id = ? AND chat_device_id = ?`,
  ).bind(seq, id, me).run();
  return json(await summary(db, id));
}

export const jobChatRoutes: Route[] = [
  { method: "GET", pattern: /^\/jobs\/([^/]+)\/chat$/, bases: ["device", "person"], handler: list },
  { method: "POST", pattern: /^\/jobs\/([^/]+)\/chat$/, bases: ["person"], handler: post },
  { method: "POST", pattern: /^\/queue\/([^/]+)\/chat$/, bases: ["device"], handler: append },
  { method: "POST", pattern: /^\/queue\/([^/]+)\/chat\/read$/, bases: ["device"], handler: read },
];
