import { eventDirect } from "../events";
import { HttpError, json, notFound } from "../http";
import { jsonBody, type Ctx, type Route } from "../router";
import { enqueue } from "../notify";
import { iso } from "../time";
import { assertHubRepos } from "../hub-repos";
import { badBody, LANES, oneOf, onlyKeys, repoName, reqStr } from "../validate";

const KINDS = ["add", "move", "delete", "other"] as const;
const STATES = ["pending", "approved", "rejected"] as const;
const KIND_WORD = { add: "Add", move: "Move", delete: "Delete", other: "Change" } as const;

interface ProposalRow { id: string; lane: string; kind: string; title: string; detail: string; state: string; created_at: string; created_by: string; decided_at: string | null; decided_by: string | null }
const toProposal = (r: ProposalRow) => ({ ...r, detail: JSON.parse(r.detail) as Record<string, unknown> });

export const alreadyDecided = () => new HttpError(409, "already_decided", "the proposal is already decided");

/** Decides a pending proposal; null when it was already decided. Throws 404 for an unknown id. */
export async function decideProposal(db: D1Database, id: string, decision: "approve" | "reject", actor: string, nowMs: number) {
  const at = iso(nowMs);
  const state = decision === "approve" ? "approved" : "rejected";
  const [upd, , sel] = await db.batch([
    db.prepare("UPDATE proposals SET state = ?, decided_at = ?, decided_by = ? WHERE id = ? AND state = 'pending' RETURNING id").bind(state, at, actor, id),
    db.prepare("INSERT INTO events (at, actor, type, subject_id, data) SELECT ?, ?, 'proposal.decided', id, json_object('state', state) FROM proposals WHERE id = ? AND decided_at = ? AND decided_by = ?")
      .bind(at, actor, id, at, actor),
    db.prepare("SELECT * FROM proposals WHERE id = ?").bind(id),
  ]);
  const row = (sel.results as ProposalRow[])[0];
  if (!row) throw notFound("no such proposal");
  return upd.results.length ? toProposal(row) : null;
}

/** v3.38: the repos a hub proposal names in detail.repo and detail.related_repos. */
function detailRepos(d: Record<string, unknown>): string[] {
  const related = d.related_repos ?? [];
  if (!Array.isArray(related)) throw badBody("detail.related_repos must be an array of owner/name");
  return [...(d.repo === undefined ? [] : [repoName(d.repo, "detail.repo")]), ...related.map((r) => repoName(r, "detail.related_repos"))];
}

async function create(c: Ctx): Promise<Response> {
  const b = jsonBody(c);
  // v3.13: a device's (or MCP caller's) proposal is in its own lane; a person may pick one (default personal).
  onlyKeys(b, c.caller.lane ? ["kind", "title", "detail"] : ["kind", "title", "detail", "lane"]);
  const lane = c.caller.lane ?? (b.lane === undefined ? "personal" : oneOf(b.lane, "lane", LANES));
  const kind = oneOf(b.kind, "kind", KINDS);
  const title = reqStr(b.title, "title", 1000);
  const detail = b.detail ?? {};
  if (!detail || typeof detail !== "object" || Array.isArray(detail)) throw badBody("detail must be an object");
  const text = JSON.stringify(detail);
  if (text.length > 20_000) throw badBody("detail is too long");
  if (lane === "hub") await assertHubRepos(c.env.DB, lane, detailRepos(detail as Record<string, unknown>));
  const id = crypto.randomUUID();
  const at = iso(c.now);
  const db = c.env.DB;
  const [, , sel] = await db.batch([
    db.prepare("INSERT INTO proposals (id, lane, kind, title, detail, state, created_at, created_by) VALUES (?, ?, ?, ?, ?, 'pending', ?, ?)").bind(id, lane, kind, title, text, at, c.caller.actor),
    eventDirect(db, id, { at, actor: c.caller.actor, type: "proposal.created" }, { kind }),
    db.prepare("SELECT * FROM proposals WHERE id = ?").bind(id),
    ...enqueue(db, {
      kind: "proposal",
      dedupe_key: `proposal:${id}`,
      title: "Calendar change to approve",
      body: `${KIND_WORD[kind]}: ${title}`,
      actions: [{ label: "Approve", a: "approve", p: id }, { label: "Reject", a: "reject", p: id }],
    }, c.now),
  ]);
  return json(toProposal((sel.results as ProposalRow[])[0]), 201);
}

async function list(c: Ctx): Promise<Response> {
  const q = c.url.searchParams;
  // v3.13: a device lists only its own lane; a person sees both and may filter with ?lane=.
  onlyKeys(Object.fromEntries(q), c.caller.lane ? ["state"] : ["state", "lane"]);
  const state = q.has("state") ? oneOf(q.get("state"), "state", STATES) : null;
  const lane = c.caller.lane ?? (q.has("lane") ? oneOf(q.get("lane"), "lane", LANES) : null);
  const { results } = await c.env.DB.prepare("SELECT * FROM proposals WHERE (?1 IS NULL OR state = ?1) AND (?2 IS NULL OR lane = ?2) ORDER BY created_at, id LIMIT 1000")
    .bind(state, lane).all<ProposalRow>();
  return json(results.map(toProposal));
}

async function decide(c: Ctx): Promise<Response> {
  const b = jsonBody(c);
  onlyKeys(b, ["decision"]);
  const decision = oneOf(b.decision, "decision", ["approve", "reject"] as const);
  const p = await decideProposal(c.env.DB, c.params[0], decision, c.caller.actor, c.now);
  if (!p) throw alreadyDecided();
  return json(p);
}

export const proposalRoutes: Route[] = [
  { method: "POST", pattern: /^\/proposals$/, bases: ["device", "person"], handler: create },
  { method: "GET", pattern: /^\/proposals$/, bases: ["device", "person"], handler: list },
  { method: "POST", pattern: /^\/proposals\/([^/]+)\/decide$/, bases: ["person"], handler: decide },
];
