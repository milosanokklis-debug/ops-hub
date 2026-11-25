import { eventFor, newToken } from "../events";
import { HttpError, json, notFound } from "../http";
import { jsonBody, type Ctx, type Route } from "../router";
import { requestReplan } from "../replan";
import { badBody, bool, int, isoTime, LANES, oneOf, onlyKeys, reqStr, str } from "../validate";

const REPLAN_DUE_MS = 72 * 3_600_000;

const SOURCES = ["canvas", "gmail", "scholarship", "manual"] as const;
const KINDS = ["homework", "email", "application", "personal"] as const;
const STATUSES = ["open", "in_progress", "done", "dropped"] as const;
export const COLS = "id, source, source_id, lane, kind, title, url, due_at, estimate_min, status, important, meta";

export interface TaskRow { id: string; source: string; source_id: string; lane: string; kind: string; title: string; url: string | null; due_at: string | null; estimate_min: number | null; status: string; important: number; meta: string }

export const toTask = (r: TaskRow) => ({ ...r, important: r.important === 1, meta: JSON.parse(r.meta) as Record<string, unknown> });

export const wrongLane = () => new HttpError(403, "wrong_lane", "this device's lane does not match");

export function checkLane(c: Ctx, lane: string) {
  if (c.caller.lane && c.caller.lane !== lane) throw wrongLane();
}

/** JSON with object keys sorted, so the same meta in another key order is not a change. */
function stableJson(v: unknown): string {
  const sort = (x: unknown): unknown =>
    Array.isArray(x) ? x.map(sort) : x && typeof x === "object" ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, sort((x as Record<string, unknown>)[k])])) : x;
  return JSON.stringify(sort(v));
}

const nullable = <T>(v: unknown, f: (v: unknown) => T): T | null => (v === null || v === undefined ? null : f(v));

function parseTask(b: Record<string, unknown>) {
  onlyKeys(b, ["source", "source_id", "lane", "kind", "title", "url", "due_at", "estimate_min", "status", "important", "meta"]);
  const meta = b.meta ?? {};
  if (typeof meta !== "object" || meta === null || Array.isArray(meta)) throw badBody("meta must be an object");
  return {
    source: oneOf(b.source, "source", SOURCES),
    source_id: reqStr(b.source_id, "source_id", 500),
    lane: oneOf(b.lane, "lane", LANES),
    kind: oneOf(b.kind, "kind", KINDS),
    title: reqStr(b.title, "title", 1000),
    url: str(b.url, "url", { nullable: true, optional: true, max: 2000 }) ?? null,
    due_at: nullable(b.due_at, (v) => isoTime(v, "due_at")),
    estimate_min: nullable(b.estimate_min, (v) => int(v, "estimate_min")),
    status: oneOf(b.status, "status", STATUSES),
    important: bool(b.important, "important"),
    meta: stableJson(meta),
  };
}

/** v2.1: an upsert never moves a done or dropped task back to open or in_progress. */
const KEEP_CLOSED = "CASE WHEN tasks.status IN ('done', 'dropped') AND excluded.status IN ('open', 'in_progress') THEN tasks.status ELSE excluded.status END";

async function upsert(c: Ctx): Promise<Response> {
  const t = parseTask(jsonBody(c));
  checkLane(c, t.lane);
  const db = c.env.DB;
  const existing = await db.prepare("SELECT lane, estimate_min FROM tasks WHERE source = ? AND source_id = ?").bind(t.source, t.source_id).first<{ lane: string; estimate_min: number | null }>();
  if (existing) checkLane(c, existing.lane);
  const at = new Date(c.now).toISOString();
  const token = newToken();
  const [, , sel] = await db.batch([
    // Only a real change touches the row (and so gets the token and an event): repeating the call changes nothing.
    db.prepare(
      `INSERT INTO tasks (id, source, source_id, lane, kind, title, url, due_at, estimate_min, status, important, meta, created_at, updated_at, wtoken)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?13, ?14)
       ON CONFLICT (source, source_id) DO UPDATE SET
         lane = excluded.lane, kind = excluded.kind, title = excluded.title, url = excluded.url, due_at = excluded.due_at,
         estimate_min = excluded.estimate_min, status = ${KEEP_CLOSED}, important = excluded.important, meta = excluded.meta,
         updated_at = excluded.updated_at, wtoken = excluded.wtoken
       WHERE (?15 IS NULL OR tasks.lane = ?15)
         AND (tasks.lane IS NOT excluded.lane OR tasks.kind IS NOT excluded.kind OR tasks.title IS NOT excluded.title
           OR tasks.url IS NOT excluded.url OR tasks.due_at IS NOT excluded.due_at OR tasks.estimate_min IS NOT excluded.estimate_min
           OR tasks.status IS NOT ${KEEP_CLOSED} OR tasks.important IS NOT excluded.important OR tasks.meta IS NOT excluded.meta)`,
    ).bind(crypto.randomUUID(), t.source, t.source_id, t.lane, t.kind, t.title, t.url, t.due_at, t.estimate_min, t.status, t.important ? 1 : 0, t.meta, at, token, c.caller.lane),
    eventFor(db, "tasks", token, { at, actor: c.caller.actor, type: "task.upserted" }, "json_object('status', status, 'title', title)"),
    db.prepare(`SELECT ${COLS} FROM tasks WHERE source = ? AND source_id = ?`).bind(t.source, t.source_id),
    // v2.5: every call counts as the source being seen, no-op calls included.
    db.prepare("INSERT INTO intake_seen (source, last_seen_at) VALUES (?, ?) ON CONFLICT (source) DO UPDATE SET last_seen_at = excluded.last_seen_at").bind(t.source, at),
  ]);
  const row = (sel.results as TaskRow[])[0];
  checkLane(c, row.lane);
  // v2.3 replan triggers.
  const open = row.status === "open" || row.status === "in_progress";
  if (!existing && open && row.due_at && Date.parse(row.due_at) > c.now && Date.parse(row.due_at) - c.now < REPLAN_DUE_MS) await requestReplan(c.env, c.waitUntil, row.id, "new_due_soon", c.caller.actor, c.now);
  else if (existing && open && existing.estimate_min !== row.estimate_min) await requestReplan(c.env, c.waitUntil, row.id, "estimate_changed", c.caller.actor, c.now);
  return json(toTask(row));
}

