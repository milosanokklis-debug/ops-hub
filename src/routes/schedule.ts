import { eventDirect } from "../events";
import { json } from "../http";
import { applyProgress, parseProgress } from "../progress";
import { jsonBody, type Ctx, type Route } from "../router";
import { loadSettings } from "../settings";
import { hhmm, iso, localDate } from "../time";
import { badBody, isoTime, onlyKeys, reqStr, str } from "../validate";

const MAX_WINDOW_MS = 31 * 24 * 3_600_000;
const MAX_ITEMS = 500;
const H = 3_600_000;

interface BlockRow { id: string; start_at: string; end_at: string; title: string; task_ids: string; job_id: string | null; lane: string; checked_at: string | null }
const toBlock = (r: BlockRow) => ({ ...r, task_ids: JSON.parse(r.task_ids) as string[] });

function arr(v: unknown, name: string): unknown[] {
  if (!Array.isArray(v)) throw badBody(`${name} must be an array`);
  if (v.length > MAX_ITEMS) throw badBody(`${name} may hold at most ${MAX_ITEMS} items`);
  return v;
}

function obj(v: unknown, name: string): Record<string, unknown> {
  if (!v || typeof v !== "object" || Array.isArray(v)) throw badBody(`${name} must be an object`);
  return v as Record<string, unknown>;
}

function span(o: Record<string, unknown>, name: string, from: string, to: string) {
  const start = isoTime(o.start_at, `${name}.start_at`);
  const end = isoTime(o.end_at, `${name}.end_at`);
  if (start >= end) throw badBody(`${name}.start_at must be before end_at`);
  if (start < from || start >= to) throw badBody(`${name} must start inside [from, to)`);
  return { start, end };
}

async function putSchedule(c: Ctx): Promise<Response> {
  const b = jsonBody(c);
  onlyKeys(b, ["from", "to", "blocks", "events"]);
  const from = isoTime(b.from, "from");
  const to = isoTime(b.to, "to");
  if (from >= to) throw badBody("from must be before to");
  if (Date.parse(to) - Date.parse(from) > MAX_WINDOW_MS) throw badBody("from and to may be at most 31 days apart");
  const seen = new Set<string>();
  const blocks = arr(b.blocks, "blocks").map((x, i) => {
    const o = obj(x, `blocks[${i}]`);
    onlyKeys(o, ["id", "start_at", "end_at", "title", "task_ids", "job_id"]);
    const id = reqStr(o.id, `blocks[${i}].id`, 500);
    if (seen.has(id)) throw badBody(`duplicate block id ${id}`);
    seen.add(id);
    const { start, end } = span(o, `blocks[${i}]`, from, to);
    const taskIds = arr(o.task_ids ?? [], `blocks[${i}].task_ids`).map((t) => reqStr(t, `blocks[${i}].task_ids[]`, 200));
    const jobId = str(o.job_id, `blocks[${i}].job_id`, { optional: true, nullable: true, max: 200 }) ?? null;
    return { id, start, end, title: reqStr(o.title, `blocks[${i}].title`, 1000), taskIds, jobId };
  });
  const events = arr(b.events, "events").map((x, i) => {
    const o = obj(x, `events[${i}]`);
    onlyKeys(o, ["start_at", "end_at", "title"]);
    const { start, end } = span(o, `events[${i}]`, from, to);
    return { start, end, title: reqStr(o.title, `events[${i}].title`, 1000) };
  });
  const db = c.env.DB;
  const at = iso(c.now);
  await db.batch([
    db.prepare("DELETE FROM blocks WHERE start_at >= ? AND start_at < ? AND id NOT IN (SELECT value FROM json_each(?))").bind(from, to, JSON.stringify([...seen])),
    // A kept block keeps checked_at, so a re-sync never repeats its progress check.
    db.prepare(
      `INSERT INTO blocks (id, start_at, end_at, title, task_ids, job_id, lane)
       SELECT json_extract(value, '$.id'), json_extract(value, '$.start'), json_extract(value, '$.end'), json_extract(value, '$.title'),
         json_extract(value, '$.task_ids'), json_extract(value, '$.job_id'), CASE WHEN json_extract(value, '$.job_id') IS NULL THEN 'personal' ELSE 'work' END
       FROM json_each(?) WHERE true
       ON CONFLICT (id) DO UPDATE SET start_at = excluded.start_at, end_at = excluded.end_at, title = excluded.title,
         task_ids = excluded.task_ids, job_id = excluded.job_id, lane = excluded.lane`,
    ).bind(JSON.stringify(blocks.map((x) => ({ id: x.id, start: x.start, end: x.end, title: x.title, task_ids: JSON.stringify(x.taskIds), job_id: x.jobId })))),
    db.prepare("DELETE FROM calendar_events WHERE start_at >= ? AND start_at < ?").bind(from, to),
    db.prepare(
      "INSERT INTO calendar_events (start_at, end_at, title) SELECT json_extract(value, '$.start'), json_extract(value, '$.end'), json_extract(value, '$.title') FROM json_each(?)",
    ).bind(JSON.stringify(events)),
    db.prepare("INSERT INTO kv (key, value) VALUES ('schedule_synced_at', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value").bind(at),
    eventDirect(db, "schedule", { at, actor: c.caller.actor, type: "schedule.synced" }, { from, to, blocks: blocks.length, events: events.length }),
  ]);
  return json({ blocks: blocks.length, events: events.length, synced_at: at });
}

