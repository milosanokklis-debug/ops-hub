/**
 * Contract v3.115: the record of a fast fix in a managed project. A device writes it: DevOps' command opens it, the
 * listener moves it on as GitHub merges the PRs. The hub calls no GitHub: it checks the order of the steps only.
 */
import { eventFor, newToken } from "../events";
import { json, notFound } from "../http";
import { logChange, PROJECT_DATA } from "../projects";
import { jsonBody, type Ctx, type Route } from "../router";
import { badBody, oneOf, onlyKeys, PR_URL, repoName, reqStr } from "../validate";
import { badState, meta } from "./jobs/shared";
import { wrongLane } from "./tasks";

const STATES = ["open", "merged", "closed", "undone", "dropped"] as const;
type State = (typeof STATES)[number];
const STARTERS = ["devops", "pm"] as const;
/** A project shows every fast fix that has not ended and this many that have. */
const ENDED_LIMIT = 20;
const COLS = `id, project_id, job_id, lane, repo, reason, fast_pr, fast_sha, permanent_pr, permanent_sha, undo_pr, undo_sha, undo_reason,
  state, starter, started_by, created_at, updated_at, merged_at, permanent_at, undo_at, ended_at`;
/** Each state a record can move to: the state it comes from, the time it sets and the PR it needs. */
const MOVES: Record<Exclude<State, "open">, { from: State; time: "merged_at" | "ended_at"; needs?: "permanent_pr" | "undo_pr" }> = {
  merged: { from: "open", time: "merged_at" },
  dropped: { from: "open", time: "ended_at" },
  closed: { from: "merged", time: "ended_at", needs: "permanent_pr" },
  undone: { from: "merged", time: "ended_at", needs: "undo_pr" },
};

interface FastFix { id: string; project_id: string; job_id: string; lane: string; repo: string; state: State; permanent_pr: string | null; undo_pr: string | null }

/** The project's (or board's) fast fixes: the open ones oldest first, then the newest ended ones. */
export const fastFixesQuery = (db: D1Database, projectId: string): D1PreparedStatement => db.prepare(
  `SELECT * FROM (SELECT ${COLS} FROM fast_fixes WHERE project_id = ?1 AND ended_at IS NULL ORDER BY created_at, id)
   UNION ALL SELECT * FROM (SELECT ${COLS} FROM fast_fixes WHERE project_id = ?1 AND ended_at IS NOT NULL ORDER BY ended_at DESC, id DESC LIMIT ${ENDED_LIMIT})`,
).bind(projectId);

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

function prOf(v: unknown, name: string, repo: string): string {
  const url = reqStr(v, name, 300);
  if (!PR_URL.test(url) || !same(url.split("/").slice(3, 5).join("/"), repo)) throw badBody(`${name} must be a pull request of ${repo}`);
  return url;
}

function shaOf(v: unknown, name: string): string {
  if (typeof v !== "string" || !/^[0-9a-f]{40}$/.test(v)) throw badBody(`${name} must be a full commit sha`);
  return v;
}

const find = (c: Ctx, by: "id" | "fast_pr", value: string) => c.env.DB.prepare(`SELECT ${COLS} FROM fast_fixes WHERE ${by} = ?`).bind(value).first<FastFix>();

/** The statements that log a write on the row `id` carrying `token` as a change of its project, which is how the PC sees it. */
function logged(c: Ctx, f: { id: string; project_id: string; job_id: string }, token: string, text: string): D1PreparedStatement[] {
  const db = c.env.DB;
  const m = meta(c, "project.change");
  return [
    db.prepare("UPDATE projects SET updated_at = ?1, wtoken = ?2 WHERE id = ?3 AND EXISTS (SELECT 1 FROM fast_fixes WHERE id = ?4 AND wtoken = ?2)").bind(m.at, token, f.project_id, f.id),
    eventFor(db, "projects", token, m, PROJECT_DATA),
    logChange(db, "projects", token, { kind: "job", text: `fast fix ${f.id.slice(0, 8)} ${text}`, jobId: f.job_id }, m.actor, m.at),
  ];
}

interface JobProject { project_id: string; lane: string; repo: string | null; related_repos: string | null; repos: string; mode: string; state: string }

