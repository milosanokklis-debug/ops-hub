/** v3.114: a job far slower than similar ones, or failing twice the same way, becomes evidence on the one live proposal of
 * its cause. The manager of the proposal's hub-lane board accepts it (with a fix job) or dismisses it. */
import { iso } from "../time";
import { json, notFound } from "../http";
import { jsonBody, type Ctx, type Route } from "../router";
import { amount, badBody, oneOf, onlyKeys, reqStr } from "../validate";
import { badState, forbidden, isDevice } from "./jobs/shared";
import { wrongLane } from "./tasks";

const BOARDS = ["agent-improvement", "hub-fixes"] as const;
/** A dismissed cause makes no new proposal for this long. */
const QUIET_MS = 30 * 86_400_000;
const CLOSED = "('done', 'failed', 'dead')";
/** The live proposal of cause ?1; ?2: a dismissal before it no longer counts. */
const LIVE = `SELECT p.id FROM efficiency_proposals p WHERE p.cause = ?1 AND (p.state = 'open'
  OR (p.state = 'accepted' AND EXISTS (SELECT 1 FROM jobs j WHERE j.id = p.fix_job_id AND j.state NOT IN ${CLOSED}))
  OR (p.state = 'dismissed' AND p.decided_at > ?2))`;

/** The one a report lands on: a retried fix job can bring an older proposal back to life beside a newer one. */
const NEWEST_LIVE = `${LIVE} ORDER BY p.created_at DESC LIMIT 1`;

interface Evidence { job_id: string; at: string; text: string; excess_minutes: number; excess_usd: number }

/** POST /efficiency-proposals. The answer carries no text: a cause can have evidence from other lanes. */
async function propose(c: Ctx): Promise<Response> {
  const k = c.caller;
  if (!isDevice(c) || k.turnToken !== undefined) throw forbidden("only a device, outside a console turn, files a proposal");
  const b = jsonBody(c);
  onlyKeys(b, ["cause", "board_id", "title", "job_id", "evidence", "excess_minutes", "excess_usd"]);
  const cause = reqStr(b.cause, "cause", 400);
  if (/\s/.test(cause)) throw badBody("cause must not contain spaces");
  const board = oneOf(b.board_id, "board_id", BOARDS);
  const title = reqStr(b.title, "title", 200).replace(/[\r\n\v\f\u0085\u2028\u2029]+/g, " ");
  const job = reqStr(b.job_id, "job_id", 200);
  const text = reqStr(b.evidence, "evidence", 4000);
  const minutes = amount(b.excess_minutes, "excess_minutes");
  const usd = amount(b.excess_usd, "excess_usd");
  const db = c.env.DB;
  const source = await db.prepare("SELECT lane FROM jobs WHERE id = ?").bind(job).first<{ lane: string }>();
  if (source?.lane !== k.lane) throw wrongLane();

  const at = iso(c.now);
  const since = iso(c.now - QUIET_MS);
  // One batch is one transaction, so two posts at once cannot both find no live proposal.
  const [made, added, live] = await db.batch<{ id: string; cause: string; board_id: string; state: string }>([
    db.prepare(`INSERT INTO efficiency_proposals (id, cause, board_id, title, created_at) SELECT ?3, ?1, ?4, ?5, ?6 WHERE NOT EXISTS (${LIVE})`)
      .bind(cause, since, crypto.randomUUID(), board, title, at),
    db.prepare(`INSERT OR IGNORE INTO efficiency_evidence (proposal_id, job_id, at, text, excess_minutes, excess_usd) SELECT id, ?3, ?4, ?5, ?6, ?7 FROM (${NEWEST_LIVE})`)
      .bind(cause, since, job, at, text, minutes, usd),
    db.prepare(`SELECT id, cause, board_id, state FROM efficiency_proposals WHERE id = (${NEWEST_LIVE})`).bind(cause, since),
  ]);
  const created = made.meta.changes > 0;
  return json({ ...live.results[0], created, added: added.meta.changes > 0 }, created ? 201 : 200);
}

function hubDevice(c: Ctx): void {
  if (!isDevice(c) || c.caller.lane !== "hub") throw forbidden("only a hub-lane device reads and decides proposals");
}

/** GET /efficiency-proposals?state=open: oldest first, with the evidence and its sum. */
async function openProposals(c: Ctx): Promise<Response> {
  hubDevice(c);
  const q = Object.fromEntries(c.url.searchParams);
  onlyKeys(q, ["state"]);
  oneOf(q.state, "state", ["open"]);
  const { results } = await c.env.DB.prepare(
    `SELECT p.id, p.cause, p.board_id, p.title, p.state, p.created_at,
       (SELECT json_group_array(json_object('job_id', e.job_id, 'at', e.at, 'text', e.text, 'excess_minutes', e.excess_minutes, 'excess_usd', e.excess_usd))
         FROM efficiency_evidence e WHERE e.proposal_id = p.id) AS evidence
     FROM efficiency_proposals p WHERE p.state = 'open' ORDER BY p.created_at, p.id`,
  ).all<{ evidence: string }>();
  return json(results.map((p) => {
    const evidence = (JSON.parse(p.evidence) as Evidence[]).sort((x, y) => x.at.localeCompare(y.at));
    const sum = (f: "excess_minutes" | "excess_usd") => Math.round(evidence.reduce((s, e) => s + e[f], 0) * 100) / 100;
    return { ...p, evidence, saving: { minutes: sum("excess_minutes"), usd: sum("excess_usd") } };
  }));
}

/** POST /efficiency-proposals/:id/decide, once. */
async function decide(c: Ctx): Promise<Response> {
  hubDevice(c);
  const b = jsonBody(c);
  onlyKeys(b, ["decision", "fix_job_id", "reason"]);
  const accept = oneOf(b.decision, "decision", ["accept", "dismiss"]) === "accept";
  const reason = reqStr(b.reason, "reason", 4000).trim();
  if (!reason) throw badBody("reason must not be blank");
  if (!accept && b.fix_job_id !== undefined) throw badBody("only accept takes fix_job_id");
  const fix = accept ? reqStr(b.fix_job_id, "fix_job_id", 200) : null;
  const db = c.env.DB;
  const id = c.params[0];
  const p = await db.prepare("SELECT board_id FROM efficiency_proposals WHERE id = ?").bind(id).first<{ board_id: string }>();
  if (!p) throw notFound("no such proposal");
  if (fix && !(await db.prepare(`SELECT 1 FROM jobs WHERE id = ? AND standing_board = ? AND state NOT IN ${CLOSED}`).bind(fix, p.board_id).first()))
    throw badBody("fix_job_id must be an open job of the proposal's board");
  const row = await db.prepare(
    `UPDATE efficiency_proposals SET state = ?, fix_job_id = ?, decided_by = ?, decided_at = ?, decision_note = ? WHERE id = ? AND state = 'open' RETURNING *`,
  ).bind(accept ? "accepted" : "dismissed", fix, c.caller.actor, iso(c.now), reason, id).first();
  if (!row) throw badState("the proposal is decided already");
  return json(row);
}

export const efficiencyRoutes: Route[] = [
  { method: "POST", pattern: /^\/efficiency-proposals$/, bases: ["device"], handler: propose },
  { method: "GET", pattern: /^\/efficiency-proposals$/, bases: ["device"], handler: openProposals },
  { method: "POST", pattern: /^\/efficiency-proposals\/([^/]+)\/decide$/, bases: ["device"], handler: decide },
];
