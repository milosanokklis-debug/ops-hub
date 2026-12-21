/** Contract v3.16 person routes: a person reads and drives both lanes' consoles; v3.59 adds terminals (?terminal=, 1 when absent); v3.80 an optional via "concierge" on an owner message; v3.92 the concierge console, messaged by a verified owner only. */
import { iso } from "../time";
import { HttpError, json, notFound } from "../http";
import { jsonBody, type Ctx, type Route } from "../router";
import { CONSOLE_KEYS, onlyKeys, reqStr } from "../validate";
import {
  ARCHIVE_FROM, archiveMessages, CONSUME_ALL, consoleRow, consoleStmt, consoleView, held, LAST_SEQ, listArchives, loadConsole, MAX_TERMINALS, MSG_COLS, openTerminals, seqParam,
  shapeMessage, systemMessage, terminalParam, view, type ConsoleRow, type MessageRow,
} from "./console-shared";

const bad = (detail: string) => new HttpError(422, "bad_body", detail);

/** The terminal of ?terminal= (1 when absent), after only the given other query keys. */
function queryTerminal(c: Ctx, keys: string[] = []): number {
  const q = Object.fromEntries(c.url.searchParams);
  onlyKeys(q, [...keys, "terminal"]);
  return terminalParam(q);
}

async function getConsole(c: Ctx): Promise<Response> {
  return json(await consoleView(c.env.DB, c.params[0], queryTerminal(c), c.now));
}

async function listMessages(c: Ctx): Promise<Response> {
  const q = Object.fromEntries(c.url.searchParams);
  const terminal = queryTerminal(c, ["after", "before", "limit"]);
  const after = seqParam(q.after, "after", 0, 2 ** 53);
  const before = seqParam(q.before, "before", 0, 2 ** 53);
  if (after !== null && before !== null) throw bad("send after or before, not both");
  const limit = seqParam(q.limit, "limit", 1, 500) ?? 200;
  const lane = c.params[0];
  const db = c.env.DB;
  // Forward reads go oldest first from `after`; history reads take the newest before `before` (or overall), then flip.
  const hist = `SELECT ${MSG_COLS} FROM console_messages WHERE lane = ? AND terminal = ?`;
  const read = after !== null
    ? db.prepare(`${hist} AND seq > ? ORDER BY seq LIMIT ?`).bind(lane, terminal, after, limit)
    : (before !== null
      ? db.prepare(`${hist} AND seq < ? ORDER BY seq DESC LIMIT ?`).bind(lane, terminal, before, limit)
      : db.prepare(`${hist} ORDER BY seq DESC LIMIT ?`).bind(lane, terminal, limit));
  const res = await db.batch([consoleStmt(db, lane, terminal), read]);
  consoleRow(res[0].results, terminal);
  const rows = res[1].results as MessageRow[];
  return json((after !== null ? rows : rows.reverse()).map(shapeMessage));
}

async function postMessage(c: Ctx): Promise<Response> {
  const terminal = queryTerminal(c);
  const lane = c.params[0];
  if (lane === "concierge" && !c.caller.ownerVerified) throw new HttpError(403, "not_owner", "only the verified owner messages the Concierge");
  const b = jsonBody(c);
  onlyKeys(b, ["text", "via"]);
  const text = reqStr(b.text, "text", 20_000);
  if (b.via !== undefined && b.via !== "concierge") throw bad("via must be \"concierge\"");
  // A concierge message names its owner, so every action of its turn can be logged under them.
  const body = { text, ...(b.via === undefined ? {} : { via: b.via }), ...(lane === "concierge" ? { owner: c.caller.actor.slice("person:".length) } : {}) };
  const db = c.env.DB;
  const at = iso(c.now);
  // Only into an open terminal: the insert and the wake both check the row.
  const [ins] = await db.batch([
    db.prepare(
      `INSERT INTO console_messages (lane, terminal, role, kind, body, created_at)
       SELECT ?1, ?2, 'owner', 'text', ?3, ?4 WHERE EXISTS (SELECT 1 FROM consoles WHERE lane = ?1 AND terminal = ?2 AND closed_at IS NULL)
       RETURNING ${MSG_COLS}`,
    ).bind(lane, terminal, JSON.stringify(body), at),
    db.prepare("UPDATE consoles SET owner_waiting_at = COALESCE(owner_waiting_at, ?), updated_at = ? WHERE lane = ? AND terminal = ? AND closed_at IS NULL")
      .bind(at, at, lane, terminal),
  ]);
  const m = (ins.results as MessageRow[])[0];
  if (!m) throw notFound(`no open terminal ${terminal}`);
  return json(shapeMessage(m), 201);
}

