/** Contract v3.18: the PR record of a lane's jobs (opened when a job first reported the url; the webhook moves state). */
import { eventFor, newToken } from "../events";
import { json, notFound } from "../http";
import { jsonBody, type Ctx, type Route } from "../router";
import { iso } from "../time";
import { isoTime, oneOf, onlyKeys, prUrls, reqStr } from "../validate";
import { AFTER_MERGE_CLEAR, APPROVED, closeQuestions, JOB_DATA, jobHead, jobPrs, oneJob, UNSETTLED } from "./jobs/shared";
import { readLane } from "./lane-query";

/** Records that a PR of the job merged, or that it is deliberately dropped (with the reason), so it no longer holds `done`. */
async function settle(c: Ctx): Promise<Response> {
  const b = jsonBody(c);
  onlyKeys(b, ["url", "state", "reason"]);
  const [url] = prUrls([b.url], "url");
  const state = oneOf(b.state, "state", ["merged", "dropped"] as const);
  const reason = b.reason === undefined && state === "merged" ? null : reqStr(b.reason, "reason", 2000);
  const [id] = c.params;
  await jobHead(c, id);
  const db = c.env.DB;
  const now = iso(c.now);
  const known = await db.prepare(
    `SELECT 1 FROM jobs WHERE id = ?1 AND ?2 IN (SELECT value FROM json_each((SELECT p.urls FROM (${jobPrs()}) p)))
       AND NOT EXISTS (SELECT 1 FROM job_prs o WHERE o.url = ?2 AND o.lane != jobs.lane)`,
  ).bind(id, url).first();
  if (!known) throw notFound("the job has no such PR");
  const set = state === "merged" ? "state = 'merged', merged_at = ?1, closed_at = COALESCE(closed_at, ?1)" : "dropped_at = ?1, dropped_reason = ?3";
  const token = newToken();
  const m = { at: now, actor: c.caller.actor, type: "job.done" };
  await db.batch([
    db.prepare(`UPDATE job_prs SET ${set} WHERE url = ?2 AND ${UNSETTLED}`).bind(now, url, ...(state === "merged" ? [] : [reason])),
    db.prepare(
      `INSERT INTO events (at, actor, type, subject_id, data)
       SELECT ?, ?, 'pr.settled', ?, json_patch('{}', json_object('url', ?, 'settled', ?, 'reason', ?)) WHERE changes() > 0`,
    ).bind(now, c.caller.actor, id, url, state, reason),
    // Nobody holds the job, so nobody would complete it.
    db.prepare(
      `UPDATE jobs SET state = 'done', closed_at = ?1, updated_at = ?1, wtoken = ?2
       WHERE id = ?3 AND flow = 'v3' AND state = 'review' AND claimed_by IS NULL AND (SELECT p.open FROM (${jobPrs()}) p) = '[]' AND ${AFTER_MERGE_CLEAR}`,
    ).bind(now, token, id),
    eventFor(db, "jobs", token, m, JOB_DATA),
    ...closeQuestions(db, token, { ...m, type: "question.closed" }),
  ]);
  return json(await oneJob(db, id));
}

/**
 * The newest unsettled PRs of done jobs: what the listeners' safety net checks on GitHub and settles or reopens. A plan
 * job that its project's start closed without an approval is left out, since reopen refuses it.
 * shortcut: looks at the lane's 50 newest unsettled PRs, when cancelled or open jobs keep that many unsettled at once.
 */
async function unfinishedPrs(c: Ctx) {
  const lane = readLane(c);
  const { results } = await c.env.DB.prepare(
    `SELECT p.url, p.job_id, jobs.title AS job_title, p.repo, p.lane, p.opened_at, p.state, COALESCE(jobs.closed_at, jobs.updated_at) AS job_done_at
     FROM (SELECT * FROM job_prs WHERE ${lane ? "lane = ?" : "1"} AND ${UNSETTLED} ORDER BY opened_at DESC LIMIT 50) p CROSS JOIN jobs ON jobs.id = p.job_id
     WHERE jobs.state = 'done' AND jobs.flow = 'v3' AND jobs.reopen_hold IS NULL AND (jobs.project_role IS NOT 'plan' OR ${APPROVED})
     ORDER BY p.opened_at DESC, p.url LIMIT 20`,
  ).bind(...(lane ? [lane] : [])).all();
  return results;
}

export const prRoutes: Route[] = [
  {
    method: "GET",
    pattern: /^\/prs$/,
    bases: ["device", "person"],
    handler: async (c) => {
      const unfinished = c.url.searchParams.get("unfinished");
      if (unfinished !== null) {
        oneOf(unfinished, "unfinished", ["1"]);
        return json(await unfinishedPrs(c));
      }
      const s = c.url.searchParams.get("since");
      const since = s === null ? null : isoTime(s.replace(" ", "+"), "since");
      // A PR is in the window when it opened, merged or closed in it. job_state lets a reader fall back to the job
      // for repos whose webhook is not set up (their rows stay open).
      const { results } = await c.env.DB.prepare(
        `SELECT p.url, p.job_id, j.title AS job_title, j.state AS job_state, p.repo, p.lane, p.opened_at, p.merged_at, p.closed_at, p.state
         FROM job_prs p LEFT JOIN jobs j ON j.id = p.job_id
         WHERE (?1 IS NULL OR p.lane = ?1) AND (?2 IS NULL OR p.opened_at >= ?2 OR p.merged_at >= ?2 OR p.closed_at >= ?2)
         ORDER BY p.opened_at DESC, p.url LIMIT 1000`,
      ).bind(readLane(c), since).all();
      return json(results);
    },
  },
  { method: "POST", pattern: /^\/jobs\/([^/]+)\/prs\/settle$/, bases: ["device", "person"], handler: settle },
];