async function open(c: Ctx): Promise<Response> {
  const b = jsonBody(c);
  onlyKeys(b, ["job_id", "repo", "reason", "fast_pr", "fast_sha", "starter"]);
  const jobId = reqStr(b.job_id, "job_id", 100);
  const wanted = repoName(b.repo, "repo");
  const reason = reqStr(b.reason, "reason", 2000);
  const pr = prOf(b.fast_pr, "fast_pr", wanted);
  const sha = shaOf(b.fast_sha, "fast_sha");
  const starter = oneOf(b.starter, "starter", STARTERS);
  const db = c.env.DB;
  const job = await db.prepare("SELECT j.lane, j.repo, j.related_repos, j.project_id, p.repos, p.mode, p.state FROM jobs j LEFT JOIN projects p ON p.id = j.project_id WHERE j.id = ?").bind(jobId).first<JobProject>();
  if (!job) throw notFound("no such job");
  if (job.lane !== c.caller.lane) throw wrongLane();
  if (job.mode !== "managed" || job.state !== "active") throw badState("fast fixes exist only in an active managed project");
  const { results: sections } = await db.prepare("SELECT repo, related_repos FROM project_sections WHERE project_id = ?").bind(job.project_id).all<{ repo: string; related_repos: string }>();
  const repos = [...(JSON.parse(job.repos) as string[]), ...[job, ...sections].flatMap((x) => [x.repo ?? "", ...(JSON.parse(x.related_repos ?? "[]") as string[])])];
  const repo = repos.find((r) => same(r, wanted));
  if (!repo) throw badBody(`${wanted} is not a repo of this project`);
  const f = { id: crypto.randomUUID(), project_id: job.project_id, job_id: jobId };
  const token = newToken();
  const m = meta(c, "project.change");
  await db.batch([
    db.prepare(
      `INSERT INTO fast_fixes (id, project_id, job_id, lane, repo, reason, fast_pr, fast_sha, state, starter, started_by, created_at, updated_at, wtoken)
       SELECT ?, id, ?, lane, ?, ?, ?, ?, 'open', ?, ?, ?, ?, ? FROM projects WHERE id = ? AND mode = 'managed' AND state = 'active' ON CONFLICT (fast_pr) DO NOTHING`,
    ).bind(f.id, jobId, repo, reason, pr, sha, starter, m.actor, m.at, m.at, token, f.project_id),
    ...logged(c, f, token, `opened by ${starter}: ${pr}: ${reason}`),
  ]);
  const row = await find(c, "fast_pr", pr);
  if (!row) throw badState("fast fixes exist only in an active managed project");
  if (row.project_id !== f.project_id) throw badState("this pull request is the fast fix of another project");
  return json(row, row.id === f.id ? 201 : 200);
}

/** One step per call: the new head of the open fast PR, the permanent PR, the undo PR, or the next state. */
function stepOf(b: Record<string, unknown>, f: FastFix, at: string): { from: State; set: Record<string, string | null>; text: string } | null {
  if (b.fast_sha !== undefined) {
    onlyKeys(b, ["fast_sha"]);
    const fast_sha = shaOf(b.fast_sha, "fast_sha");
    return { from: "open", set: { fast_sha }, text: `has a new head ${fast_sha.slice(0, 7)}` };
  }
  if (b.permanent_pr !== undefined) {
    onlyKeys(b, ["permanent_pr", "permanent_sha"]);
    if (f.undo_pr) throw badState(`this fast fix is being undone: ${f.undo_pr}`);
    const permanent_pr = prOf(b.permanent_pr, "permanent_pr", f.repo);
    const permanent_sha = b.permanent_sha === undefined ? null : shaOf(b.permanent_sha, "permanent_sha");
    return { from: "merged", set: { permanent_pr, permanent_sha, permanent_at: at }, text: `has its permanent PR: ${permanent_pr}` };
  }
  if (b.undo_pr !== undefined) {
    onlyKeys(b, ["undo_pr", "undo_sha", "undo_reason"]);
    const undo_pr = prOf(b.undo_pr, "undo_pr", f.repo);
    const undo_reason = reqStr(b.undo_reason, "undo_reason", 2000);
    return { from: "merged", set: { undo_pr, undo_sha: shaOf(b.undo_sha, "undo_sha"), undo_reason, undo_at: at }, text: `is being undone: ${undo_pr}: ${undo_reason}` };
  }
  onlyKeys(b, ["state"]);
  const state = oneOf(b.state, "state", STATES);
  if (state === f.state) return null;
  if (state === "open") throw badState(`this fast fix is ${f.state}`);
  const { from, time, needs } = MOVES[state];
  if (f.state === from && needs && !f[needs]) throw badState(`${state} needs ${needs}`);
  return { from, set: { state, [time]: at }, text: `is ${state}` };
}

async function move(c: Ctx): Promise<Response> {
  const b = jsonBody(c);
  const f = await find(c, "id", c.params[0]);
  if (!f) throw notFound("no such fast fix");
  if (f.lane !== c.caller.lane) throw wrongLane();
  const at = meta(c, "").at;
  const step = stepOf(b, f, at);
  if (!step) return json(f);
  const token = newToken();
  const cols = Object.keys(step.set);
  // A state is what GitHub did, so it is kept also after the project was paused or finished; a new PR needs an active one.
  const guard = "state" in step.set ? "" : "AND state = 'active'";
  const [upd] = await c.env.DB.batch([
    c.env.DB.prepare(
      `UPDATE fast_fixes SET ${cols.map((k) => `${k} = ?`).join(", ")}, updated_at = ?, wtoken = ?
       WHERE id = ? AND state = ? ${"permanent_pr" in step.set ? "AND undo_pr IS NULL" : ""}
         AND EXISTS (SELECT 1 FROM projects WHERE id = fast_fixes.project_id AND mode = 'managed' ${guard})`,
    ).bind(...Object.values(step.set), at, token, f.id, step.from),
    ...logged(c, f, token, step.text),
  ]);
  if (!upd.meta.changes) throw badState(`this fast fix is ${f.state}, or its project is not an active managed one`);
  return json(await find(c, "id", f.id));
}

export const fastFixRoutes: Route[] = [
  { method: "POST", pattern: /^\/fast-fixes$/, bases: ["device"], handler: open },
  { method: "POST", pattern: /^\/fast-fixes\/([^/]+)$/, bases: ["device"], handler: move },
];
