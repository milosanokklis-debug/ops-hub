/** Contract v3.16 device routes: the lane's device polls, claims a turn, streams its output and finishes it. */
import { badTurnToken, hashTurnToken, newTurnToken, type ConsoleKey } from "../auth";
import { consoleNotice, enqueue } from "../notify";
import { iso } from "../time";
import { HttpError, json } from "../http";
import { jsonBody, type Ctx, type Route } from "../router";
import { int, oneOf, onlyKeys, reqStr, str } from "../validate";
import { deviceId } from "./jobs/shared";
import { wrongLane } from "./tasks";
import {
  ARCHIVE_COLS, ARCHIVE_FROM, archiveMessages, consoleView, dueTurn, held, listArchives, consoleRow, consoleStmt, MSG_COLS, shapeMessage, stateOf, TURN_MAX_MS, TURN_MS,
  type ConsoleRow, type MessageRow,
} from "./console-shared";

const bad = (detail: string) => new HttpError(422, "bad_body", detail);
const MAX_CLAIM = 200;
const MAX_BATCH = 100;
const MAX_BODY = 16 * 1024;
const MAX_SPOKEN = 500;

/** v3.92: the consoles a device runs: its lane's, and the Concierge's on the hub lane. */
const ownKeys = (c: Ctx): ConsoleKey[] => (c.caller.lane === "hub" ? ["hub", "concierge"] : [c.caller.lane!]);

/**
 * The console row of the turn the request's X-Console-Token names: one of the consoles `keys`, signed by the device
 * that claimed it, held and not expired. 401 bad_turn_token otherwise.
 */
async function turnOf(c: Ctx, keys: ConsoleKey[]): Promise<ConsoleRow> {
  const token = c.caller.turnToken;
  if (!token || !c.caller.deviceId || !c.caller.lane) throw badTurnToken();
  const row = await c.env.DB.prepare("SELECT * FROM consoles WHERE lane IN (?, ?) AND turn_token_hash = ? AND turn_device_id = ? AND turn_expires_at > ?")
    .bind(keys[0], keys[1] ?? keys[0], await hashTurnToken(token), c.caller.deviceId, iso(c.now)).first<ConsoleRow>();
  if (!row) throw badTurnToken();
  return row;
}

/** The live turn of the device's lane console; a concierge turn is 401 here, so it never acts as the hub lane's console. */
export const liveTurn = (c: Ctx) => turnOf(c, [c.caller.lane!]);
/** v3.92: the live turn of the concierge console. */
export const conciergeTurn = (c: Ctx) => turnOf(c, ["concierge"]);
/** The live turn, of whichever console the device runs: for the routes that stream, renew and finish a turn. */
const anyTurn = (c: Ctx) => turnOf(c, ownKeys(c));

const stopOf = (r: ConsoleRow, now: number) => held(r, now) && r.state === "stopping";

const pendingOf = (r: ConsoleRow, now: number) =>
  ({ state: stateOf(r, now), turn: dueTurn(r, now), stop: stopOf(r, now), turn_id: held(r, now) ? r.turn_id : null, holder: held(r, now) ? r.turn_device_id : null });

/**
 * One read for every open lane terminal; the top-level fields are terminal 1's (v3.16 listeners read only those).
 * v3.76: a project console is listed only while busy (an owner message waiting or a turn held).
 * v3.92: a hub-lane device also gets the concierge console's terminals, in `concierge`.
 */
async function pending(c: Ctx): Promise<Response> {
  onlyKeys(Object.fromEntries(c.url.searchParams), []);
  const { results } = await c.env.DB.prepare(
    `SELECT * FROM consoles WHERE lane = ?1 AND closed_at IS NULL AND project_id IS NULL
     UNION ALL
     SELECT * FROM consoles WHERE lane = ?1 AND closed_at IS NULL AND project_id IS NOT NULL AND (owner_waiting_at IS NOT NULL OR turn_id IS NOT NULL)
     UNION ALL
     SELECT * FROM consoles WHERE ?1 = 'hub' AND lane = 'concierge' AND closed_at IS NULL AND project_id IS NULL
     ORDER BY terminal`,
  ).bind(c.caller.lane!).all<ConsoleRow>();
  const entries = (lane: ConsoleKey) => results.filter((r) => r.lane === lane).map((r) => ({ terminal: r.terminal, project_id: r.project_id, ...pendingOf(r, c.now) }));
  return json({ ...pendingOf(results.find((r) => r.lane === c.caller.lane)!, c.now), terminals: entries(c.caller.lane!), ...(c.caller.lane === "hub" ? { concierge: entries("concierge") } : {}) });
}

