import { iso } from "../../time";
import { eventFor, newToken } from "../../events";
import { HttpError, json, notFound } from "../../http";
import { jsonBody, type Ctx } from "../../router";
import { LANES, oneOf, onlyKeys, relatedRepos, repoName, reqStr } from "../../validate";
import { wrongLane } from "../tasks";
import { activity, FLAG_KINDS, JOB_COLS, JOB_DATA, meta, STATES, withQuestions, type JobRow } from "./shared";

export async function create(c: Ctx): Promise<Response> {
  const b = jsonBody(c);
  onlyKeys(b, ["lane", "repo", "path", "title", "prompt", "idempotency_key", "flow", "related_repos"]);
  const flow = b.flow === undefined ? "v3" : oneOf(b.flow, "flow", ["v1", "v3"] as const);
  const j = {
    lane: oneOf(b.lane, "lane", LANES),
    repo: repoName(b.repo, "repo"),
    path: reqStr(b.path, "path", 1000),
    title: reqStr(b.title, "title", 1000),
    prompt: reqStr(b.prompt, "prompt", 100_000),
    idempotency_key: reqStr(b.idempotency_key, "idempotency_key", 500),
  };
  if (b.related_repos !== undefined && flow !== "v3") throw new HttpError(422, "bad_body", "related_repos is for v3 jobs");
  const related = b.related_repos === undefined ? null : JSON.stringify(relatedRepos(b.related_repos, j.repo));
  // v3.1: a device creates only v3 drafts, in its own lane (a person still approves before anything builds).
  if (c.caller.kind === "device") {
    if (flow !== "v3") throw notFound("a device creates only flow v3 jobs");
    if (j.lane !== c.caller.lane) throw wrongLane();
  }
  const db = c.env.DB;
  const at = iso(c.now);
  const token = newToken();
  const [, , sel] = await db.batch([
    db.prepare(
      `INSERT INTO jobs (id, lane, repo, path, title, prompt, idempotency_key, state, attempts, created_at, updated_at, wtoken, flow, last_activity_at, related_repos, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (idempotency_key) DO NOTHING`,
    ).bind(crypto.randomUUID(), j.lane, j.repo, j.path, j.title, j.prompt, j.idempotency_key, flow === "v3" ? "draft" : "ready", at, at, token, flow, activity(c), related, c.caller.actor),
    eventFor(db, "jobs", token, meta(c, "job.created"), JOB_DATA),
    db.prepare(`SELECT ${JOB_COLS}, wtoken FROM jobs WHERE idempotency_key = ?`).bind(j.idempotency_key),
  ]);
  const { wtoken, ...row } = (sel.results as (JobRow & { wtoken: string })[])[0];
  if (c.caller.lane && row.lane !== c.caller.lane) throw wrongLane();
  return json((await withQuestions(db, [row as JobRow]))[0], wtoken === token ? 201 : 200);
}

export async function list(c: Ctx): Promise<Response> {
  const q = Object.fromEntries(c.url.searchParams);
  onlyKeys(q, ["flag", "state"]);
  // v3.6: filter by an active flag and by state.
  const flag = q.flag === undefined ? null : oneOf(q.flag, "flag", FLAG_KINDS);
  const state = q.state === undefined ? null : oneOf(q.state, "state", STATES);
  const { results } = await c.env.DB
    .prepare(
      `SELECT ${JOB_COLS} FROM jobs WHERE (?1 IS NULL OR lane = ?1) AND (?2 IS NULL OR state = ?2)
         AND (?3 IS NULL OR EXISTS (SELECT 1 FROM job_flags f WHERE f.job_id = jobs.id AND f.kind = ?3 AND f.cleared_at IS NULL))
       ORDER BY created_at, id LIMIT 1000`,
    )
    .bind(c.caller.lane, state, flag)
    .all<JobRow>();
  return json(await withQuestions(c.env.DB, results));
}

export async function get(c: Ctx): Promise<Response> {
  onlyKeys(Object.fromEntries(c.url.searchParams), []);
  const [id] = c.params;
  const row = await c.env.DB
    .prepare(`SELECT ${JOB_COLS} FROM jobs WHERE id = ?1 AND (?2 IS NULL OR lane = ?2)`)
    .bind(id, c.caller.lane)
    .first<JobRow>();
  if (!row) throw notFound("no such job");
  return json((await withQuestions(c.env.DB, [row]))[0]);
}
