import { eventDirect } from "../events";
import { json } from "../http";
import { jsonBody, type Ctx, type Route } from "../router";
import { iso } from "../time";
import { badBody, oneOf, onlyKeys, reqStr } from "../validate";
import { personalOnly } from "./settings";

const ROLES = ["user", "assistant", "tool"] as const;
const MAX_TEXT = 100_000;
const MAX_DATA = 100_000;

interface Row { id: string; conversation_id: string; role: string; text: string; data: string; at: string }
const toMessage = (r: Row) => ({ ...r, data: JSON.parse(r.data) as Record<string, unknown> });
const COLS = "id, conversation_id, role, text, data, at";

function convId(c: Ctx): string {
  return reqStr(c.params[0], "conversation id", 200);
}

async function list(c: Ctx): Promise<Response> {
  personalOnly(c, "conversations");
  const { results } = await c.env.DB.prepare(`SELECT ${COLS} FROM conversation_messages WHERE conversation_id = ? ORDER BY seq`)
    .bind(convId(c)).all<Row>();
  return json(results.map(toMessage));
}

async function add(c: Ctx): Promise<Response> {
  personalOnly(c, "conversations");
  const conv = convId(c);
  const b = jsonBody(c);
  onlyKeys(b, ["role", "text", "data"]);
  const role = oneOf(b.role, "role", ROLES);
  const text = reqStr(b.text, "text", MAX_TEXT);
  const data = b.data === undefined ? {} : b.data;
  if (!data || typeof data !== "object" || Array.isArray(data)) throw badBody("data must be an object");
  const dataText = JSON.stringify(data);
  if (dataText.length > MAX_DATA) throw badBody("data is too long");
  const id = crypto.randomUUID();
  const at = iso(c.now);
  const db = c.env.DB;
  const [ins] = await db.batch([
    db.prepare(`INSERT INTO conversation_messages (id, conversation_id, role, text, data, at) VALUES (?, ?, ?, ?, ?, ?) RETURNING ${COLS}`).bind(id, conv, role, text, dataText, at),
    eventDirect(db, id, { at, actor: c.caller.actor, type: "conversation.message" }, { conversation_id: conv, role }),
  ]);
  const row = (ins.results as Row[])[0];
  if (!row) throw new Error(`message ${id} not returned by insert`);
  return json(toMessage(row));
}

/** Conversations are personal: a work-lane device gets 403. */
export const conversationRoutes: Route[] = [
  { method: "GET", pattern: /^\/conversations\/([^/]+)$/, bases: ["device", "person"], handler: list },
  { method: "POST", pattern: /^\/conversations\/([^/]+)\/messages$/, bases: ["device", "person"], handler: add },
];