/** Waiting-work columns recomputed from the messages after `seq`, so anything a claim leaves out stays pending. */
const remainder = (seq: string) => `
  owner_waiting_at = (SELECT MIN(created_at) FROM console_messages WHERE lane = consoles.lane AND terminal = consoles.terminal AND seq > ${seq} AND role = 'owner'),
  first_event_at = (SELECT MIN(created_at) FROM console_messages WHERE lane = consoles.lane AND terminal = consoles.terminal AND seq > ${seq} AND role = 'event'),
  last_event_at = (SELECT MAX(created_at) FROM console_messages WHERE lane = consoles.lane AND terminal = consoles.terminal AND seq > ${seq} AND role = 'event'),
  events_waiting = (SELECT COUNT(*) FROM console_messages WHERE lane = consoles.lane AND terminal = consoles.terminal AND seq > ${seq} AND role = 'event'),
  urgent_waiting_at = (SELECT MIN(created_at) FROM console_messages WHERE lane = consoles.lane AND terminal = consoles.terminal AND seq > ${seq} AND role = 'event' AND json_extract(body, '$.urgent'))`;
const NO_TURN = "turn_id = NULL, turn_kind = NULL, turn_device_id = NULL, turn_token_hash = NULL, turn_claimed_at = NULL, turn_expires_at = NULL, turn_resets = NULL, status = NULL";

async function claim(c: Ctx): Promise<Response> {
  const b = jsonBody(c);
  onlyKeys(b, ["terminal", "console"]);
  if (b.console !== undefined && b.console !== "concierge") throw bad("console must be \"concierge\"");
  if (b.console && c.caller.lane !== "hub") throw wrongLane();
  const terminal = b.terminal === undefined ? 1 : int(b.terminal, "terminal", 1);
  const db = c.env.DB;
  const lane: ConsoleKey = b.console ? "concierge" : c.caller.lane!;
  const me = deviceId(c.caller);
  const cur = await db.prepare("SELECT * FROM consoles WHERE lane = ? AND terminal = ? AND closed_at IS NULL").bind(lane, terminal).first<ConsoleRow>();
  // A closed or unknown terminal has nothing to hand out.
  if (!cur) return new Response(null, { status: 204 });
  const mine = !!cur.turn_id && cur.turn_device_id === me;
  // Another device's live turn blocks; the claiming device's own turn (a restart) or an expired one is ended.
  if (held(cur, c.now) && !mine) return new Response(null, { status: 204 });
  // The note on an ended turn is written only when the console no longer holds it (this claim's update won).
  const ended = (newTurn: string | null) => cur.turn_id ? [db.prepare(
    `INSERT INTO console_messages (lane, terminal, role, kind, body, created_at)
     SELECT ?1, ?2, 'system', 'error', ?3, ?4 WHERE EXISTS (SELECT 1 FROM consoles WHERE lane = ?1 AND terminal = ?2 AND turn_id IS ?5)`,
  ).bind(lane, terminal, JSON.stringify({ text: "The previous turn ended without finishing; its messages were not answered." }), iso(c.now), newTurn)] : [];
  const same = (t: string) => `lane = ?2 AND terminal = ${t} AND closed_at IS NULL AND consumed_seq = ?3 AND COALESCE(turn_id, '') = ?4`;
  const sameBinds = [lane, cur.consumed_seq, cur.turn_id ?? ""];
  const idleCur = { ...cur, turn_id: null, turn_expires_at: null };
  const kindDue = dueTurn(idleCur, c.now);
  const { results: msgs } = kindDue
    ? await db.prepare(`SELECT ${MSG_COLS} FROM console_messages WHERE lane = ? AND terminal = ? AND seq > ? AND role IN ('owner', 'event') ORDER BY seq LIMIT ?`)
      .bind(lane, terminal, cur.consumed_seq, MAX_CLAIM).all<MessageRow>()
    : { results: [] as MessageRow[] };
  if (msgs.length === 0) {
    // Nothing to hand out: the waiting flags are recomputed (so pending stops offering a turn), and a restarted
    // device's own turn ends with the console idle again.
    await db.batch([
      db.prepare(`UPDATE consoles SET ${remainder("?5")}${mine ? `, ${NO_TURN}, state = 'idle'` : ""}, updated_at = ?1 WHERE ${same("?6")}`)
        .bind(iso(c.now), ...sameBinds, cur.consumed_seq, terminal),
      ...(mine ? ended(null) : []),
    ]);
    return new Response(null, { status: 204 });
  }
  const upto = msgs[msgs.length - 1].seq;
  const kind = msgs.some((m) => m.role === "owner") ? "owner" : "event";
  // v3.92: a message the Concierge relayed lends the turn no owner-only right, so the turn is stored as an event turn.
  const stored = msgs.some((m) => (JSON.parse(m.body) as { actor?: unknown }).actor === "concierge" && m.role === "owner") ? "event" : kind;
  const token = newTurnToken();
  const turnId = crypto.randomUUID();
  const at = iso(c.now);
  const expires = iso(c.now + TURN_MS);
  const [upd] = await db.batch([
    db.prepare(
      `UPDATE consoles SET state = 'running', turn_id = ?5, turn_kind = ?6, turn_device_id = ?7, turn_token_hash = ?8, turn_claimed_at = ?9,
         turn_expires_at = ?10, turn_resets = resets, status = NULL, turn_from_seq = consumed_seq, consumed_seq = ?1, updated_at = ?9, ${remainder("?1")}
       WHERE ${same("?11")} RETURNING session_id`,
    ).bind(upto, lane, cur.consumed_seq, cur.turn_id ?? "", turnId, stored, me, await hashTurnToken(token), at, expires, terminal),
    ...ended(turnId),
  ]);
  const got = (upd.results as { session_id: string | null }[])[0];
  // Lost a race with another claim or a stop: nothing was handed out.
  if (!got) return new Response(null, { status: 204 });
  // v3.76: a project console's claim names its project, so a restarted listener runs the right agent.
  const project = cur.project_id ? await db.prepare("SELECT title FROM projects WHERE id = ?").bind(cur.project_id).first<{ title: string }>() : null;
  return json({
    turn_id: turnId, terminal, token, expires_at: expires, kind, session_id: got.session_id, messages: msgs.map(shapeMessage),
    project_id: cur.project_id, project_title: project?.title ?? null,
  });
}

