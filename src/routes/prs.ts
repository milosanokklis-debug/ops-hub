/** Contract v3.17: the PR record of a lane's jobs (opened when a job first reported the url; the webhook moves state). */
import { json } from "../http";
import type { Route } from "../router";
import { isoTime } from "../validate";
import { readLane } from "./lane-query";

export const prRoutes: Route[] = [
  {
    method: "GET",
    pattern: /^\/prs$/,
    bases: ["device", "person"],
    handler: async (c) => {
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
];
