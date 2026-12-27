import { HttpError, json } from "../../http";
import type { Ctx } from "../../router";
import { onlyKeys, repoName } from "../../validate";
import { parsedOrNull } from "./shared";

// D1 otherwise picks events_type_at and walks every event of the type: https://www.sqlite.org/lang_indexedby.html
const ev = (types: string) => `FROM events e INDEXED BY events_subject_type WHERE e.subject_id = j.id AND e.type IN (${types})`;

/**
 * GET /jobs/history (v3.32): the lane's done jobs, newest first, with what the Qualifier sizes a new job against.
 * builder_minutes sums the job's builder runs (null once the runs are pruned); wall_minutes runs from the first build
 * claim (v1: claim) to the last done, so waits before the build do not count.
 */
export async function history(c: Ctx): Promise<Response> {
  const q = Object.fromEntries(c.url.searchParams);
  onlyKeys(q, ["repo", "limit"]);
  const repo = q.repo === undefined ? null : repoName(q.repo, "repo");
  const limit = q.limit === undefined ? 50 : /^\d{1,3}$/.test(q.limit) ? Number(q.limit) : 0;
  if (limit < 1 || limit > 200) throw new HttpError(422, "bad_body", "limit must be an integer from 1 to 200");
  const { results } = await c.env.DB.prepare(
    `SELECT j.id, j.repo, j.title, j.agent, j.tier, j.mode,
       (SELECT MAX(p.of) FROM job_progress p WHERE p.job_id = j.id) AS steps,
       (SELECT ROUND(SUM(r.duration_ms) / 60000.0, 1) FROM agent_runs r INDEXED BY agent_runs_job
         WHERE r.job_id = j.id AND r.role = 'builder') AS builder_minutes,
       ROUND((julianday((SELECT MAX(e.at) ${ev("'job.done'")}))
         - julianday((SELECT MIN(e.at) ${ev("'job.claimed'")} AND json_extract(e.data, '$.state') IN ('building', 'claimed')))) * 1440, 1) AS wall_minutes,
       (SELECT COUNT(*) ${ev("'job.rejected'")}) AS rejects,
       (SELECT COUNT(*) ${ev("'job.failed', 'job.lease_expired'")}) AS retries,
       j.estimate, j.project_role
     FROM jobs j
     WHERE (?1 IS NULL OR j.lane = ?1) AND j.state = 'done' AND (?2 IS NULL OR j.repo = ?2)
     ORDER BY j.updated_at DESC, j.id DESC LIMIT ?3`,
  ).bind(c.caller.lane, repo, limit).all<{ estimate: unknown }>();
  return json(results.map((r) => ({ ...r, estimate: parsedOrNull(r.estimate) })));
}
