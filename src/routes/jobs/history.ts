import { HttpError, json } from "../../http";
import type { Ctx } from "../../router";
import { jobUsageSql, type JobUsage } from "../../usage";
import { badBody, onlyKeys, reqStr, repoName } from "../../validate";
import { parsedOrNull } from "./shared";

// D1 otherwise picks events_type_at and walks every event of the type: https://www.sqlite.org/lang_indexedby.html
const ev = (types: string) => `FROM events e INDEXED BY events_subject_type WHERE e.subject_id = j.id AND e.type IN (${types})`;

const FIRST_BUILD = `(SELECT MIN(e.at) ${ev("'job.claimed'")} AND json_extract(e.data, '$.state') IN ('building', 'claimed'))`;
/** v3.114: created to the first build claim, and the CI runs of its branch. */
const DETAIL = `,
       ROUND((julianday(${FIRST_BUILD}) - julianday(j.created_at)) * 1440, 1) AS waiting_minutes, j.ci_runs`;

const round = (n: number, digits: number) => Number(n.toFixed(digits));

/**
 * GET /jobs/history (v3.32): the lane's done jobs, newest first, with what the Qualifier sizes a new job against.
 * builder_minutes sums the job's builder runs (null when none reported a duration); wall_minutes runs from the first build
 * claim (v1: claim) to the last done, so waits before the build do not count.
 * v3.114: detail=1 adds DETAIL and the cost and tokens of all its runs (null when no run reported one); v3.120: and the runs
 * without a cost. job=<id> returns that one job with it, in any state ([] when the lane has no such job).
 */
export async function history(c: Ctx): Promise<Response> {
  const q = Object.fromEntries(c.url.searchParams);
  onlyKeys(q, ["repo", "limit", "detail", "job"]);
  if (q.detail !== undefined && q.detail !== "1") throw badBody("detail must be 1");
  const job = q.job === undefined ? null : reqStr(q.job, "job", 200);
  const detail = job !== null || q.detail === "1";
  const repo = q.repo === undefined ? null : repoName(q.repo, "repo");
  const limit = q.limit === undefined ? 50 : /^\d{1,3}$/.test(q.limit) ? Number(q.limit) : 0;
  if (limit < 1 || limit > 200) throw new HttpError(422, "bad_body", "limit must be an integer from 1 to 200");
  const { results } = await c.env.DB.prepare(
    `SELECT j.id, j.repo, j.title, j.agent, j.tier, j.mode,
       (SELECT MAX(p.of) FROM job_progress p WHERE p.job_id = j.id) AS steps,
       ${jobUsageSql("j.id")} AS usage,
       ROUND((julianday((SELECT MAX(e.at) ${ev("'job.done'")}))
         - julianday(${FIRST_BUILD})) * 1440, 1) AS wall_minutes,
       (SELECT COUNT(*) ${ev("'job.rejected'")}) AS rejects,
       (SELECT COUNT(*) ${ev("'job.failed', 'job.lease_expired'")}) AS retries,
       j.estimate, j.project_role${detail ? DETAIL : ""}
     FROM jobs j
     WHERE (?1 IS NULL OR j.lane = ?1) AND ${job === null ? "j.state = 'done'" : "j.id = ?4"} AND (?2 IS NULL OR j.repo = ?2)
     ORDER BY j.updated_at DESC, j.id DESC LIMIT ?3`,
  ).bind(c.caller.lane, repo, limit, ...(job === null ? [] : [job])).all<{ estimate: unknown; usage: string }>();
  return json(results.map(({ usage, ...r }) => {
    const u = JSON.parse(usage) as JobUsage;
    const tokens = [u.input_tokens, u.output_tokens, u.cache_read_tokens, u.cache_write_tokens].filter((n) => n !== null);
    return {
      ...r, estimate: parsedOrNull(r.estimate), builder_minutes: u.builder_ms === null ? null : round(u.builder_ms / 60_000, 1),
      ...(detail && { cost_usd: u.cost_usd === null ? null : round(u.cost_usd, 4), tokens: tokens.length ? tokens.reduce((a, n) => a + n) : null, runs_without_cost: u.runs_without_cost }),
    };
  }));
}