async function stop(c: Ctx): Promise<Response> {
  const terminal = queryTerminal(c);
  onlyKeys(jsonBody(c), []);
  const lane = c.params[0];
  const db = c.env.DB;
  const cur = await loadConsole(db, lane, terminal);
  const running = held(cur, c.now) && cur.state === "running";
  const waiting = !!cur.owner_waiting_at || cur.events_waiting > 0;
  if (running || waiting) {
    const at = iso(c.now);
    await db.batch([
      // Only a held, running turn moves to stopping; the waiting work is dropped either way.
      db.prepare(
        `UPDATE consoles SET ${CONSUME_ALL},
           state = CASE WHEN state = 'running' AND turn_id IS NOT NULL AND turn_expires_at > ? THEN 'stopping' ELSE state END, updated_at = ?
         WHERE lane = ? AND terminal = ?`,
      ).bind(at, at, lane, terminal),
      systemMessage(db, lane, terminal, running ? "Stopped by the owner." : "Stopped by the owner: the waiting messages were dropped.", c.now),
    ]);
  }
  return json(await consoleView(db, lane, terminal, c.now));
}

async function reset(c: Ctx): Promise<Response> {
  const terminal = queryTerminal(c);
  onlyKeys(jsonBody(c), []);
  const lane = c.params[0];
  const db = c.env.DB;
  const at = iso(c.now);
  const open = "EXISTS (SELECT 1 FROM consoles WHERE lane = ?1 AND terminal = ?2 AND closed_at IS NULL)";
  const res = await db.batch([
    // v3.22: the session being dropped is archived first (reason owner).
    db.prepare(
      `INSERT INTO console_archives (id, lane, terminal, session_id, reason, note, from_seq, to_seq, created_at)
       SELECT ?, lane, terminal, session_id, 'owner', NULL, ${ARCHIVE_FROM}, ${LAST_SEQ}, ?
       FROM consoles WHERE lane = ? AND terminal = ? AND closed_at IS NULL AND session_id IS NOT NULL AND ${ARCHIVE_FROM} <= ${LAST_SEQ}`,
    ).bind(crypto.randomUUID(), at, lane, terminal),
    db.prepare("UPDATE consoles SET session_id = NULL, reset_at = ?, resets = resets + 1, updated_at = ? WHERE lane = ? AND terminal = ? AND closed_at IS NULL").bind(at, at, lane, terminal),
    db.prepare(
      `INSERT INTO console_messages (lane, terminal, role, kind, body, created_at)
       SELECT ?1, ?2, 'system', 'text', ?3, ?4 WHERE ${open}`,
    ).bind(lane, terminal, JSON.stringify({ text: "New conversation: the next turn starts a new session." }), at),
    consoleStmt(db, lane, terminal, true),
  ]);
  const r = consoleRow(res[3].results as (ConsoleRow & { last_seq: number })[], terminal);
  return json(view(r, c.now, r.last_seq));
}

async function archives(c: Ctx): Promise<Response> {
  onlyKeys(Object.fromEntries(c.url.searchParams), []);
  return json(await listArchives(c.env.DB, c.params[0]));
}

const archiveMsgs = async (c: Ctx) => json(await archiveMessages(c, c.params[0], c.params[1]));

const terminalsView = async (c: Ctx) => (await openTerminals(c.env.DB, c.params[0])).map((r) => view(r, c.now, r.last_seq));

async function listTerminals(c: Ctx): Promise<Response> {
  onlyKeys(Object.fromEntries(c.url.searchParams), []);
  return json(await terminalsView(c));
}

const nameOf = (b: Record<string, unknown>) => b.name === undefined ? null : reqStr(b.name, "name", 40);

/** A new terminal gets the lane's highest terminal + 1 (ids are never reused), while fewer than MAX_TERMINALS are open. */
async function openTerminal(c: Ctx): Promise<Response> {
  onlyKeys(Object.fromEntries(c.url.searchParams), []);
  const b = jsonBody(c);
  onlyKeys(b, ["name"]);
  const name = nameOf(b);
  const lane = c.params[0];
  const db = c.env.DB;
  const at = iso(c.now);
  const row = await db.prepare(
    `INSERT INTO consoles (lane, terminal, name, opened_at, updated_at)
     SELECT lane, MAX(terminal) + 1, ?, ?, ? FROM consoles WHERE lane = ? GROUP BY lane HAVING SUM(closed_at IS NULL AND project_id IS NULL) < ?
     RETURNING terminal`,
  ).bind(name, at, at, lane, MAX_TERMINALS).first<{ terminal: number }>();
  if (!row) throw new HttpError(409, "terminal_cap", `a lane has at most ${MAX_TERMINALS} open terminals`);
  return json(await consoleView(db, lane, row.terminal, c.now), 201);
}