async function append(c: Ctx): Promise<Response> {
  const t = await anyTurn(c);
  const b = jsonBody(c);
  onlyKeys(b, ["messages"]);
  if (!Array.isArray(b.messages) || b.messages.length < 1 || b.messages.length > MAX_BATCH) throw bad(`messages must be an array of 1 to ${MAX_BATCH}`);
  const db = c.env.DB;
  const at = iso(c.now);
  const stmts = b.messages.map((m: unknown, i: number) => {
    if (!m || typeof m !== "object" || Array.isArray(m)) throw bad(`messages[${i}] must be an object`);
    const o = m as Record<string, unknown>;
    onlyKeys(o, ["kind", "body", "role", "id"]);
    const kind = oneOf(o.kind, `messages[${i}].kind`, ["text", "tool", "status", "error"] as const);
    const role = o.role === undefined ? "console" : oneOf(o.role, `messages[${i}].role`, ["console", "system"] as const);
    if (!o.body || typeof o.body !== "object" || Array.isArray(o.body)) throw bad(`messages[${i}].body must be a JSON object`);
    const spoken = (o.body as Record<string, unknown>).spoken;
    if (spoken !== undefined && (kind !== "text" || typeof spoken !== "string" || !spoken.trim() || spoken.length > MAX_SPOKEN))
      throw bad(`messages[${i}].body.spoken must be a non-blank string of at most ${MAX_SPOKEN} chars on a text message`);
    const body = JSON.stringify(o.body);
    if (new TextEncoder().encode(body).length > MAX_BODY) throw bad(`messages[${i}].body is over 16 KB`);
    const id = str(o.id, `messages[${i}].id`, { optional: true, max: 100 }) ?? null;
    // Only while the turn is still held; a repeated id of this turn is ignored (unique index).
    return db.prepare(
      `INSERT INTO console_messages (lane, terminal, role, kind, body, created_at, turn_id, client_id)
       SELECT ?, ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM consoles WHERE lane = ? AND turn_id = ?)
       ON CONFLICT (turn_id, client_id) WHERE client_id IS NOT NULL DO NOTHING`,
    ).bind(t.lane, t.terminal, role, kind, body, at, t.turn_id, id, t.lane, t.turn_id);
  });
  const res = await db.batch([...stmts, consoleStmt(db, t.lane, t.terminal, true)]);
  const r = consoleRow((res[stmts.length] as D1Result<ConsoleRow & { last_seq: number }>).results, t.terminal);
  return json({ last_seq: r.last_seq, state: stateOf(r, c.now), stop: stopOf(r, c.now) });
}

