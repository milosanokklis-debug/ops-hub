import { json } from "../../http";
import type { Ctx } from "../../router";
import { isoTime, LANES, oneOf, onlyKeys } from "../../validate";
import { seqParam } from "../console-shared";
import { readLane } from "../lane-query";
import { decodeCursor, encodeCursor } from "./list";
import { READ_STATE, REPO_COL } from "./shared";

/** The sort key as the jobs_closed index stores it (migration 0060): a job without a date sorts last. */
const CLOSED_AT = "COALESCE(closed_at, '')";
const AFTER_EVERY_DATE = "9999";

/**
 * GET /jobs/closed (v3.95): one lane's done jobs (and cancelled ones with cancelled=1), by completion date, newest
 * first and undated last, paged with limit and cursor; since leaves undated jobs out.
 */
export async function closed(c: Ctx): Promise<Response> {
  const q = Object.fromEntries(c.url.searchParams);
  onlyKeys(q, ["lane", "since", "cancelled", "limit", "cursor"]);
  const lane = readLane(c) ?? oneOf(q.lane, "lane", LANES);
  const since = q.since === undefined ? "" : isoTime(q.since, "since");
  const also = q.cancelled !== undefined && oneOf(q.cancelled, "cancelled", ["1"] as const) ? "cancelled" : "done";
  const limit = seqParam(q.limit, "limit", 1, 200) ?? 100;
  const [at, id] = q.cursor === undefined ? [AFTER_EVERY_DATE, ""] : decodeCursor(q.cursor);
  const { results } = await c.env.DB.prepare(
    `SELECT id, lane, ${REPO_COL}, related_repos, title, ${READ_STATE} AS state, pr_url, pr_urls, project_id, project_role, auditor, agent, created_at, closed_at
     FROM jobs WHERE lane = ?1 AND state IN ('done', 'failed') AND ${READ_STATE} IN ('done', ?2)
       AND ${CLOSED_AT} >= ?3 AND ${CLOSED_AT} <= ?4 AND (${CLOSED_AT} < ?4 OR id < ?5)
     ORDER BY ${CLOSED_AT} DESC, id DESC LIMIT ?6`,
  ).bind(lane, also, since, at, id, limit + 1).all<{ id: string; closed_at: string | null; related_repos: string | null; pr_urls: string | null }>();
  const page = results.slice(0, limit);
  const last = page[page.length - 1];
  return json({
    jobs: page.map((r) => ({ ...r, related_repos: JSON.parse(r.related_repos ?? "[]"), pr_urls: JSON.parse(r.pr_urls ?? "[]") })),
    next_cursor: results.length > limit ? encodeCursor(last.closed_at ?? "", last.id) : null,
  });
}