async function list(c: Ctx): Promise<Response> {
  const q = c.url.searchParams;
  onlyKeys(Object.fromEntries(q), ["status", "kind", "lane", "important", "due_before"]);
  const where: string[] = [];
  const binds: unknown[] = [];
  const add = (sql: string, v: unknown) => (where.push(sql), binds.push(v));
  if (q.has("lane")) {
    const lane = oneOf(q.get("lane"), "lane", LANES);
    checkLane(c, lane);
    add("lane = ?", lane);
  } else if (c.caller.lane) add("lane = ?", c.caller.lane);
  if (q.has("status")) add("status = ?", oneOf(q.get("status"), "status", STATUSES));
  if (q.has("kind")) add("kind = ?", oneOf(q.get("kind"), "kind", KINDS));
  if (q.has("important")) add("important = ?", oneOf(q.get("important"), "important", ["true", "false"]) === "true" ? 1 : 0);
  if (q.has("due_before")) add("due_at IS NOT NULL AND due_at < ?", isoTime(q.get("due_before")!.replace(" ", "+"), "due_before"));
  const sql = `SELECT ${COLS} FROM tasks ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY due_at IS NULL, due_at, id LIMIT 1000`;
  const { results } = await c.env.DB.prepare(sql).bind(...binds).all<TaskRow>();
  return json(results.map(toTask));
}

async function patch(c: Ctx): Promise<Response> {
  const [id] = c.params;
  const b = jsonBody(c);
  onlyKeys(b, ["status", "estimate_min", "due_at"]);
  if (Object.keys(b).length === 0) throw badBody("give at least one of status, estimate_min, due_at");
  const db = c.env.DB;
  const cur = await db.prepare("SELECT lane FROM tasks WHERE id = ?").bind(id).first<{ lane: string }>();
  if (!cur) throw notFound("no such task");
  checkLane(c, cur.lane);
  const sets: string[] = [];
  const binds: unknown[] = [];
  const changed: string[] = [];
  const set = (col: string, v: unknown) => (sets.push(`${col} = ?`), binds.push(v), changed.push(`${col} IS NOT ?`), binds.length);
  if ("status" in b) set("status", oneOf(b.status, "status", STATUSES));
  if ("estimate_min" in b) set("estimate_min", nullable(b.estimate_min, (v) => int(v, "estimate_min")));
  if ("due_at" in b) set("due_at", nullable(b.due_at, (v) => isoTime(v, "due_at")));
  const at = new Date(c.now).toISOString();
  const token = newToken();
  const vals = [...binds];
  const [, , sel] = await db.batch([
    db.prepare(`UPDATE tasks SET ${sets.join(", ")}, updated_at = ?, wtoken = ? WHERE id = ? AND lane = ? AND (${changed.join(" OR ")})`).bind(...vals, at, token, id, cur.lane, ...vals),
    eventFor(db, "tasks", token, { at, actor: c.caller.actor, type: "task.patched" }, "json_object('status', status, 'estimate_min', estimate_min, 'due_at', due_at)"),
    db.prepare(`SELECT ${COLS} FROM tasks WHERE id = ?`).bind(id),
  ]);
  const row = (sel.results as TaskRow[])[0];
  checkLane(c, row.lane); // the task may have moved lanes between the read and the update
  return json(toTask(row));
}

export const taskRoutes: Route[] = [
  { method: "POST", pattern: /^\/tasks\/upsert$/, bases: ["device", "person"], handler: upsert },
  { method: "GET", pattern: /^\/tasks$/, bases: ["device", "person"], handler: list },
  { method: "PATCH", pattern: /^\/tasks\/([^/]+)$/, bases: ["device", "person"], handler: patch },
];