/** SET part for an optional session_id: written only when no reset happened since the claim. */
function sessionSet(b: Record<string, unknown>): { set: string; binds: unknown[] } {
  const s = str(b.session_id, "session_id", { optional: true, nullable: true, max: 500 });
  return { set: "session_id = CASE WHEN ? AND resets = turn_resets THEN ? ELSE session_id END", binds: [s !== undefined ? 1 : 0, s ?? null] };
}

async function setState(c: Ctx): Promise<Response> {
  const t = await anyTurn(c);
  const b = jsonBody(c);
  onlyKeys(b, ["session_id", "status"]);
  const sess = sessionSet(b);
  const status = str(b.status, "status", { optional: true, nullable: true, max: 200 });
  const db = c.env.DB;
  const res = await db.batch([
    db.prepare(`UPDATE consoles SET ${sess.set}, status = CASE WHEN ? THEN ? ELSE status END, updated_at = ? WHERE lane = ? AND turn_id = ?`)
      .bind(...sess.binds, status !== undefined ? 1 : 0, status ?? null, iso(c.now), t.lane, t.turn_id),
    consoleStmt(db, t.lane, t.terminal),
  ]);
  const r = consoleRow((res[1] as D1Result<ConsoleRow>).results, t.terminal);
  return json({ state: stateOf(r, c.now), stop: stopOf(r, c.now) });
}

async function finish(c: Ctx): Promise<Response> {
  const t = await anyTurn(c);
  const b = jsonBody(c);
  onlyKeys(b, ["outcome", "session_id", "detail"]);
  const outcome = oneOf(b.outcome, "outcome", ["done", "error", "stopped"] as const);
  const sess = sessionSet(b);
  const detail = str(b.detail, "detail", { optional: true, nullable: true, max: 2000 }) ?? null;
  const db = c.env.DB;
  const at = iso(c.now);
  // v3.88: a done turn's last text reply becomes one push; written only while this turn is still held.
  const reply = outcome === "done" ? await db.prepare(
    `SELECT json_extract(body, '$.text') AS text FROM console_messages
     WHERE lane = ? AND terminal = ? AND seq > ? AND turn_id = ? AND role = 'console' AND kind = 'text' AND trim(COALESCE(json_extract(body, '$.text'), '')) <> ''
     ORDER BY seq DESC LIMIT 1`,
  ).bind(t.lane, t.terminal, t.consumed_seq, t.turn_id).first<{ text: string }>() : null;
  // session_id is set before the turn columns are cleared (SET reads the old row, so turn_resets is still the turn's).
  await db.batch([
    ...(reply ? enqueue(db, { kind: "console", dedupe_key: `console:${t.lane}:${t.terminal}:${t.turn_id}`, ...consoleNotice(t.lane, String(reply.text)) }, c.now,
      "EXISTS (SELECT 1 FROM consoles WHERE lane = ? AND turn_id = ?)", [t.lane, t.turn_id]) : []),
    // The detail goes in first, and only while this turn is still held (a restart claim may have ended it).
    ...(outcome === "error" && detail ? [db.prepare(
      `INSERT INTO console_messages (lane, terminal, role, kind, body, created_at)
       SELECT ?, ?, 'system', 'error', ?, ? WHERE EXISTS (SELECT 1 FROM consoles WHERE lane = ? AND turn_id = ?)`,
    ).bind(t.lane, t.terminal, JSON.stringify({ text: detail }), at, t.lane, t.turn_id)] : []),
    db.prepare(`UPDATE consoles SET ${sess.set}, state = ?, ${NO_TURN}, updated_at = ? WHERE lane = ? AND turn_id = ?`)
      .bind(...sess.binds, outcome === "error" ? "error" : "idle", at, t.lane, t.turn_id),
  ]);
  return json(await consoleView(db, t.lane, t.terminal, c.now));
}