const pathTerminal = (c: Ctx) => seqParam(c.params[1], "terminal", 1, 1_000_000)!;

async function renameTerminal(c: Ctx): Promise<Response> {
  const b = jsonBody(c);
  onlyKeys(b, ["name"]);
  const name = reqStr(b.name, "name", 40);
  const lane = c.params[0];
  const terminal = pathTerminal(c);
  const db = c.env.DB;
  const res = await db.batch([
    db.prepare("UPDATE consoles SET name = ?, updated_at = ? WHERE lane = ? AND terminal = ? AND closed_at IS NULL").bind(name, iso(c.now), lane, terminal),
    consoleStmt(db, lane, terminal, true),
  ]);
  const r = consoleRow(res[1].results as (ConsoleRow & { last_seq: number })[], terminal);
  return json(view(r, c.now, r.last_seq));
}

/** Close a terminal (not 1, no held turn): its waiting messages are dropped and its session archived. */
async function closeTerminal(c: Ctx): Promise<Response> {
  onlyKeys(jsonBody(c), []);
  const lane = c.params[0];
  const terminal = pathTerminal(c);
  if (terminal === 1) throw bad("terminal 1 cannot be closed");
  const db = c.env.DB;
  const cur = await loadConsole(db, lane, terminal);
  if (cur.project_id) throw new HttpError(409, "project_console", "a project's console closes only with its project");
  if (held(cur, c.now)) throw new HttpError(409, "turn_running", "a turn is running in this terminal: stop it first");
  const at = iso(c.now);
  // The close only lands while the terminal is open and no turn is held; the archive follows only a close that landed.
  const [upd] = await db.batch([
    db.prepare(
      `UPDATE consoles SET ${CONSUME_ALL}, closed_at = ?1, state = 'idle', updated_at = ?1
       WHERE lane = ?2 AND terminal = ?3 AND closed_at IS NULL AND (turn_id IS NULL OR turn_expires_at <= ?1) RETURNING terminal`,
    ).bind(at, lane, terminal),
    db.prepare(
      `INSERT INTO console_archives (id, lane, terminal, session_id, reason, note, from_seq, to_seq, created_at)
       SELECT ?4, lane, terminal, session_id, 'owner', 'closed from the page', ${ARCHIVE_FROM}, consumed_seq, ?1
       FROM consoles WHERE lane = ?2 AND terminal = ?3 AND closed_at = ?1 AND session_id IS NOT NULL AND ${ARCHIVE_FROM} <= consumed_seq`,
    ).bind(at, lane, terminal, crypto.randomUUID()),
  ]);
  if (!(upd.results as unknown[]).length) throw new HttpError(409, "turn_running", "the terminal changed while closing: try again");
  await systemMessage(db, lane, 1, `Closed ${cur.name ?? `Terminal ${terminal}`}; its session was archived.`, c.now).run();
  return json(await terminalsView(c));
}

const LANE = `(${CONSOLE_KEYS.join("|")})`;
export const consoleRoutes: Route[] = [
  { method: "GET", pattern: new RegExp(`^/consoles/${LANE}$`), bases: ["person"], handler: getConsole },
  { method: "GET", pattern: new RegExp(`^/consoles/${LANE}/messages$`), bases: ["person"], handler: listMessages },
  { method: "POST", pattern: new RegExp(`^/consoles/${LANE}/messages$`), bases: ["person"], handler: postMessage },
  { method: "POST", pattern: new RegExp(`^/consoles/${LANE}/stop$`), bases: ["person"], handler: stop },
  { method: "POST", pattern: new RegExp(`^/consoles/${LANE}/reset$`), bases: ["person"], handler: reset },
  { method: "GET", pattern: new RegExp(`^/consoles/${LANE}/archives$`), bases: ["person"], handler: archives },
  { method: "GET", pattern: new RegExp(`^/consoles/${LANE}/archives/([^/]+)/messages$`), bases: ["person"], handler: archiveMsgs },
  { method: "GET", pattern: new RegExp(`^/consoles/${LANE}/terminals$`), bases: ["person"], handler: listTerminals },
  { method: "POST", pattern: new RegExp(`^/consoles/${LANE}/terminals$`), bases: ["person"], handler: openTerminal },
  { method: "POST", pattern: new RegExp(`^/consoles/${LANE}/terminals/(\\d{1,7})$`), bases: ["person"], handler: renameTerminal },
  { method: "POST", pattern: new RegExp(`^/consoles/${LANE}/terminals/(\\d{1,7})/close$`), bases: ["person"], handler: closeTerminal },
];
