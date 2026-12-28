/**
 * Contract v3.110: a job asks the owner to move its own branch ops/<job id> of one of its repos back to a commit. The
 * owner approves exactly the tip and target he is shown, the asking device's listener code (no agent) makes the move,
 * and the job goes on. The branch name always comes from the job id.
 */
import { isOwner } from "../auth";
import { scrub } from "../connections";
import type { EventMeta } from "../events";
import { HttpError, json, notFound } from "../http";
import { jsonBody, type Ctx, type Route } from "../router";
import { iso } from "../time";
import { badBody, oneOf, onlyKeys, repoName, reqStr } from "../validate";
import { sweepCommands } from "./commands";
import { badState, clearFlag, forbidden, jobHead, leaseLost, setFlag } from "./jobs/shared";

const SHA = /^[0-9a-f]{40}$/;
const MAX_COMMITS = 50;
const LIST_CAP = 20;
const TIMED_OUT = "timed out: the device did not finish";

interface Commit { sha: string; subject: string }
interface Row { id: string; job_id: string; repo: string; tip: string; target: string; commits: string; why: string; device_id: string; state: string; note: string | null; command_id: string | null; created_at: string; updated_at: string }

/** SQL on `branch_repairs r`: its command ended without a result, so a `running` request reads as failed. */
const LOST = "(r.state = 'running' AND NOT EXISTS (SELECT 1 FROM commands c WHERE c.id = r.command_id AND c.state IN ('pending', 'running')))";
const SELECT = `SELECT r.id, r.job_id, r.repo, r.tip, r.target, r.commits, r.why, r.device_id, r.command_id, r.created_at, r.updated_at,
  CASE WHEN ${LOST} THEN 'failed' ELSE r.state END AS state, CASE WHEN ${LOST} THEN '${TIMED_OUT}' ELSE r.note END AS note FROM branch_repairs r WHERE `;

function view(r: Row) {
  const { device_id: _d, command_id: _c, ...shown } = r;
  return { ...shown, branch: `ops/${r.job_id}`, commits: JSON.parse(r.commits) as Commit[] };
}

const reasonOf = (r: { repo: string; why: string }) => `branch repair ${r.repo}: ${r.why}`;

async function find(c: Ctx): Promise<Row> {
  const r = await c.env.DB.prepare(`${SELECT} r.id = ?`).bind(c.params[0]).first<Row>();
  if (!r) throw notFound("no such branch repair");
  if (c.caller.kind === "device" && r.device_id !== c.caller.deviceId) throw new HttpError(403, "forbidden", "not this device's branch repair");
  return r;
}

/** The facts a claimed `branch_repair` command carries. */
export async function claimedRepair(db: D1Database, commandId: string) {
  const r = await db.prepare(`${SELECT} r.command_id = ?`).bind(commandId).first<Row>();
  return r && view(r);
}

/**
 * A job holds one helpmee at a time, so a request filed under another ask waits. Statements that set the oldest waiting
 * request's helpmee, for the batch that clears the one with reason `over` (null: another kind of ask); they do nothing while a helpmee is active.
 */
export async function nextAsk(db: D1Database, jobId: string, m: EventMeta, over: string | null): Promise<D1PreparedStatement[]> {
  const { results } = await db.prepare("SELECT r.id, r.repo, r.why FROM branch_repairs r JOIN jobs j ON j.id = r.job_id WHERE r.job_id = ? AND r.state IN ('open', 'failed') AND j.state != 'done' ORDER BY r.created_at, r.id")
    .bind(jobId).all<{ id: string; repo: string; why: string }>();
  const next = results.find((r) => reasonOf(r) !== over);
  return next ? setFlag(db, jobId, "helpmee", reasonOf(next), m, "EXISTS (SELECT 1 FROM branch_repairs WHERE id = ? AND state IN ('open', 'failed'))", [next.id]) : [];
}

const sha = (v: unknown, name: string): string => {
  if (typeof v !== "string" || !SHA.test(v)) throw badBody(`${name} must be a full commit sha`);
  return v;
};

function commitList(v: unknown, tip: string, target: string): Commit[] {
  if (!Array.isArray(v) || !v.length || v.length > MAX_COMMITS) throw badBody(`commits must be a list of 1 to ${MAX_COMMITS}`);
  const list = v.map((x, i) => {
    if (!x || typeof x !== "object") throw badBody(`commits[${i}] must be an object`);
    const o = x as Record<string, unknown>;
    onlyKeys(o, ["sha", "subject"]);
    if (typeof o.subject !== "string" || o.subject.length > 200) throw badBody(`commits[${i}].subject must be text of at most 200 characters`);
    return { sha: sha(o.sha, `commits[${i}].sha`), subject: o.subject };
  });
  if (!list.some((x) => x.sha === tip) || list.some((x) => x.sha === target)) throw badBody("commits must hold the tip and not the target");
  return list;
}

