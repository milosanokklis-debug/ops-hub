/**
 * Contract v3.92: what the Concierge may do in each lane. Every route needs a live turn of the concierge console that a
 * verified owner's message started. The caller is then `concierge`, bound for this one request to the lane in the path,
 * so the job routes' own lane checks answer 403 wrong_lane for another lane's job. A command that is not listed here
 * has no route. Every write logs one concierge.action event in its own D1 batch.
 */
import { eventDirect } from "../events";
import { LANES, onlyKeys, reqStr } from "../validate";
import { HttpError, json } from "../http";
import { jsonBody, type Ctx, type Route } from "../router";
import type { Lane } from "../auth";
import { requestedReport } from "../reports";
import { answerOnJob } from "./console-jobs";
import { consoleView, MSG_COLS, ownerMessage, seqParam, shapeMessage, type MessageRow } from "./console-shared";
import { conciergeTurn } from "./console-turn";
import { create, get } from "./jobs/create";
import { list } from "./jobs/list";
import { approve, cancel, reject, retry, submit } from "./jobs/lifecycle";
import { jobHead, meta } from "./jobs/shared";
import { setReportTime } from "./settings";

type Handler = (c: Ctx) => Promise<Response>;

/** The live concierge turn and the verified owner whose message started it; 403 not_owner for any other turn. */
async function ownerTurn(c: Ctx): Promise<{ turnId: string; owner: string }> {
  const t = await conciergeTurn(c);
  if (t.state === "stopping") throw new HttpError(409, "bad_state", "the concierge turn is stopping");
  const m = await c.env.DB.prepare(
    "SELECT json_extract(body, '$.owner') AS owner FROM console_messages WHERE lane = 'concierge' AND terminal = ? AND seq <= ? AND role = 'owner' ORDER BY seq DESC LIMIT 1",
  ).bind(t.terminal, t.consumed_seq).first<{ owner: string | null }>();
  if (t.turn_kind !== "owner" || !m?.owner) throw new HttpError(403, "not_owner", "the Concierge acts only in a turn a verified owner started");
  return { turnId: t.turn_id!, owner: m.owner };
}

/** The request as the Concierge in the path's lane; the remaining path params are the job route's. */
async function asConcierge(c: Ctx, command: string): Promise<Ctx> {
  const turn = await ownerTurn(c);
  const [lane, ...params] = c.params;
  return {
    ...c, params,
    caller: { kind: "device", actor: "concierge", lane: lane as Lane, console: true, turnKind: "owner", concierge: { command, ...turn } },
  };
}

const as = (command: string, h: Handler): Handler => async (c) => h(await asConcierge(c, command));

const onJob = (h: Handler): Handler => async (c) => {
  await jobHead(c, c.params[0]);
  return h(c);
};

/** Drive and schedule stay the owner's, so a create names neither. */
const createJob: Handler = (c) => {
  onlyKeys(jsonBody(c), ["lane", "repo", "path", "title", "prompt", "idempotency_key", "flow", "related_repos", "requested_agent"]);
  return create(c);
};

/** An owner message into terminal 1 of the lane's console, marked as the Concierge's. */
const relay: Handler = async (c) => {
  const b = jsonBody(c);
  onlyKeys(b, ["text"]);
  const text = reqStr(b.text, "text", 20_000);
  if (!text.trim()) throw new HttpError(422, "bad_body", "text must not be blank");
  const db = c.env.DB;
  const lane = c.caller.lane!;
  const { command, turnId, owner } = c.caller.concierge!;
  const m = meta(c, "concierge.action");
  const [ins] = await db.batch([
    ...ownerMessage(db, lane, 1, { text, via: "concierge", actor: "concierge" }, m.at),
    eventDirect(db, `console:${lane}`, m, { lane, command, job_id: null, turn_id: turnId, owner }),
  ]);
  return json(shapeMessage((ins.results as MessageRow[])[0]), 201);
};

/** The lane console's state and what it said after ?after=<seq>, so a relay can wait for its reply; a daily report (v3.120) is none. */
const readConsole: Handler = async (c) => {
  const q = Object.fromEntries(c.url.searchParams);
  onlyKeys(q, ["after"]);
  const after = seqParam(q.after, "after", 0, 2 ** 53);
  if (after === null) throw new HttpError(422, "bad_body", "after is required");
  const lane = c.caller.lane!;
  const { results } = await c.env.DB.prepare(
    `SELECT ${MSG_COLS} FROM console_messages WHERE lane = ? AND terminal = 1 AND seq > ? AND role IN ('console', 'system') AND kind IN ('text', 'error') AND json_extract(body, '$.report') IS NULL ORDER BY seq LIMIT 200`,
  ).bind(lane, after).all<MessageRow>();
  return json({ ...(await consoleView(c.env.DB, lane, 1, c.now)), messages: results.map(shapeMessage) });
};

/** v3.120: the lane's status report, as one part of the Concierge's report of every lane. */
const report: Handler = async (c) => {
  onlyKeys(Object.fromEntries(c.url.searchParams), []);
  return json(await requestedReport(c.env.DB, c.caller.lane!, "concierge", c.now));
};

/** v3.120: the time of the Concierge's own daily report; a lane's is set by that lane's console. */
const reportTime: Handler = async (c) => {
  const { turnId, owner } = await ownerTurn(c);
  const cc: Ctx = { ...c, caller: { ...c.caller, actor: "concierge" } };
  const action = eventDirect(c.env.DB, "console:concierge", meta(cc, "concierge.action"), { lane: null, command: "report-time", job_id: null, turn_id: turnId, owner });
  return setReportTime(cc, "concierge", [action]);
};

const route = (method: string, path: string, command: string, h: Handler): Route =>
  ({ method, pattern: new RegExp(`^/concierge/lanes/(${LANES.join("|")})${path}$`), bases: ["device"], handler: as(command, h) });

export const conciergeRoutes: Route[] = [
  route("GET", "/jobs", "list", list),
  route("POST", "/jobs", "create", createJob),
  route("GET", "/jobs/([^/]+)", "show", onJob(get)),
  route("POST", "/jobs/([^/]+)/submit", "submit", submit),
  route("POST", "/jobs/([^/]+)/approve", "approve", approve),
  route("POST", "/jobs/([^/]+)/reject", "reject", reject),
  route("POST", "/jobs/([^/]+)/retry", "retry", retry),
  route("POST", "/jobs/([^/]+)/cancel", "cancel", cancel),
  route("POST", "/jobs/([^/]+)/questions/([^/]+)/answer", "answer", answerOnJob),
  route("POST", "/console/messages", "relay", relay),
  route("GET", "/console", "read", readConsole),
  route("GET", "/report", "report", report),
  { method: "POST", pattern: /^\/concierge\/report-time$/, bases: ["device"], handler: reportTime },
];
