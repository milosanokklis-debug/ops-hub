/**
 * Contract v3.112: a lane console lists its lane's open ref deletions and passes on the owner's approval of one. The
 * hub checks that the owner typed the words himself in this very turn; what they were about it cannot know, so the
 * request's exact ref, tip and commit come with them. A branch move and a decline stay on the website.
 */
import { redact } from "../connections";
import { HttpError, json, notFound } from "../http";
import { jsonBody, type Ctx, type Route } from "../router";
import { iso } from "../time";
import { badBody, reqStr } from "../validate";
import { LIST_CAP, load, SELECT, start, view, type Row } from "./branch-repairs";
import { sweepCommands } from "./commands";
import { asConsole, inProject, inTurn } from "./console-jobs";
import type { ConsoleRow } from "./console-shared";
import { liveTurn } from "./console-turn";
import { forbidden, jobHead, ownerTurnOnly } from "./jobs/shared";

const MAX_WORDS = 500;
/** A claim hands out at most this many messages (MAX_CLAIM in console-turn.ts). */
const MAX_TURN_MESSAGES = 200;

/** The live turn of the lane's console. No live lane turn (a device, another agent, the Concierge) is 403 here, not 401. */
async function laneTurn(c: Ctx): Promise<ConsoleRow> {
  try {
    return await liveTurn(c);
  } catch (e) {
    if (e instanceof HttpError && e.error === "bad_turn_token") throw forbidden("only the lane's own console passes on the owner's approval, in a live owner turn");
    throw e;
  }
}

const collapse = (s: string) => s.replace(/\s+/g, " ").trim();

/** `words` stand in `text`, not as a part of a longer word. */
function stands(words: string, text: string): boolean {
  const word = /[\p{L}\p{N}_]/u;
  const cut = (a: string | undefined, b: string | undefined) => !(a && b && word.test(a) && word.test(b));
  for (let i = text.indexOf(words); i >= 0; i = text.indexOf(words, i + 1))
    if (cut(text[i - 1], words[0]) && cut(words.at(-1), text[i + words.length])) return true;
  return false;
}

/** The seq of the message of turn `t` in which the owner himself typed `words`, not before `since`; 403 when there is none. */
async function typedInTurn(db: D1Database, t: ConsoleRow, words: string, since: string): Promise<number> {
  const { results } = await db.prepare(
    `SELECT seq, json_extract(body, '$.text') AS text FROM console_messages
     WHERE lane = ? AND terminal = ? AND seq > ? AND seq <= ? AND role = 'owner' AND from_owner = 1 AND created_at >= ? ORDER BY seq DESC LIMIT ${MAX_TURN_MESSAGES}`,
  ).bind(t.lane, t.terminal, t.turn_from_seq ?? t.consumed_seq, t.consumed_seq, since).all<{ seq: number; text: string }>();
  const m = results.find((x) => stands(words, collapse(x.text)));
  if (!m) throw forbidden("the owner did not type these words in this turn after the request was filed (a message relayed by voice does not count)");
  return m.seq;
}

async function approve(c: Ctx): Promise<Response> {
  const t = await laneTurn(c);
  const cc = inTurn(c, t);
  ownerTurnOnly(cc, "approves a ref deletion");
  inProject(cc, null);
  const db = c.env.DB;
  await sweepCommands(db, c.now);
  const r = await load(db, c.params[0]);
  await jobHead(cc, r.job_id);
  if (r.kind !== "delete") throw notFound("no such ref deletion: a branch move is decided on the website");
  const { words: given, ...shown } = jsonBody(c);
  const words = collapse(reqStr(given, "words", MAX_WORDS));
  if (!/[\p{L}\p{N}]/u.test(words)) throw badBody("words must be what the owner typed, with a letter or digit");
  const message_seq = await typedInTurn(db, t, words, r.created_at);
  return start(cc, r, shown, { via: "console", words: redact(words), lane: t.lane, terminal: t.terminal, turn_id: t.turn_id!, message_seq, at: iso(c.now) });
}

async function list(c: Ctx): Promise<Response> {
  const cc = await asConsole(c);
  inProject(cc, null);
  const { results } = await c.env.DB.prepare(
    `${SELECT} r.kind = 'delete' AND r.state = 'open' AND EXISTS (SELECT 1 FROM jobs j WHERE j.id = r.job_id AND j.lane = ? AND j.state != 'done')
     ORDER BY r.created_at, r.id LIMIT ${LIST_CAP}`,
  ).bind(cc.caller.lane!).all<Row>();
  return json(results.map(view));
}

export const consoleRefDeletionRoutes: Route[] = [
  { method: "GET", pattern: /^\/console\/ref-deletions$/, bases: ["device"], handler: list },
  { method: "POST", pattern: /^\/console\/ref-deletions\/([^/]+)\/approve$/, bases: ["device"], handler: approve },
];
