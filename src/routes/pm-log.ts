/** Contract v3.121: the log of a board's project manager (PM) and whether it works (migration 0085). */
import type { Lane } from "../auth";
import { json } from "../http";
import { jsonBody, type Ctx, type Route } from "../router";
import { badBody, int, isoTime, oneOf, onlyKeys, reqStr, str } from "../validate";
import { loadBoard } from "./boards";
import { parsedOrNull } from "./jobs/shared";
import { readLane } from "./lane-query";

const PAGE = 30;
/** A read after an entry gives at most this many, the oldest first in line; the next read gives the rest. */
const NEW_LIMIT = 100;
const MAX_STEPS = 20;
const MAX_LINE = 300;
const MAX_AHEAD_MS = 600_000;
/** The outcomes each step may have; an ended or dropped step must have one. */
const OUTCOMES = { queued: [], started: [], ended: ["done", "failed", "stopped", "unknown"], dropped: ["gone", "returned", "capped", "not_started"] } as const;
const STEPS = ["queued", "started", "ended", "dropped"] as const;
const HOLDS = ["login", "usage", "blocked", "retry"] as const;

type Body = Record<string, unknown>;

function object(v: unknown, name: string, keys: string[]): Body {
  if (!v || typeof v !== "object" || Array.isArray(v)) throw badBody(`${name} must be an object`);
  onlyKeys(v as Body, keys);
  return v as Body;
}

/** A time of the listener's clock. One far ahead would hold back every later state. */
function pastTime(c: Ctx, v: unknown, name: string): string {
  const at = isoTime(v, name);
  if (Date.parse(at) > c.now + MAX_AHEAD_MS) throw badBody(`${name} is in the future`);
  return at;
}

const kindOf = (v: unknown, name: string): string => {
  const kind = reqStr(v, name, 40);
  if (!/^[a-z][a-z-]*$/.test(kind)) throw badBody(`${name} must be a short lower-case word`);
  return kind;
};

function stepBody(c: Ctx, v: unknown): unknown[] {
  const b = object(v, "a step", ["step", "event", "kind", "line", "job_id", "run_key", "outcome", "started_at", "at"]);
  const step = oneOf(b.step, "step", STEPS);
  const allowed: readonly string[] = OUTCOMES[step];
  if (!allowed.length && b.outcome !== undefined) throw badBody(`a ${step} step has no outcome`);
  if (step !== "ended" && b.started_at !== undefined) throw badBody("only an ended step has started_at");
  const at = pastTime(c, b.at, "at");
  const startedAt = b.started_at === undefined ? null : pastTime(c, b.started_at, "started_at");
  if (startedAt && startedAt > at) throw badBody("started_at is after at");
  const runKey = str(b.run_key, "run_key", { optional: true, max: 100 }) ?? null;
  if (runKey && !/^[A-Za-z0-9._:-]+$/.test(runKey)) throw badBody("run_key has a character that is not allowed");
  return [
    at, str(b.job_id, "job_id", { optional: true, nullable: true, max: 200 }) ?? null, step, reqStr(b.event, "event", 200), kindOf(b.kind, "kind"),
    reqStr(b.line, "line", MAX_LINE), runKey, allowed.length ? oneOf(b.outcome, "outcome", allowed) : null, startedAt,
  ];
}

function stateBody(c: Ctx, v: unknown): { at: string; body: string } {
  const b = object(v, "state", ["at", "running", "waiting", "runs", "runs_day", "limit", "hold"]);
  const running = b.running === null ? null : object(b.running, "running", ["event", "kind", "line", "job_id", "since"]);
  const waiting = b.waiting === null ? null : object(b.waiting, "waiting", ["count", "kind", "line", "since"]);
  if (b.runs_day !== null && !(typeof b.runs_day === "string" && /^\d{4}-\d{2}-\d{2}$/.test(b.runs_day))) throw badBody("runs_day must be YYYY-MM-DD or null");
  return {
    at: pastTime(c, b.at, "at"),
    body: JSON.stringify({
      running: running && {
        event: reqStr(running.event, "event", 200), kind: kindOf(running.kind, "kind"), line: reqStr(running.line, "line", MAX_LINE),
        job_id: str(running.job_id, "job_id", { optional: true, nullable: true, max: 200 }) ?? null, since: pastTime(c, running.since, "since"),
      },
      waiting: waiting && {
        count: int(waiting.count, "count", 1), kind: kindOf(waiting.kind, "kind"), line: reqStr(waiting.line, "line", MAX_LINE),
        since: waiting.since === null ? null : pastTime(c, waiting.since, "since"),
      },
      runs: int(b.runs, "runs"), runs_day: b.runs_day, limit: int(b.limit, "limit"), hold: b.hold === null ? null : oneOf(b.hold, "hold", HOLDS),
    }),
  };
}

