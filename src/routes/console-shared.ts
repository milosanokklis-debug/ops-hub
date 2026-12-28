/** Contract v3.16: the lane console's row, how it reads, and its message helpers. */
import { iso } from "../time";
import type { ConsoleKey } from "../auth";
import { HttpError, notFound } from "../http";
import type { Ctx } from "../router";
import { onlyKeys } from "../validate";

export const TURN_MS = 30 * 60_000;
export const TURN_MAX_MS = 6 * 3_600_000;
/** Urgent event debounce (v3.22): due once the newest event is QUIET_MS old, or the oldest urgent one MAX_WAIT_MS old. */
export const QUIET_MS = 20_000;
export const MAX_WAIT_MS = 120_000;
/** Without an urgent event, waiting events are due once the oldest is this old. */
export const BATCH_MS = 15 * 60_000;
/** v3.59: open terminals per lane, terminal 1 included. */
export const MAX_TERMINALS = 3;

export interface ConsoleRow {
  lane: ConsoleKey; terminal: number; project_id: string | null; name: string | null; closed_at: string | null; state: string; session_id: string | null; reset_at: string | null; resets: number; status: string | null;
  consumed_seq: number; turn_from_seq: number | null; owner_waiting_at: string | null; first_event_at: string | null; last_event_at: string | null; events_waiting: number; urgent_waiting_at: string | null;
  turn_id: string | null; turn_kind: string | null; turn_device_id: string | null; turn_token_hash: string | null;
  turn_claimed_at: string | null; turn_expires_at: string | null; turn_resets: number | null;
}

/** SQL: the highest message seq of a consoles row's terminal. */
export const LAST_SEQ = "(SELECT COALESCE(MAX(seq), 0) FROM console_messages WHERE lane = consoles.lane AND terminal = consoles.terminal)";

/** The read of a lane terminal's open console row, to run alone or as the last statement of a write batch. */
export const consoleStmt = (db: D1Database, lane: string, terminal: number, withSeq = false) =>
  db.prepare(`SELECT *${withSeq ? `, ${LAST_SEQ} AS last_seq` : ""} FROM consoles WHERE lane = ? AND terminal = ? AND closed_at IS NULL`).bind(lane, terminal);

/** The row of a consoleStmt result; 404 when there is none. */
export function consoleRow<T>(rows: T[], terminal: number): T {
  if (!rows[0]) throw notFound(`no open terminal ${terminal}`);
  return rows[0];
}

/** The open console row of a lane's terminal; 404 when there is none. */
export async function loadConsole(db: D1Database, lane: string, terminal: number): Promise<ConsoleRow> {
  return consoleRow((await consoleStmt(db, lane, terminal).all<ConsoleRow>()).results, terminal);
}

/** The open console row with its terminal's highest message seq, in one read; 404 when there is none. */
export async function loadConsoleWithSeq(db: D1Database, lane: string, terminal: number): Promise<ConsoleRow & { last_seq: number }> {
  return consoleRow((await consoleStmt(db, lane, terminal, true).all<ConsoleRow & { last_seq: number }>()).results, terminal);
}

/** Every open lane terminal (project consoles left out) with its last seq, terminal 1 first. */
export const openTerminals = async (db: D1Database, lane: string) =>
  (await db.prepare(`SELECT *, ${LAST_SEQ} AS last_seq FROM consoles WHERE lane = ? AND closed_at IS NULL AND project_id IS NULL ORDER BY terminal`)
    .bind(lane).all<ConsoleRow & { last_seq: number }>()).results;

/** v3.76: the read of a project's open console row with its last seq. */
export const projectConsoleStmt = (db: D1Database, projectId: string) =>
  db.prepare(`SELECT *, ${LAST_SEQ} AS last_seq FROM consoles WHERE project_id = ? AND closed_at IS NULL`).bind(projectId);

/**
 * v3.76: opens a project's console on the lane's next terminal number (above every one, closed ones too), named after
 * the project; nothing when the project has one. `guard` (SQL, binds `gb`) must hold too.
 */
export const openProjectConsole = (db: D1Database, lane: string, projectId: string, title: string, at: string, guard = "1", gb: unknown[] = []) =>
  db.prepare(
    `INSERT INTO consoles (lane, terminal, project_id, name, opened_at, updated_at)
     SELECT ?, t, ?, ?, ?, ? FROM (SELECT COALESCE(MAX(terminal), 0) + 1 AS t FROM consoles WHERE lane = ?) WHERE ${guard}
     ON CONFLICT (project_id) WHERE project_id IS NOT NULL DO NOTHING RETURNING terminal`,
  ).bind(lane, projectId, title.slice(0, 40), at, at, lane, ...gb);

/** The ?terminal query param: 1 when absent. */
export const terminalParam = (q: Record<string, string>) => seqParam(q.terminal, "terminal", 1, 1_000_000) ?? 1;

/** A turn is held while it has an id and has not expired. */
export const held = (r: ConsoleRow, now: number) => !!r.turn_id && !!r.turn_expires_at && Date.parse(r.turn_expires_at) > now;

export function eventsDue(r: ConsoleRow, now: number): boolean {
  if (r.events_waiting <= 0 || !r.last_event_at || !r.first_event_at) return false;
  if (r.urgent_waiting_at && (now - Date.parse(r.last_event_at) >= QUIET_MS || now - Date.parse(r.urgent_waiting_at) >= MAX_WAIT_MS)) return true;
  return now - Date.parse(r.first_event_at) >= BATCH_MS;
}

/** The kind of turn a claim would get now, or null. */
export function dueTurn(r: ConsoleRow, now: number): "owner" | "event" | null {
  if (held(r, now)) return null;
  if (r.owner_waiting_at) return "owner";
  return eventsDue(r, now) ? "event" : null;
}