async function file(c: Ctx): Promise<Response> {
  const [jobId] = c.params;
  const b = jsonBody(c);
  onlyKeys(b, ["repo", "tip", "target", "commits", "why"]);
  const db = c.env.DB;
  const head = await jobHead(c, jobId);
  if (head.flow !== "v3") throw badState("branch repairs are for v3 jobs");
  if (head.state === "done") throw new HttpError(409, "job_done", "the job is done: its branch is not repaired");
  if (head.claimed_by !== c.caller.deviceId) throw leaseLost();
  const wanted = repoName(b.repo, "repo").toLowerCase();
  const job = await db.prepare("SELECT repo, related_repos FROM jobs WHERE id = ?").bind(jobId).first<{ repo: string; related_repos: string | null }>();
  const repo = [job!.repo, ...(JSON.parse(job!.related_repos ?? "[]") as string[])].find((r) => r.toLowerCase() === wanted);
  if (!repo) throw badBody("repo is not one of this job's repos");
  const [tip, target] = [sha(b.tip, "tip"), sha(b.target, "target")];
  if (tip === target) throw badBody("target is the tip: there is nothing to move");
  const commits = commitList(b.commits, tip, target);
  const why = reqStr(b.why, "why", 1000);
  const id = crypto.randomUUID();
  const at = iso(c.now);
  const [ins] = await db.batch([
    db.prepare("INSERT OR IGNORE INTO branch_repairs (id, job_id, repo, tip, target, commits, why, device_id, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?)")
      .bind(id, jobId, repo, tip, target, JSON.stringify(commits), why, c.caller.deviceId, at, at),
    ...setFlag(db, jobId, "helpmee", reasonOf({ repo, why }), { at, actor: c.caller.actor, type: "flag.set" }, "EXISTS (SELECT 1 FROM branch_repairs WHERE id = ?)", [id]),
  ]);
  if (!ins.meta.changes) throw badState(`a branch repair of ${repo} already waits for the owner`);
  return json(view((await db.prepare(`${SELECT} r.id = ?`).bind(id).first<Row>())!));
}

function ownerOnly(c: Ctx): void {
  if (!isOwner(c.caller)) throw forbidden("only the owner decides a branch repair");
}

const undecided = (r: Row) => {
  if (r.state !== "open" && r.state !== "failed") throw badState(`this branch repair is ${r.state}`);
};

async function approve(c: Ctx): Promise<Response> {
  ownerOnly(c);
  const b = jsonBody(c);
  onlyKeys(b, ["tip", "target"]);
  const [tip, target] = [sha(b.tip, "tip"), sha(b.target, "target")];
  const db = c.env.DB;
  await sweepCommands(db, c.now);
  const r = await find(c);
  undecided(r);
  if (r.tip !== tip || r.target !== target) throw badState("this is not the branch repair you were shown: reload the page");
  if ((await jobHead(c, r.job_id)).state === "done") throw new HttpError(409, "job_done", "the job is done: its branch is not repaired");
  const command = crypto.randomUUID();
  const at = iso(c.now);
  const [, upd] = await db.batch([
    db.prepare(`INSERT OR IGNORE INTO commands (id, kind, device_id, state, created_at, created_by, reason)
      SELECT ?, 'branch_repair', r.device_id, 'pending', ?, ?, 'manual' FROM branch_repairs r WHERE r.id = ? AND (r.state IN ('open', 'failed') OR ${LOST})`).bind(command, at, c.caller.actor, r.id),
    db.prepare("UPDATE branch_repairs SET state = 'running', note = NULL, command_id = ?1, decided_by = ?2, updated_at = ?3 WHERE id = ?4 AND EXISTS (SELECT 1 FROM commands WHERE id = ?1)")
      .bind(command, c.caller.actor, at, r.id),
  ]);
  if (!upd.meta.changes) throw new HttpError(409, "busy", "another command is running on this device; try again in a few minutes");
  return json(view(await find(c)));
}

/**
 * The statements that follow a request's move to `state` (written in the same batch with updated_at `at`). failed: its
 * helpmee is set again when it is gone. Else the helpmee clears, the job's log says what happened (outdated: a devops
 * flag too), and the next request's helpmee is set.
 */