async function renew(c: Ctx): Promise<Response> {
  const t = await anyTurn(c);
  onlyKeys(jsonBody(c), []);
  const expires = iso(Math.min(c.now + TURN_MS, Date.parse(t.turn_claimed_at!) + TURN_MAX_MS));
  const db = c.env.DB;
  const res = await db.batch([
    db.prepare("UPDATE consoles SET turn_expires_at = ?, updated_at = ? WHERE lane = ? AND turn_id = ?").bind(expires, iso(c.now), t.lane, t.turn_id),
    consoleStmt(db, t.lane, t.terminal),
  ]);
  const r = consoleRow((res[1] as D1Result<ConsoleRow>).results, t.terminal);
  return json({ expires_at: r.turn_expires_at, state: stateOf(r, c.now), stop: stopOf(r, c.now) });
}

/** v3.22: archive the session the device is leaving, up to the last message handed to this turn. */
async function archive(c: Ctx): Promise<Response> {
  const t = await anyTurn(c);
  const b = jsonBody(c);
  onlyKeys(b, ["session_id", "reason", "note"]);
  const sid = reqStr(b.session_id, "session_id", 500);
  const reason = oneOf(b.reason, "reason", ["idle", "context", "owner"] as const);
  const note = str(b.note, "note", { optional: true, nullable: true, max: 4000 }) ?? null;
  const row = await c.env.DB.prepare(
    `INSERT INTO console_archives (id, lane, terminal, session_id, reason, note, from_seq, to_seq, created_at)
     SELECT ?, lane, terminal, ?, ?, ?, ${ARCHIVE_FROM}, consumed_seq, ? FROM consoles WHERE lane = ? AND turn_id = ? AND ${ARCHIVE_FROM} <= consumed_seq
     RETURNING ${ARCHIVE_COLS}`,
  ).bind(crypto.randomUUID(), sid, reason, note, iso(c.now), t.lane, t.turn_id).first();
  if (row) return json(row, 201);
  const cur = await c.env.DB.prepare(
    `SELECT c.turn_id, ${ARCHIVE_COLS.replace(/\b(\w+)\b/g, "a.$1")} FROM consoles c
     LEFT JOIN console_archives a ON a.lane = c.lane AND a.terminal = c.terminal AND a.session_id = ? AND a.to_seq = c.consumed_seq
     WHERE c.lane = ? AND c.terminal = ?`,
  ).bind(sid, t.lane, t.terminal).first<{ turn_id: string | null; id: string | null } & Record<string, unknown>>();
  if (cur?.turn_id !== t.turn_id) throw new HttpError(409, "turn_ended", "the turn ended before the archive was written");
  if (cur.id) {
    const { turn_id: _t, ...stored } = cur;
    return json(stored);
  }
  throw new HttpError(409, "nothing_to_archive", "no messages are left after the last archive for this turn");
}

async function archives(c: Ctx): Promise<Response> {
  const t = await anyTurn(c);
  onlyKeys(Object.fromEntries(c.url.searchParams), []);
  return json(await listArchives(c.env.DB, t.lane));
}

async function archiveMsgs(c: Ctx): Promise<Response> {
  const t = await anyTurn(c);
  return json(await archiveMessages(c, t.lane, c.params[0]));
}

export const consoleTurnRoutes: Route[] = [
  { method: "GET", pattern: /^\/console\/pending$/, bases: ["device"], handler: pending },
  { method: "POST", pattern: /^\/console\/claim$/, bases: ["device"], handler: claim },
  { method: "POST", pattern: /^\/console\/messages$/, bases: ["device"], handler: append },
  { method: "POST", pattern: /^\/console\/state$/, bases: ["device"], handler: setState },
  { method: "POST", pattern: /^\/console\/finish$/, bases: ["device"], handler: finish },
  { method: "POST", pattern: /^\/console\/renew$/, bases: ["device"], handler: renew },
  { method: "POST", pattern: /^\/console\/archive$/, bases: ["device"], handler: archive },
  { method: "GET", pattern: /^\/console\/archives$/, bases: ["device"], handler: archives },
  { method: "GET", pattern: /^\/console\/archives\/([^/]+)\/messages$/, bases: ["device"], handler: archiveMsgs },
];