/** The state as the contract shows it: queued and an expired turn's error are worked out here. */
export function stateOf(r: ConsoleRow, now: number): string {
  if (held(r, now)) return r.state === "stopping" ? "stopping" : "running";
  if (r.turn_id) return "error";
  if (dueTurn(r, now)) return "queued";
  return r.state === "error" ? "error" : "idle";
}

export function view(r: ConsoleRow, now: number, lastSeq: number) {
  return {
    lane: r.lane,
    terminal: r.terminal,
    project_id: r.project_id,
    name: r.name ?? `Terminal ${r.terminal}`,
    state: stateOf(r, now),
    session_id: r.session_id,
    reset_at: r.reset_at,
    status: held(r, now) ? r.status : null,
    last_seq: lastSeq,
    pending: { owner: !!r.owner_waiting_at, events: r.events_waiting },
    turn: r.turn_id ? { id: r.turn_id, kind: r.turn_kind, device_id: r.turn_device_id, claimed_at: r.turn_claimed_at, expires_at: r.turn_expires_at } : null,
  };
}

export async function consoleView(db: D1Database, lane: string, terminal: number, now: number) {
  const r = await loadConsoleWithSeq(db, lane, terminal);
  return view(r, now, r.last_seq);
}

export interface MessageRow { seq: number; lane: string; terminal: number; role: string; kind: string; body: string; created_at: string }
export const MSG_COLS = "seq, lane, terminal, role, kind, body, created_at";
export const shapeMessage = (m: MessageRow) => ({ ...m, body: JSON.parse(m.body) as Record<string, unknown> });

/**
 * An owner message into an open terminal (no row when it is closed) and the wake of its console, for one batch.
 * v3.112: `fromOwner` only when the owner himself typed it; his approval of a ref deletion counts in no other message.
 */
export const ownerMessage = (db: D1Database, lane: string, terminal: number, body: Record<string, unknown>, at: string, fromOwner = false) => [
  db.prepare(
    `INSERT INTO console_messages (lane, terminal, role, kind, body, created_at, from_owner)
     SELECT ?1, ?2, 'owner', 'text', ?3, ?4, ?5 WHERE EXISTS (SELECT 1 FROM consoles WHERE lane = ?1 AND terminal = ?2 AND closed_at IS NULL)
     RETURNING ${MSG_COLS}`,
  ).bind(lane, terminal, JSON.stringify(body), at, fromOwner ? 1 : 0),
  db.prepare("UPDATE consoles SET owner_waiting_at = COALESCE(owner_waiting_at, ?), updated_at = ? WHERE lane = ? AND terminal = ? AND closed_at IS NULL")
    .bind(at, at, lane, terminal),
];

/** A hub note in a terminal of the lane's console. */
export const systemMessage = (db: D1Database, lane: string, terminal: number, text: string, now: number) =>
  db.prepare("INSERT INTO console_messages (lane, terminal, role, kind, body, created_at) VALUES (?, ?, 'system', 'text', ?, ?)")
    .bind(lane, terminal, JSON.stringify({ text }), iso(now));

/** SQL SET list that marks every message of the terminal so far as handed out (claim) or dropped (stop). */
export const CONSUME_ALL = `consumed_seq = (SELECT COALESCE(MAX(seq), consumed_seq) FROM console_messages WHERE lane = consoles.lane AND terminal = consoles.terminal),
  owner_waiting_at = NULL, first_event_at = NULL, last_event_at = NULL, events_waiting = 0, urgent_waiting_at = NULL`;

/** An integer query param from min to max, or null when absent. */
export function seqParam(v: string | undefined, name: string, min: number, max: number): number | null {
  if (v === undefined) return null;
  const n = /^\d{1,12}$/.test(v) ? Number(v) : -1;
  if (n < min || n > max) throw new HttpError(422, "bad_body", `${name} must be an integer from ${min} to ${max}`);
  return n;
}

/** v3.22 archives. SQL for a new archive's from_seq, inside a SELECT ... FROM consoles: the previous to_seq + 1, or 1. */
export const ARCHIVE_FROM = "COALESCE((SELECT MAX(to_seq) FROM console_archives WHERE lane = consoles.lane AND terminal = consoles.terminal), 0) + 1";
export const ARCHIVE_COLS = "id, lane, terminal, session_id, reason, note, from_seq, to_seq, created_at";

export const listArchives = async (db: D1Database, lane: string) =>
  (await db.prepare(`SELECT ${ARCHIVE_COLS} FROM console_archives WHERE lane = ? ORDER BY created_at DESC, to_seq DESC LIMIT 50`).bind(lane).all()).results;

/** The owner and console text messages of an archive's range, oldest first; another lane's archive is 404. */
export async function archiveMessages(c: Ctx, lane: string, id: string) {
  const q = Object.fromEntries(c.url.searchParams);
  onlyKeys(q, ["limit"]);
  const limit = seqParam(q.limit, "limit", 1, 500) ?? 200;
  const db = c.env.DB;
  const a = await db.prepare("SELECT terminal, from_seq, to_seq FROM console_archives WHERE id = ? AND lane = ?").bind(id, lane)
    .first<{ terminal: number; from_seq: number; to_seq: number }>();
  if (!a) throw notFound("no such archive");
  const { results } = await db.prepare(
    `SELECT ${MSG_COLS} FROM console_messages WHERE lane = ? AND terminal = ? AND seq BETWEEN ? AND ? AND role IN ('owner', 'console') AND kind = 'text' ORDER BY seq LIMIT ?`,
  ).bind(lane, a.terminal, a.from_seq, a.to_seq, limit).all<MessageRow>();
  return results.map(shapeMessage);
}
