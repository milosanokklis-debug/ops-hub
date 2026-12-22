import { json } from "../../http";
import type { Ctx } from "../../router";
import { badBody, isoTime, LANES, oneOf, onlyKeys, reqStr } from "../../validate";
import { seqParam } from "../console-shared";
import { readLane } from "../lane-query";
import { decodeCursor, encodeCursor } from "./list";
import { READ_STATE, REPO_COL } from "./shared";

/** The sort key as the jobs_closed index stores it (migration 0060): a job without a date sorts last. */
const CLOSED_AT = "COALESCE(closed_at, '')";
/** The Board's group of a job, as the jobs_group_closed index stores it (migration 0065). */
const GROUP = "COALESCE(project_id, NULLIF(repo, ''), 'none')";
const AFTER_EVERY_DATE = "9999";

/**
 * GET /jobs/closed (v3.95): one lane's done jobs (and cancelled ones with cancelled=1), by completion date, newest
 * first and undated last, paged with limit and cursor; since leaves undated jobs out. v3.99: group keeps the jobs of
 * one project, or of one repo ("none": no repo) outside projects; failed=1 adds that group's failed and dead jobs.
 */
export async function closed(c: Ctx): Promise<Response> {
  const q = Object.fromEntries(c.url.searchParams);
  onlyKeys(q, ["lane", "since", "cancelled", "group", "failed", "limit", "cursor"]);
  const lane = readLane(c) ?? oneOf(q.lane, "lane", LANES);
  const since = q.since === undefined ? "" : isoTime(q.since, "since");
  const flag = (key: "cancelled" | "failed") => q[key] !== undefined && oneOf(q[key], key, ["1"] as const) === "1";
  const group = q.group === undefined ? null : reqStr(q.group, "group", 200);
  const failed = flag("failed");
  if (failed && group === null) throw badBody("failed needs a group");
  const states = ["done", ...(flag("cancelled") ? ["cancelled"] : []), ...(failed ? ["failed", "dead"] : [])].map((s) => `'${s}'`).join(", ");
  const limit = seqParam(q.limit, "limit", 1, 200) ?? 100;
  const [at, id] = q.cursor === undefined ? [AFTER_EVERY_DATE, ""] : decodeCursor(q.cursor);
  const { results } = await c.env.DB.prepare(
    `SELECT id, lane, ${REPO_COL}, related_repos, title, ${READ_STATE} AS state, pr_url, pr_urls, project_id, project_role, auditor, agent, created_at, closed_at
     FROM jobs WHERE lane = ?1 AND ${group === null ? "state IN ('done', 'failed')" : `state IN ('done', 'failed', 'dead') AND ${GROUP} = ?6`} AND ${READ_STATE} IN (${states})
       AND ${CLOSED_AT} >= ?2 AND ${CLOSED_AT} <= ?3 AND (${CLOSED_AT} < ?3 OR id < ?4)
     ORDER BY ${CLOSED_AT} DESC, id DESC LIMIT ?5`,
  ).bind(lane, since, at, id, limit + 1, ...(group === null ? [] : [group])).all<{ id: string; closed_at: string | null; related_repos: string | null; pr_urls: string | null }>();
  const page = results.slice(0, limit);
  const last = page[page.length - 1];
  return json({
    jobs: page.map((r) => ({ ...r, related_repos: JSON.parse(r.related_repos ?? "[]"), pr_urls: JSON.parse(r.pr_urls ?? "[]") })),
    next_cursor: results.length > limit ? encodeCursor(last.closed_at ?? "", last.id) : null,
  });
}