/** POST /boards/:id/pm-log: the steps of the PM's events and its state, from the listener that starts it. A step already stored is left out. */
async function report(c: Ctx): Promise<Response> {
  const b = jsonBody(c);
  onlyKeys(b, ["steps", "state"]);
  const steps = b.steps === undefined ? [] : b.steps;
  if (!Array.isArray(steps) || steps.length > MAX_STEPS) throw badBody(`steps must be a list of at most ${MAX_STEPS}`);
  if (!steps.length && b.state === undefined) throw badBody("steps or state is required");
  const rows = steps.map((s) => stepBody(c, s));
  const state = b.state === undefined ? null : stateBody(c, b.state);
  const db = c.env.DB;
  const { board } = await loadBoard(db, c.params[0], c.caller.lane);
  const done = await db.batch([
    ...rows.map((r) => db.prepare(
      `INSERT INTO pm_log (lane, board_id, source, at, job_id, step, event, kind, line, run_key, outcome, started_at)
       VALUES (?, ?, 'event', ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING RETURNING seq`,
    ).bind(board.lane, board.id, ...r)),
    ...(state ? [db.prepare(
      `INSERT INTO pm_state (board_id, device_id, at, body) VALUES (?, ?, ?, ?)
       ON CONFLICT (board_id) DO UPDATE SET device_id = excluded.device_id, at = excluded.at, body = excluded.body WHERE excluded.at >= pm_state.at`,
    ).bind(board.id, c.caller.deviceId, state.at, state.body)] : []),
  ]);
  return json({ stored: done.slice(0, rows.length).filter((r) => r.results.length).length });
}

interface Where { sql: string; binds: unknown[] }

/** `before`: older than this entry. `after`: stored since this one, whatever its time. */
function cursorOf(c: Ctx, extra: string[] = []): { before: [string, number] | null; after: number | null } {
  onlyKeys(Object.fromEntries(c.url.searchParams), ["before", "after", ...extra]);
  const [before, after] = [c.url.searchParams.get("before"), c.url.searchParams.get("after")];
  if (before !== null && after !== null) throw badBody("give before or after, not both");
  const m = before === null ? null : /^(\d{1,14})-(\d{1,12})$/.exec(before);
  if ((before !== null && !m) || (after !== null && !/^\d{1,12}$/.test(after))) throw badBody("not a cursor of this log");
  return { before: m && [new Date(Number(m[1])).toISOString(), Number(m[2])], after: after === null ? null : Number(after) };
}

interface Row { seq: number; at: string; proposal: string | null; acted: number | null }

/** The entries of one board or lane (`where` on pm_log), newest first, with the cursors to the older and the newer ones. */
async function entries(c: Ctx, where: Where, { before, after }: ReturnType<typeof cursorOf>, health: D1PreparedStatement, named: boolean) {
  const db = c.env.DB;
  const page = after !== null
    ? { sql: "seq > ?", binds: [after], order: "seq", limit: NEW_LIMIT }
    : { sql: before ? "(at, seq) < (?, ?)" : "1", binds: before ?? [], order: "at DESC, seq DESC", limit: PAGE + 1 };
  const [facts, newest, found] = await db.batch([
    health,
    db.prepare(`SELECT MAX(seq) AS seq FROM pm_log WHERE ${where.sql}`).bind(...where.binds),
    db.prepare(
      `SELECT l.seq, l.board_id, ${named ? "COALESCE((SELECT title FROM projects WHERE id = l.board_id), (SELECT name FROM standing_boards WHERE id = l.board_id)) AS board_name, " : ""}
         l.at, l.source, l.job_id, COALESCE(e.text, p.text, l.line) AS text, COALESCE(e.actor, p.actor) AS actor,
         l.step, l.event, l.kind, l.run_key, l.outcome, l.started_at,
         CASE WHEN l.step = 'ended' AND l.started_at IS NOT NULL THEN EXISTS (SELECT 1 FROM pm_log a WHERE a.board_id = l.board_id AND a.at BETWEEN l.started_at AND l.at AND a.source IN ('action', 'reply')) END AS acted,
         e.read_at, e.reply_to, e.proposal
       FROM (SELECT * FROM pm_log WHERE ${where.sql} AND ${page.sql} ORDER BY ${page.order} LIMIT ${page.limit}) l
         LEFT JOIN board_entries e ON e.seq = l.entry_seq LEFT JOIN project_changes p ON p.seq = l.change_seq
       ORDER BY l.at DESC, l.seq DESC`,
    ).bind(...where.binds, ...page.binds),
  ]);
  const rows = found.results as Row[];
  const shown = after === null ? rows.slice(0, PAGE) : rows;
  const last = shown.at(-1);
  const read = after !== null && rows.length === NEW_LIMIT ? Math.max(...rows.map((r) => r.seq)) : ((newest.results[0] as { seq: number | null }).seq ?? 0);
  return {
    facts: facts.results as HealthRow[],
    entries: shown.map((r) => ({ ...r, acted: r.acted === null ? null : r.acted === 1, proposal: parsedOrNull(r.proposal) })),
    older: after === null && rows.length > PAGE && last ? `${Date.parse(last.at)}-${last.seq}` : null,
    newest: String(read),
  };
}

