/**
 * Contract v3.92: what the Concierge may do in each lane. Every route needs a live turn of the concierge console that a
 * verified owner's message started. The caller is then `concierge`, bound for this one request to the lane in the path,
 * so the job routes' own lane checks answer 403 wrong_lane for another lane's job. A command that is not listed here
 * has no route. Every write logs one concierge.action event in its own D1 batch.
 */
import { eventDirect } from "../events";
import { badBody, LANES, onlyKeys, reqStr } from "../validate";
import { HttpError, json } from "../http";
import { jsonBody, type Ctx, type Route } from "../router";
import type { Lane } from "../auth";
import { answerOnJob } from "./console-jobs";
import { consoleView, MSG_COLS, ownerMessage, seqParam, shapeMessage, type MessageRow } from "./console-shared";
import { conciergeTurn } from "./console-turn";
import { create, get } from "./jobs/create";
import { list } from "./jobs/list";
import { approve, cancel, reject, retry, submit } from "./jobs/lifecycle";
import { jobHead, meta } from "./jobs/shared";
import { consoleProject, createJob as createProjectJob, createProject, goalBody, listProjects } from "./projects";

type Handler = (c: Ctx) => Promise<Response>;

/** The request as the Concierge in the path's lane; the remaining path params are the job route's. */
async function asConcierge(c: Ctx, command: string): Promise<Ctx> {
  const t = await conciergeTurn(c);
  if (t.state === "stopping") throw new HttpError(409, "bad_state", "the concierge turn is stopping");
  const m = await c.env.DB.prepare(
    "SELECT json_extract(body, '$.owner') AS owner FROM console_messages WHERE lane = 'concierge' AND terminal = ? AND seq <= ? AND role = 'owner' ORDER BY seq DESC LIMIT 1",
  ).bind(t.terminal, t.consumed_seq).first<{ owner: string | null }>();
  if (t.turn_kind !== "owner" || !m?.owner) throw new HttpError(403, "not_owner", "the Concierge acts only in a turn a verified owner started");
  const [lane, ...params] = c.params;
  return {
    ...c, params,
    caller: { kind: "device", actor: "concierge", lane: lane as Lane, console: true, turnKind: "owner", concierge: { command, turnId: t.turn_id!, owner: m.owner } },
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

/** v3.120: always an AI-managed project with a goal; its kind, drive, limits and start stay the owner's. */
const newProject: Handler = (c) => {
  const b = jsonBody(c);
  onlyKeys(b, ["lane", "title", "proposal", "repos", "idempotency_key", "mode", "goal"]);
  if (b.mode !== "managed") throw badBody("mode must be managed");
  goalBody(b.goal);
  return createProject(c);
};

/** v3.120: always a PLAN job, whatever the project's drive, so the owner shapes and approves it. */
const newProjectJob: Handler = (c) => {
  const b = jsonBody(c);
  onlyKeys(b, ["title", "prompt", "repo", "related_repos", "idempotency_key"]);
  return createProjectJob({ ...c, body: JSON.stringify({ ...b, drive: "plan" }) });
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

/** The lane console's state and what it said after ?after=<seq>, so a relay can wait for its reply. */
const readConsole: Handler = async (c) => {
  const q = Object.fromEntries(c.url.searchParams);
  onlyKeys(q, ["after"]);
  const after = seqParam(q.after, "after", 0, 2 ** 53);
  if (after === null) throw new HttpError(422, "bad_body", "after is required");
  const lane = c.caller.lane!;
  const { results } = await c.env.DB.prepare(
    `SELECT ${MSG_COLS} FROM console_messages WHERE lane = ? AND terminal = 1 AND seq > ? AND role IN ('console', 'system') AND kind IN ('text', 'error') ORDER BY seq LIMIT 200`,
  ).bind(lane, after).all<MessageRow>();
  return json({ ...(await consoleView(c.env.DB, lane, 1, c.now)), messages: results.map(shapeMessage) });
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
  route("GET", "/projects", "projects", listProjects),
  route("POST", "/projects", "project-create", newProject),
  route("GET", "/projects/([^/]+)", "project-show", consoleProject),
  route("POST", "/projects/([^/]+)/jobs", "project-job", newProjectJob),
  route("POST", "/console/messages", "relay", relay),
  route("GET", "/console", "read", readConsole),
];
