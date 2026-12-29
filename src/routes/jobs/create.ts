import { MANAGER_JOBS_PER_DAY, placeJob, priorityBody } from "../../boards";
import { iso } from "../../time";
import { eventFor, newToken } from "../../events";
import { HttpError, json, notFound } from "../../http";
import { jsonBody, type Ctx } from "../../router";
import { LANES, oneOf, onlyKeys, relatedRepos, repoName, reqStr } from "../../validate";
import { assertHubRepos } from "../../hub-repos";
import { wrongLane } from "../tasks";
import { scheduleBody } from "./schedule";
import { activity, AGENTS, conciergeLog, DRIVES, JOB_COLS, JOB_DATA, meta, progressSince, TALK_AGENTS, withQuestions, type JobRow } from "./shared";

export async function create(c: Ctx): Promise<Response> {
  const b = jsonBody(c);
  onlyKeys(b, ["lane", "repo", "path", "title", "prompt", "idempotency_key", "flow", "related_repos", "drive", "requested_agent", "start_at", "after", "repeat", "priority"]);
  const drive = b.drive === undefined ? "auto" : oneOf(b.drive, "drive", DRIVES);
  const requested = b.requested_agent === undefined ? null : oneOf(b.requested_agent, "requested_agent", AGENTS);
  if (drive === "plan" && !TALK_AGENTS.some((a) => a === requested)) throw new HttpError(422, "bad_body", `drive plan is only for a job that talks to a UI agent (requested_agent ${TALK_AGENTS.join(", ")}); every other job runs in AUTO`);
  const priority = priorityBody(b.priority);
  const flow = b.flow === undefined ? "v3" : oneOf(b.flow, "flow", ["v1", "v3"] as const);
  const j = {
    lane: oneOf(b.lane, "lane", LANES),
    // v3.51: a v3 job may leave its repo to the Qualifier; "" is the stored "no repo".
    repo: b.repo === undefined && flow === "v3" ? "" : repoName(b.repo, "repo"),
    path: reqStr(b.path, "path", 1000),
    title: reqStr(b.title, "title", 1000),
    prompt: reqStr(b.prompt, "prompt", 100_000),
    idempotency_key: reqStr(b.idempotency_key, "idempotency_key", 500),
  };
  if (b.drive !== undefined && flow !== "v3") throw new HttpError(422, "bad_body", "drive is for v3 jobs");
  if (requested && flow !== "v3") throw new HttpError(422, "bad_body", "requested_agent is for v3 jobs");
  if (b.related_repos !== undefined && flow !== "v3") throw new HttpError(422, "bad_body", "related_repos is for v3 jobs");
  if (b.related_repos !== undefined && !j.repo) throw new HttpError(422, "bad_body", "related_repos needs a repo");
  const relatedList = b.related_repos === undefined ? null : relatedRepos(b.related_repos, j.repo);
  const related = relatedList && JSON.stringify(relatedList);
  // v3.1: a device creates only v3 drafts, in its own lane (a person still approves before anything builds).
  if (c.caller.kind === "device") {
    if (flow !== "v3") throw notFound("a device creates only flow v3 jobs");
    if (j.lane !== c.caller.lane) throw wrongLane();
  }
  if (c.caller.projectId && (b.repo !== undefined || b.related_repos !== undefined)) {
    const p = await c.env.DB.prepare("SELECT kind FROM projects WHERE id = ?").bind(c.caller.projectId).first<{ kind: string }>();
    if (p?.kind === "workspace") throw new HttpError(422, "bad_body", "a workspace job has no repo");
  }
  await assertHubRepos(c.env.DB, j.lane, [j.repo, ...(relatedList ?? [])].filter(Boolean));
  const sched = await scheduleBody(c, b, j.lane);
  if (sched && flow !== "v3") throw new HttpError(422, "bad_body", "start_at and after are for v3 jobs");
  const db = c.env.DB;
  const at = iso(c.now);
  const token = newToken();
  const projectId = c.caller.projectId ?? null;
  const place = placeJob({ lane: j.lane, projectId, priority });
  const capped = place.standing_board !== null && j.idempotency_key.startsWith("pm:");
  // INDEXED BY: https://www.sqlite.org/lang_indexedby.html
  const cap = capped ? "(SELECT COUNT(*) FROM jobs INDEXED BY jobs_manager WHERE standing_board = ? AND created_at > ? AND idempotency_key >= 'pm:' AND idempotency_key < 'pm;') < ?" : "1";
  const capBinds = capped ? [place.standing_board, iso(c.now - 86_400_000), MANAGER_JOBS_PER_DAY] : [];
  const [, , sel] = await db.batch([
    db.prepare(
      `INSERT INTO jobs (id, lane, repo, path, title, prompt, idempotency_key, state, attempts, created_at, updated_at, wtoken, flow, last_activity_at, related_repos, created_by, drive, start_at, after_job_id, after_delay_min, requested_agent, project_id, project_role, priority, standing_board)
       SELECT ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE ${cap} ON CONFLICT (idempotency_key) DO NOTHING`,
    ).bind(crypto.randomUUID(), j.lane, j.repo, j.path, j.title, j.prompt, j.idempotency_key, flow === "v3" ? "draft" : "ready", at, at, token, flow, activity(c), related, c.caller.actor, drive, sched?.start_at ?? null, sched?.after_job_id ?? null, sched?.after_delay_min ?? null, requested,
      projectId, projectId ? "change" : null, place.priority, place.standing_board, ...capBinds),
    eventFor(db, "jobs", token, meta(c, "job.created"), JOB_DATA),
    db.prepare(`SELECT ${JOB_COLS}, wtoken FROM jobs WHERE idempotency_key = ?`).bind(j.idempotency_key),
    ...conciergeLog(db, c, "jobs", token),
  ]);
  const found = sel.results as (JobRow & { wtoken: string })[];
  if (found.length === 0) throw new HttpError(429, "manager_limit", `at most ${MANAGER_JOBS_PER_DAY} project manager (pm:) jobs per standing board in 24 hours`);
  const { wtoken, ...row } = found[0];
  if (c.caller.lane && row.lane !== c.caller.lane) throw wrongLane();
  if (wtoken !== token && row.project_id !== projectId) {
    throw new HttpError(409, "idempotency_conflict", "this idempotency_key belongs to a job in another project or outside any project");
  }
  return json((await withQuestions(db, [row as JobRow]))[0], wtoken === token ? 201 : 200);
}

/** GET /jobs/:id; progress_since (v3.33) returns only newer progress. */
export async function get(c: Ctx): Promise<Response> {
  const q = Object.fromEntries(c.url.searchParams);
  onlyKeys(q, ["progress_since"]);
  const since = progressSince(q);
  const [id] = c.params;
  const row = await c.env.DB
    .prepare(`SELECT ${JOB_COLS} FROM jobs WHERE id = ?1 AND (?2 IS NULL OR lane = ?2)`)
    .bind(id, c.caller.lane)
    .first<JobRow>();
  if (!row) throw notFound("no such job");
  return json((await withQuestions(c.env.DB, [row], since))[0]);
}
