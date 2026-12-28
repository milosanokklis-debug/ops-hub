/**
 * Contract v3.110: a job asks the owner to move its own branch ops/<job id> of one of its repos back to a commit. The
 * owner approves exactly the tip and target he is shown, the asking device's listener code (no agent) makes the move,
 * and the job goes on. The branch name always comes from the job id.
 * Contract v3.111: kind `delete` asks for the deletion of one branch or `deleted/...` tag instead. The owner's approval
 * works once, and the device keeps a private backup. v3.112: he can give it through his lane console too
 * (console-ref-deletions.ts).
 */
import { isOwner } from "../auth";
import { scrub } from "../connections";
import type { EventMeta } from "../events";
import { HttpError, json, notFound } from "../http";
import { jsonBody, type Ctx, type Route } from "../router";
import { iso } from "../time";
import { badBody, int, isoTime, oneOf, onlyKeys, repoName, reqStr } from "../validate";
import { sweepCommands } from "./commands";
import { badState, clearFlag, forbidden, jobHead, leaseLost, setFlag } from "./jobs/shared";

const SHA = /^[0-9a-f]{40}$/;
const MAX_COMMITS = 50;
export const LIST_CAP = 20;
const TIMED_OUT = "timed out: the device did not finish";
const MAX_REF = 250;
const MAX_OTHERS = 50;
/** What `git check-ref-format` refuses, wildcards included. */
const ODD_REF = /[\x00-\x20\x7f~^:?*[\\]|\.\.|@\{|\/\/|\/\.|\/$|\.$|\.lock(\/|$)/;

interface Commit { sha: string; subject: string }
interface Base { id: string; job_id: string; repo: string; tip: string; why: string; device_id: string; device_name: string; state: string; note: string | null; command_id: string | null; created_at: string; updated_at: string }
interface Move extends Base { kind: "move"; target: string; commits: string }
interface Deletion extends Base { kind: "delete"; ref: string; commit_sha: string; facts: string; backup_path: string | null; backup_sha256: string | null; deleted_at: string | null; approval: string | null; lost: number }
export type Row = Move | Deletion;
/** v3.112: how the owner approved a deletion through his lane console. */
export interface Approval { via: "console"; words: string; lane: string; terminal: number; turn_id: string; message_seq: number; at: string }

/** SQL on `branch_repairs r`: its command ended without a result, so a `running` request reads as failed. */
const LOST = "(r.state = 'running' AND NOT EXISTS (SELECT 1 FROM commands c WHERE c.id = r.command_id AND c.state IN ('pending', 'running')))";
/** SQL on `branch_repairs`: the owner can approve it. A deletion that failed has spent its approval. */
const WAITS = "(state = 'open' OR (state = 'failed' AND kind = 'move'))";
export const SELECT = `SELECT r.id, r.job_id, r.repo, r.kind, r.tip, r.target, r.commits, r.ref, r.commit_sha, r.facts, r.backup_path, r.backup_sha256, r.deleted_at, r.approval,
  r.why, r.device_id, r.command_id, r.created_at, r.updated_at, (SELECT name FROM devices WHERE id = r.device_id) AS device_name, ${LOST} AS lost,
  CASE WHEN ${LOST} THEN 'failed' ELSE r.state END AS state, CASE WHEN ${LOST} THEN '${TIMED_OUT}' ELSE r.note END AS note FROM branch_repairs r WHERE `;

function approvalView(stored: string | null) {
  if (!stored) return null;
  const { via, words, terminal, turn_id, message_seq, at } = JSON.parse(stored) as Approval;
  return { via, words, terminal, turn_id, message_seq, at };
}

export function view(r: Row) {
  const { id, job_id, repo, tip, why, state, note, created_at, updated_at } = r;
  const shown = { id, job_id, repo, tip, why, state, note, created_at, updated_at };
  if (r.kind === "move") return { ...shown, kind: r.kind, branch: `ops/${job_id}`, target: r.target, commits: JSON.parse(r.commits) as Commit[] };
  const { kind, ref, commit_sha: commit, device_name, backup_path, backup_sha256, deleted_at } = r;
  return { ...shown, kind, ref, commit, ...(JSON.parse(r.facts) as Facts), device_name, backup_path, backup_sha256, deleted_at, approval: approvalView(r.approval), lost: !!r.lost };
}

const reasonOf = (r: { repo: string; why: string; ref?: string | null }) => (r.ref ? `ref deletion ${r.repo} ${r.ref}: ${r.why}` : `branch repair ${r.repo}: ${r.why}`);

export async function load(db: D1Database, id: string): Promise<Row> {
  const r = await db.prepare(`${SELECT} r.id = ?`).bind(id).first<Row>();
  if (!r) throw notFound("no such branch repair");
  return r;
}

async function find(c: Ctx): Promise<Row> {
  const r = await load(c.env.DB, c.params[0]);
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
  const { results } = await db.prepare(`SELECT id, repo, why, ref FROM branch_repairs WHERE job_id = ?1 AND ${WAITS} AND EXISTS (SELECT 1 FROM jobs WHERE id = ?1 AND state != 'done') ORDER BY created_at, id`)
    .bind(jobId).all<{ id: string; repo: string; why: string; ref: string | null }>();
  const next = results.find((r) => reasonOf(r) !== over);
  return next ? setFlag(db, jobId, "helpmee", reasonOf(next), m, `EXISTS (SELECT 1 FROM branch_repairs WHERE id = ? AND ${WAITS})`, [next.id]) : [];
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

/** A full ref that may be deleted: a branch or a deleted/... tag, never a wildcard or a protected branch. */
function deletableRef(v: unknown, defaultBranch: string): string {
  const [, branch] = typeof v === "string" ? /^refs\/heads\/(.+)$/.exec(v) ?? [] : [];
  if (typeof v !== "string" || v.length > MAX_REF || ODD_REF.test(v) || !(branch || /^refs\/tags\/deleted\/./.test(v)))
    throw badBody("ref must be refs/heads/<branch> or refs/tags/deleted/<name>, written out in full");
  if (branch && (["main", "master"].includes(branch.toLowerCase()) || branch === defaultBranch)) throw badBody(`${branch} is never deleted`);
  return v;
}

interface Facts { others: string[]; others_total: number; pull: string | null; commit_count: number; commit_date: string }

/** What the owner is shown about a deletion, beside its ref and commit. Never a commit message: it may be the private text. */
function deletionFacts(b: Record<string, unknown>): Facts {
  const { others, pull } = b;
  if (!Array.isArray(others) || others.length > MAX_OTHERS || others.some((x) => typeof x !== "string" || !x.startsWith("refs/") || x.length > MAX_REF))
    throw badBody(`others must be a list of at most ${MAX_OTHERS} full refs`);
  const others_total = int(b.others_total, "others_total");
  if (others_total < others.length) throw badBody("others_total is smaller than the list");
  if (pull !== null && (typeof pull !== "string" || !/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+$/.test(pull))) throw badBody("pull must be a GitHub PR url or null");
  return { others, others_total, pull, commit_count: int(b.commit_count, "commit_count"), commit_date: isoTime(b.commit_date, "commit_date") };
}

async function file(c: Ctx): Promise<Response> {
  const [jobId] = c.params;
  const b = jsonBody(c);
  const kind = b.kind === undefined ? "move" : oneOf(b.kind, "kind", ["move", "delete"]);
  onlyKeys(b, ["kind", "repo", "tip", "why", ...(kind === "move" ? ["target", "commits"] : ["ref", "commit", "default_branch", "others", "others_total", "pull", "commit_count", "commit_date"])]);
  const db = c.env.DB;
  const head = await jobHead(c, jobId);
  if (head.flow !== "v3") throw badState("branch repairs are for v3 jobs");
  if (head.state === "done") throw new HttpError(409, "job_done", "the job is done: its branch is not repaired");
  if (head.claimed_by !== c.caller.deviceId) throw leaseLost();
  const wanted = repoName(b.repo, "repo").toLowerCase();
  const job = await db.prepare("SELECT repo, related_repos FROM jobs WHERE id = ?").bind(jobId).first<{ repo: string; related_repos: string | null }>();
  const repo = [job!.repo, ...(JSON.parse(job!.related_repos ?? "[]") as string[])].find((r) => r.toLowerCase() === wanted);
  if (!repo) throw badBody("repo is not one of this job's repos");
  const tip = sha(b.tip, "tip");
  const why = reqStr(b.why, "why", 1000);
  let set: { target?: string; commits?: string; ref?: string; commit_sha?: string; facts?: string };
  if (kind === "move") {
    const target = sha(b.target, "target");
    if (tip === target) throw badBody("target is the tip: there is nothing to move");
    set = { target, commits: JSON.stringify(commitList(b.commits, tip, target)) };
  } else set = { ref: deletableRef(b.ref, reqStr(b.default_branch, "default_branch", MAX_REF)), commit_sha: sha(b.commit, "commit"), facts: JSON.stringify(deletionFacts(b)) };
  const id = crypto.randomUUID();
  const at = iso(c.now);
  const [ins] = await db.batch([
    db.prepare(`INSERT OR IGNORE INTO branch_repairs (id, job_id, repo, tip, why, device_id, state, created_at, updated_at, kind, target, commits, ref, commit_sha, facts)
      VALUES (?, ?, ?, ?, ?, ?, 'open', ?, ?, ?, ?, ?, ?, ?, ?)`)
      .bind(id, jobId, repo, tip, why, c.caller.deviceId, at, at, kind, set.target ?? null, set.commits ?? null, set.ref ?? null, set.commit_sha ?? null, set.facts ?? null),
    ...setFlag(db, jobId, "helpmee", reasonOf({ repo, why, ref: set.ref }), { at, actor: c.caller.actor, type: "flag.set" }, "EXISTS (SELECT 1 FROM branch_repairs WHERE id = ?)", [id]),
  ]);
  if (!ins.meta.changes) throw badState(`a ${kind === "move" ? "branch repair" : "deletion"} of ${set.ref ?? repo} already waits for the owner`);
  return json(view((await db.prepare(`${SELECT} r.id = ?`).bind(id).first<Row>())!));
}

function ownerOnly(c: Ctx): void {
  if (!isOwner(c.caller) || c.caller.console) throw forbidden("only the owner decides a branch repair or a deletion");
}

/** A deletion's approval works once: only an open one can be approved. */
const undecided = (r: Row) => {
  if (r.state !== "open" && !(r.kind === "move" && r.state === "failed")) throw badState(`this request is ${r.state}`);
};

async function approve(c: Ctx): Promise<Response> {
  ownerOnly(c);
  const b = jsonBody(c);
  await sweepCommands(c.env.DB, c.now);
  return start(c, await find(c), b);
}

/**
 * The one way an approval starts its command, from the website or (with `approval`) the lane console: the request is
 * still undecided and `b` names exactly what the owner was shown.
 */
export async function start(c: Ctx, r: Row, b: Record<string, unknown>, approval: Approval | null = null): Promise<Response> {
  const db = c.env.DB;
  undecided(r);
  const shown = r.kind === "move" ? { tip: r.tip, target: r.target } : { tip: r.tip, commit: r.commit_sha, ref: r.ref };
  onlyKeys(b, Object.keys(shown));
  const seen = Object.entries(shown).map(([k, v]) => (k === "ref" ? reqStr(b.ref, "ref", MAX_REF) : sha(b[k], k)) === v);
  if (seen.includes(false)) throw badState("this is not the request you were shown: reload the page");
  if ((await jobHead(c, r.job_id)).state === "done") throw new HttpError(409, "job_done", "the job is done: its branches stay as they are");
  const command = crypto.randomUUID();
  const at = iso(c.now);
  const [, upd] = await db.batch([
    db.prepare(`INSERT OR IGNORE INTO commands (id, kind, device_id, state, created_at, created_by, reason)
      SELECT ?, 'branch_repair', r.device_id, 'pending', ?, ?, 'manual' FROM branch_repairs r WHERE r.id = ? AND (${WAITS} OR (r.kind = 'move' AND ${LOST}))`).bind(command, at, c.caller.actor, r.id),
    db.prepare("UPDATE branch_repairs SET state = 'running', note = NULL, command_id = ?1, decided_by = ?2, updated_at = ?3, approval = ?5 WHERE id = ?4 AND EXISTS (SELECT 1 FROM commands WHERE id = ?1)")
      .bind(command, c.caller.actor, at, r.id, approval && JSON.stringify(approval)),
  ]);
  if (!upd.meta.changes) throw new HttpError(409, "busy", "another command is running on this device; try again in a few minutes");
  return json(view(await load(db, r.id)));
}

/** What the job reads after a done request, so its next push does not undo it. */
const followUp = (r: Row, backup: Backup | null) =>
  r.kind === "move"
    ? `. Before the next commit or push, in the worktree of ${r.repo}: git fetch origin && git reset --hard ${r.target}, or the push brings the removed commits back`
    : `. Private backup on ${r.device_name}: ${backup!.path} (sha256 ${backup!.sha256}). Never push commit ${r.commit_sha} or a tag on it again: before the next push, rebuild every local branch that holds it without it`;

/**
 * The statements that follow a request's move to `state` (written in the same batch with updated_at `at`). A failed
 * branch repair can be tried again: its helpmee is set again when it is gone. Else the helpmee clears, the job's log
 * says what happened (with a devops flag when nothing came of it), and the next request's helpmee is set.
 */
async function settled(c: Ctx, r: Row, state: "done" | "failed" | "outdated" | "declined", note: string, at: string, backup: Backup | null = null): Promise<D1PreparedStatement[]> {
  const db = c.env.DB;
  const m: EventMeta = { at, actor: c.caller.actor, type: "flag.set" };
  const now = "EXISTS (SELECT 1 FROM branch_repairs WHERE id = ? AND state = ? AND updated_at = ?)";
  const nb = [r.id, state, at];
  if (state === "failed" && r.kind === "move") return setFlag(db, r.job_id, "helpmee", reasonOf(r), m, now, nb);
  const text = `${reasonOf({ ...r, why: state })}: ${note}`;
  const follow = state === "done" ? followUp(r, backup) : "";
  return [
    ...clearFlag(db, r.job_id, "helpmee", m, `reason = ? AND ${now}`, [reasonOf(r), ...nb]),
    db.prepare(`INSERT INTO job_progress (id, job_id, at, actor, text) SELECT ?, ?, ?, ?, ? WHERE ${now}`).bind(crypto.randomUUID(), r.job_id, at, c.caller.actor, text + follow, ...nb),
    ...(state === "outdated" || state === "failed" ? setFlag(db, r.job_id, "devops", `${text}. Read the ${r.kind === "move" ? "branch" : "ref"} again and ask again if it is still needed`, m, now, nb) : []),
    ...(await nextAsk(db, r.job_id, m, reasonOf(r))),
  ];
}

async function decline(c: Ctx): Promise<Response> {
  ownerOnly(c);
  onlyKeys(jsonBody(c), []);
  const r = await find(c);
  // A deletion that ran and never reported may have happened: his "go on" is no "no".
  const lost = r.kind === "delete" && !!r.lost;
  if (!lost) undecided(r);
  const [state, note] = lost ? (["failed", TIMED_OUT] as const) : (["declined", "the owner does not want it; go on without it"] as const);
  const at = iso(c.now);
  const [upd] = await c.env.DB.batch([
    c.env.DB.prepare(`UPDATE branch_repairs AS r SET state = ?, note = ?, decided_by = ?, updated_at = ? WHERE id = ? AND (${WAITS} OR ${LOST})`)
      .bind(state, lost ? note : null, c.caller.actor, at, r.id),
    ...(await settled(c, r, state, note, at)),
  ]);
  if (!upd.meta.changes) throw badState("this request was just decided");
  return json(view(await find(c)));
}

interface Backup { path: string; sha256: string }

function backupOf(b: Record<string, unknown>): Backup {
  const { backup_path: path, backup_sha256: sha256 } = b;
  if (typeof path !== "string" || path.length > 1000 || !/^\/[^\x00-\x1f]+$/.test(path)) throw badBody("backup_path must be a full path");
  if (typeof sha256 !== "string" || !/^[0-9a-f]{64}$/.test(sha256)) throw badBody("backup_sha256 must be a sha256");
  return { path, sha256 };
}

async function result(c: Ctx): Promise<Response> {
  const b = jsonBody(c);
  const r = await find(c);
  const state = oneOf(b.state, "state", ["done", "failed", "outdated"]);
  const deleted = r.kind === "delete" && state === "done";
  onlyKeys(b, ["state", "note", ...(deleted ? ["backup_path", "backup_sha256"] : [])]);
  const note = scrub(reqStr(b.note, "note", 1000));
  const backup = deleted ? backupOf(b) : null;
  const db = c.env.DB;
  const at = iso(c.now);
  // A deletion cannot be tried again, so its true end counts after the command's time limit too.
  const [, ended] = await db.batch([
    db.prepare("UPDATE commands SET state = 'done', finished_at = ?, result = ? WHERE id = ? AND state IN ('pending', 'running')").bind(at, JSON.stringify({ state, note }), r.command_id),
    db.prepare(`UPDATE branch_repairs SET state = ?, note = ?, updated_at = ?, backup_path = ?, backup_sha256 = ?, deleted_at = ?
      WHERE id = ? AND ((state = 'running' AND (kind = 'delete' OR EXISTS (SELECT 1 FROM commands WHERE id = command_id AND finished_at = ?)))
        OR (? AND state = 'failed' AND note = '${TIMED_OUT}'))`)
      .bind(state, note, at, backup?.path ?? null, backup?.sha256 ?? null, deleted ? at : null, r.id, at, deleted ? 1 : 0),
    ...(await settled(c, r, state, note, at, backup)),
  ]);
  if (!ended.meta.changes) throw badState("this request is over");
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