interface HealthRow { id: string; name: string; kind: string; state: string | null; reported_at: string | null; device_seen_at: string | null; last_run: string | null }

/** Per board of `boards` (id, name, kind): what its listener last reported, when that PC was last heard, and the PM's newest run. */
const healthQuery = (boards: string) =>
  `SELECT b.id, b.name, b.kind, s.body AS state, s.at AS reported_at, d.last_seen_at AS device_seen_at,
     (SELECT CASE step WHEN 'started' THEN json_object('started_at', at, 'ended_at', NULL, 'outcome', NULL) ELSE json_object('started_at', started_at, 'ended_at', at, 'outcome', outcome) END
      FROM pm_log WHERE board_id = b.id AND step IN ('started', 'ended') ORDER BY at DESC, seq DESC LIMIT 1) AS last_run
   FROM (${boards}) b LEFT JOIN pm_state s ON s.board_id = b.id LEFT JOIN devices d ON d.id = s.device_id`;

const healthOf = (r: HealthRow) => ({ state: parsedOrNull(r.state), reported_at: r.reported_at, device_seen_at: r.device_seen_at, last_run: parsedOrNull(r.last_run) });

/** GET /boards/:id/pm-log */
async function boardLog(c: Ctx): Promise<Response> {
  const cursor = cursorOf(c);
  const { board } = await loadBoard(c.env.DB, c.params[0], c.caller.lane);
  const health = c.env.DB.prepare(healthQuery("SELECT ? AS id, '' AS name, '' AS kind")).bind(board.id);
  const { facts, ...log } = await entries(c, { sql: "board_id = ?", binds: [board.id] }, cursor, health, false);
  return json({ board, health: healthOf(facts[0]), ...log });
}

/** GET /pm-log?lane=: the logs of every board of one lane that has a PM, together. */
async function laneLog(c: Ctx): Promise<Response> {
  const cursor = cursorOf(c, ["lane"]);
  const lane: Lane | null = readLane(c);
  if (!lane) throw badBody("lane is required");
  const health = c.env.DB.prepare(`${healthQuery(
    `SELECT id, name, 'standing' AS kind FROM standing_boards WHERE lane = ?1
     UNION ALL SELECT id, title, 'project' FROM projects WHERE lane = ?1 AND mode = 'managed' AND state <> 'archived'`,
  )} ORDER BY b.kind DESC, b.name, b.id`).bind(lane);
  const { facts, ...log } = await entries(c, { sql: "lane = ?", binds: [lane] }, cursor, health, true);
  return json({ lane, boards: facts.map((r) => ({ id: r.id, name: r.name, kind: r.kind, health: healthOf(r) })), ...log });
}

export const pmLogRoutes: Route[] = [
  { method: "POST", pattern: /^\/boards\/([^/]+)\/pm-log$/, bases: ["device"], handler: report },
  { method: "GET", pattern: /^\/boards\/([^/]+)\/pm-log$/, bases: ["device", "person"], handler: boardLog },
  { method: "GET", pattern: /^\/pm-log$/, bases: ["device", "person"], handler: laneLog },
];
