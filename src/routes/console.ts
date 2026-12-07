/** Contract v3.16 person routes: a person reads and drives both lanes' consoles. */
import { iso } from "../time";
import { HttpError, json } from "../http";
import { jsonBody, type Ctx, type Route } from "../router";
import { LANES, onlyKeys, reqStr } from "../validate";
import {
  ARCHIVE_FROM, archiveMessages, CONSUME_ALL, consoleView, held, listArchives, loadConsole, MSG_COLS, seqParam, shapeMessage, systemMessage,
  type MessageRow,
} from "./console-shared";

const bad = (detail: string) => new HttpError(422, "bad_body", detail);

async function getConsole(c: Ctx): Promise<Response> {
  onlyKeys(Object.fromEntries(c.url.searchParams), []);
  return json(await consoleView(c.env.DB, c.params[0], c.now));
}

async function listMessages(c: Ctx): Promise<Response> {
  const q = Object.fromEntries(c.url.searchParams);
  onlyKeys(q, ["after", "before", "limit"]);
  const after = seqParam(q.after, "after", 0, 2 ** 53);
  const before = seqParam(q.before, "before", 0, 2 ** 53);
  if (after !== null && before !== null) throw bad("send after or before, not both");
  const limit = seqParam(q.limit, "limit", 1, 500) ?? 200;
  const lane = c.params[0];
  const db = c.env.DB;
  // Forward reads go oldest first from `after`; history reads take the newest before `before` (or overall), then flip.
  const hist = `SELECT ${MSG_COLS} FROM console_messages WHERE lane = ?`;
  const rows = after !== null
    ? (await db.prepare(`${hist} AND seq > ? ORDER BY seq LIMIT ?`).bind(lane, after, limit).all<MessageRow>()).results
    : (before !== null
      ? await db.prepare(`${hist} AND seq < ? ORDER BY seq DESC LIMIT ?`).bind(lane, before, limit).all<MessageRow>()
      : await db.prepare(`${hist} ORDER BY seq DESC LIMIT ?`).bind(lane, limit).all<MessageRow>()
    ).results.reverse();
  return json(rows.map(shapeMessage));
}

async function postMessage(c: Ctx): Promise<Response> {
  const b = jsonBody(c);
  onlyKeys(b, ["text"]);
  const text = reqStr(b.text, "text", 20_000);
  const lane = c.params[0];
  const db = c.env.DB;
  const at = iso(c.now);
  const [ins] = await db.batch([
    db.prepare(`INSERT INTO console_messages (lane, role, kind, body, created_at) VALUES (?, 'owner', 'text', ?, ?) RETURNING ${MSG_COLS}`)
      .bind(lane, JSON.stringify({ text }), at),
    db.prepare("UPDATE consoles SET owner_waiting_at = COALESCE(owner_waiting_at, ?), updated_at = ? WHERE lane = ?").bind(at, at, lane),
  ]);
  return json(shapeMessage((ins.results as MessageRow[])[0]), 201);
}

async function stop(c: Ctx): Promise<Response> {
  onlyKeys(jsonBody(c), []);
  const lane = c.params[0];
  const db = c.env.DB;
  const cur = await loadConsole(db, lane);
  const running = held(cur, c.now) && cur.state === "running";
  const waiting = !!cur.owner_waiting_at || cur.events_waiting > 0;
  if (running || waiting) {
    const at = iso(c.now);
    await db.batch([
      // Only a held, running turn moves to stopping; the waiting work is dropped either way.
      db.prepare(
        `UPDATE consoles SET ${CONSUME_ALL},
           state = CASE WHEN state = 'running' AND turn_id IS NOT NULL AND turn_expires_at > ? THEN 'stopping' ELSE state END, updated_at = ?
         WHERE lane = ?`,
      ).bind(at, at, lane),
      systemMessage(db, lane, running ? "Stopped by the owner." : "Stopped by the owner: the waiting messages were dropped.", c.now),
    ]);
  }
  return json(await consoleView(db, lane, c.now));
}

async function reset(c: Ctx): Promise<Response> {
  onlyKeys(jsonBody(c), []);
  const lane = c.params[0];
  const db = c.env.DB;
  const at = iso(c.now);
  await db.batch([
    // v3.22: the session being dropped is archived first (reason owner).
    db.prepare(
      `INSERT INTO console_archives (id, lane, session_id, reason, note, from_seq, to_seq, created_at)
       SELECT ?, lane, session_id, 'owner', NULL, ${ARCHIVE_FROM}, (SELECT COALESCE(MAX(seq), 0) FROM console_messages WHERE lane = consoles.lane), ?
       FROM consoles WHERE lane = ? AND session_id IS NOT NULL
         AND ${ARCHIVE_FROM} <= (SELECT COALESCE(MAX(seq), 0) FROM console_messages WHERE lane = consoles.lane)`,
    ).bind(crypto.randomUUID(), at, lane),
    db.prepare("UPDATE consoles SET session_id = NULL, reset_at = ?, resets = resets + 1, updated_at = ? WHERE lane = ?").bind(at, at, lane),
    systemMessage(db, lane, "New conversation: the next turn starts a new session.", c.now),
  ]);
  return json(await consoleView(db, lane, c.now));
}

async function archives(c: Ctx): Promise<Response> {
  onlyKeys(Object.fromEntries(c.url.searchParams), []);
  return json(await listArchives(c.env.DB, c.params[0]));
}

const archiveMsgs = async (c: Ctx) => json(await archiveMessages(c, c.params[0], c.params[1]));

const LANE = `(${LANES.join("|")})`;
export const consoleRoutes: Route[] = [
  { method: "GET", pattern: new RegExp(`^/consoles/${LANE}$`), bases: ["person"], handler: getConsole },
  { method: "GET", pattern: new RegExp(`^/consoles/${LANE}/messages$`), bases: ["person"], handler: listMessages },
  { method: "POST", pattern: new RegExp(`^/consoles/${LANE}/messages$`), bases: ["person"], handler: postMessage },
  { method: "POST", pattern: new RegExp(`^/consoles/${LANE}/stop$`), bases: ["person"], handler: stop },
  { method: "POST", pattern: new RegExp(`^/consoles/${LANE}/reset$`), bases: ["person"], handler: reset },
  { method: "GET", pattern: new RegExp(`^/consoles/${LANE}/archives$`), bases: ["person"], handler: archives },
  { method: "GET", pattern: new RegExp(`^/consoles/${LANE}/archives/([^/]+)/messages$`), bases: ["person"], handler: archiveMsgs },
];