async function getSchedule(c: Ctx): Promise<Response> {
  const q = c.url.searchParams;
  onlyKeys(Object.fromEntries(q), ["from", "to"]);
  const from = isoTime(q.get("from")?.replace(" ", "+"), "from");
  const to = isoTime(q.get("to")?.replace(" ", "+"), "to");
  const db = c.env.DB;
  const lane = c.caller.lane;
  const [blocks, events, synced] = await db.batch([
    db.prepare("SELECT * FROM blocks WHERE start_at >= ?1 AND start_at < ?2 AND (?3 IS NULL OR lane = ?3) ORDER BY start_at, id").bind(from, to, lane),
    db.prepare("SELECT start_at, end_at, title FROM calendar_events WHERE start_at >= ? AND start_at < ? AND ? IS NOT 'work' ORDER BY start_at, id").bind(from, to, lane),
    db.prepare("SELECT value FROM kv WHERE key = 'schedule_synced_at'"),
  ]);
  return json({
    blocks: (blocks.results as BlockRow[]).map(toBlock),
    events: events.results,
    synced_at: (synced.results as { value: string }[])[0]?.value ?? null,
  });
}

const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;

/** Open tasks with a due_at in [fromMs, toMs), the caller's lane only. */
async function openDue(db: D1Database, lane: string | null, fromMs: number, toMs: number) {
  const { results } = await db.prepare(
    `SELECT id, title, due_at FROM tasks WHERE status IN ('open', 'in_progress') AND due_at IS NOT NULL AND due_at >= ?1 AND due_at < ?2
       AND (?3 IS NULL OR lane = ?3) ORDER BY due_at, id LIMIT 1000`,
  ).bind(iso(fromMs), iso(toMs), lane).all<{ id: string; title: string; due_at: string }>();
  return results;
}

const blockItem = (b: { id: string; title: string; start_at: string; end_at: string }) => ({ type: "block", id: b.id, title: b.title, start_at: b.start_at, end_at: b.end_at });
const taskItem = (t: { id: string; title: string; due_at: string }) => ({ type: "task", id: t.id, title: t.title, due_at: t.due_at });

async function quickToday(c: Ctx): Promise<Response> {
  const db = c.env.DB;
  const tz = (await loadSettings(db)).timezone;
  const today = localDate(c.now, tz);
  const { results } = await db.prepare(
    "SELECT id, title, start_at, end_at FROM blocks WHERE start_at >= ?1 AND start_at < ?2 AND (?3 IS NULL OR lane = ?3) ORDER BY start_at, id",
  ).bind(iso(c.now - 36 * H), iso(c.now + 36 * H), c.caller.lane).all<{ id: string; title: string; start_at: string; end_at: string }>();
  const blocks = results.filter((b) => localDate(Date.parse(b.start_at), tz) === today);
  const tasks = (await openDue(db, c.caller.lane, c.now - 36 * H, c.now + 36 * H)).filter((t) => localDate(Date.parse(t.due_at), tz) === today);
  return json({ text: `Today: ${plural(blocks.length, "block")}, ${plural(tasks.length, "task")} due.`, items: [...blocks.map(blockItem), ...tasks.map(taskItem)] });
}

async function quickNext(c: Ctx): Promise<Response> {
  const db = c.env.DB;
  const b = await db.prepare("SELECT id, title, start_at, end_at FROM blocks WHERE start_at > ?1 AND (?2 IS NULL OR lane = ?2) ORDER BY start_at, id LIMIT 1")
    .bind(iso(c.now), c.caller.lane).first<{ id: string; title: string; start_at: string; end_at: string }>();
  if (!b) return json({ text: "Nothing scheduled next.", items: [] });
  const tz = (await loadSettings(db)).timezone;
  return json({ text: `Next: ${b.title} at ${hhmm(Date.parse(b.start_at), tz)}.`, items: [blockItem(b)] });
}

async function quickDue(c: Ctx): Promise<Response> {
  const tasks = await openDue(c.env.DB, c.caller.lane, c.now, c.now + 48 * H);
  return json({ text: `Due in the next 48 hours: ${tasks.length}.`, items: tasks.map(taskItem) });
}

async function progress(c: Ctx): Promise<Response> {
  const b = jsonBody(c);
  onlyKeys(b, ["answer", "minutes_left"]);
  const { answer, minutes } = parseProgress(b);
  const r = await applyProgress(c.env, c.waitUntil, c.params[0], answer, minutes, c.caller, c.now);
  return json(r.task);
}

export const scheduleRoutes: Route[] = [
  { method: "PUT", pattern: /^\/schedule$/, bases: ["person"], handler: putSchedule },
  { method: "GET", pattern: /^\/schedule$/, bases: ["device", "person"], handler: getSchedule },
  { method: "GET", pattern: /^\/quick\/today$/, bases: ["device", "person"], handler: quickToday },
  { method: "GET", pattern: /^\/quick\/next$/, bases: ["device", "person"], handler: quickNext },
  { method: "GET", pattern: /^\/quick\/due$/, bases: ["device", "person"], handler: quickDue },
  { method: "POST", pattern: /^\/tasks\/([^/]+)\/progress$/, bases: ["device", "person"], handler: progress },
  {
    method: "GET",
    pattern: /^\/intake$/,
    bases: ["device", "person"],
    handler: async (c) => json((await c.env.DB.prepare("SELECT source, last_seen_at FROM intake_seen ORDER BY source").all()).results),
  },
];
