/**
 * Contract v3.92: what the Concierge may do in each lane. Every route needs a live turn of the concierge console that a
 * verified owner's message started. The caller is then `concierge`, bound for this one request to the lane in the path,
 * so the job routes' own lane checks answer 403 wrong_lane for another lane's job. A command that is not listed here
 * has no route. Every write logs one concierge.action event in its own D1 batch.
 */
import { LANES, onlyKeys } from "../validate";
import { HttpError } from "../http";
import { jsonBody, type Ctx, type Route } from "../router";
import type { Lane } from "../auth";
import { answerOnJob } from "./console-jobs";
import { conciergeTurn } from "./console-turn";
import { create, get } from "./jobs/create";
import { list } from "./jobs/list";
import { approve, cancel, reject, retry, submit } from "./jobs/lifecycle";
import { jobHead } from "./jobs/shared";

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
];