async function settled(c: Ctx, r: Row, state: "done" | "failed" | "outdated" | "declined", note: string, at: string): Promise<D1PreparedStatement[]> {
  const db = c.env.DB;
  const m: EventMeta = { at, actor: c.caller.actor, type: "flag.set" };
  const now = "EXISTS (SELECT 1 FROM branch_repairs WHERE id = ? AND state = ? AND updated_at = ?)";
  const nb = [r.id, state, at];
  if (state === "failed") return setFlag(db, r.job_id, "helpmee", reasonOf(r), m, now, nb);
  const text = `${reasonOf({ repo: r.repo, why: state })}: ${note}`;
  const follow = state === "done" ? `. Before the next commit or push, in the worktree of ${r.repo}: git fetch origin && git reset --hard ${r.target}, or the push brings the removed commits back` : "";
  return [
    ...clearFlag(db, r.job_id, "helpmee", m, `reason = ? AND ${now}`, [reasonOf(r), ...nb]),
    db.prepare(`INSERT INTO job_progress (id, job_id, at, actor, text) SELECT ?, ?, ?, ?, ? WHERE ${now}`).bind(crypto.randomUUID(), r.job_id, at, c.caller.actor, text + follow, ...nb),
    ...(state === "outdated" ? setFlag(db, r.job_id, "devops", `${text}. Read the branch again and ask again if the repair is still needed`, m, now, nb) : []),
    ...(await nextAsk(db, r.job_id, m, reasonOf(r))),
  ];
}

async function decline(c: Ctx): Promise<Response> {
  ownerOnly(c);
  onlyKeys(jsonBody(c), []);
  const r = await find(c);
  undecided(r);
  const at = iso(c.now);
  const [upd] = await c.env.DB.batch([
    c.env.DB.prepare(`UPDATE branch_repairs AS r SET state = 'declined', note = NULL, decided_by = ?, updated_at = ? WHERE id = ? AND (r.state IN ('open', 'failed') OR ${LOST})`).bind(c.caller.actor, at, r.id),
    ...(await settled(c, r, "declined", "the owner does not want it; go on without it", at)),
  ]);
  if (!upd.meta.changes) throw badState("this branch repair was just decided");
  return json(view(await find(c)));
}

async function result(c: Ctx): Promise<Response> {
  const b = jsonBody(c);
  onlyKeys(b, ["state", "note"]);
  const state = oneOf(b.state, "state", ["done", "failed", "outdated"]);
  const note = scrub(reqStr(b.note, "note", 1000));
  const r = await find(c);
  const db = c.env.DB;
  const at = iso(c.now);
  const [ended] = await db.batch([
    db.prepare("UPDATE commands SET state = 'done', finished_at = ?, result = ? WHERE id = ? AND state IN ('pending', 'running')").bind(at, JSON.stringify({ state, note }), r.command_id),
    db.prepare("UPDATE branch_repairs SET state = ?, note = ?, updated_at = ? WHERE id = ? AND state = 'running' AND EXISTS (SELECT 1 FROM commands WHERE id = command_id AND finished_at = ?)")
      .bind(state, note, at, r.id, at),
    ...(await settled(c, r, state, note, at)),
  ]);
  if (!ended.meta.changes) throw badState("this branch repair is over");
  return json(view(await find(c)));
}

export const branchRepairRoutes: Route[] = [
  { method: "POST", pattern: /^\/jobs\/([^/]+)\/branch-repairs$/, bases: ["device"], handler: file },
  {
    method: "GET",
    pattern: /^\/jobs\/([^/]+)\/branch-repairs$/,
    bases: ["person"],
    handler: async (c) => {
      const { results } = await c.env.DB.prepare(`${SELECT} r.job_id = ? ORDER BY r.created_at DESC, r.id LIMIT ${LIST_CAP}`).bind(c.params[0]).all<Row>();
      return json(results.map(view));
    },
  },
  {
    method: "GET",
    pattern: /^\/branch-repairs\/([^/]+)$/,
    bases: ["device", "person"],
    handler: async (c) => {
      const r = await find(c);
      return json(c.caller.kind === "device" ? { ...view(r), command_id: r.command_id } : view(r));
    },
  },
  { method: "POST", pattern: /^\/branch-repairs\/([^/]+)\/approve$/, bases: ["person"], handler: approve },
  { method: "POST", pattern: /^\/branch-repairs\/([^/]+)\/decline$/, bases: ["person"], handler: decline },
  { method: "POST", pattern: /^\/branch-repairs\/([^/]+)\/result$/, bases: ["device"], handler: result },
];
