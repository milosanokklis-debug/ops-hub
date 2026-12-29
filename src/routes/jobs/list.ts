import type { Lane } from "../../auth";
import { QUEUE_COLS, QUEUE_ORDER, QUEUED } from "../../boards";
import { json } from "../../http";
import type { Ctx } from "../../router";
import { badBody, isoTime, onlyKeys, oneOf } from "../../validate";
import { seqParam } from "../console-shared";
import { wrongLane } from "../tasks";
import { HELD } from "./schedule";
import { BOARD_COL, parsedOrNull, FLAG_KINDS, JOB_COLS, progressSince, READ_STATE, REPO_COL, STATES, withQuestions, type JobRow } from "./shared";

export const SUMMARY_COLS = `id, lane, ${REPO_COL}, title, ${READ_STATE} AS state, pr_url, lease_expires_at, estimate, priority, ${QUEUE_COLS}, ${BOARD_COL},
  (SELECT COUNT(*) FROM questions q WHERE q.job_id = jobs.id AND q.answer IS NULL) AS open_questions,
  (SELECT json_group_array(kind) FROM (SELECT kind FROM job_flags f WHERE f.job_id = jobs.id AND f.cleared_at IS NULL ORDER BY set_at, rowid)) AS flags`;

export const encodeCursor = (at: string, id: string) => btoa(JSON.stringify([at, id])).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

export function decodeCursor(s: string): [string, string] {
  try {
    const v = JSON.parse(atob(s.replace(/-/g, "+").replace(/_/g, "/")));
    if (Array.isArray(v) && v.length === 2 && typeof v[0] === "string" && typeof v[1] === "string") return [v[0], v[1]];
  } catch { /* falls through */ }
  throw badBody("cursor is not a valid cursor");
}

/**
 * GET /jobs (v3.15): full jobs by default; optional fields=summary, limit and cursor; open=1 (v3.19) hides closed jobs;
 * progress_since (v3.33) returns only newer progress (ignored with fields=summary); updated_since (v3.46) lists only the
 * jobs whose row, questions, flags or progress changed at or after that time.
 */
export async function list(c: Ctx): Promise<Response> {
  const q = Object.fromEntries(c.url.searchParams);
  onlyKeys(q, ["flag", "state", "fields", "limit", "cursor", "open", "progress_since", "updated_since", "scheduled"]);
  const since = progressSince(q);
  // v3.6: filter by an active flag and by state.
  const flag = q.flag === undefined ? null : oneOf(q.flag, "flag", FLAG_KINDS);
  const state = q.state === undefined ? null : oneOf(q.state, "state", STATES);
  // v3.19: open=1 leaves out done, failed and dead jobs (and the question, flag and progress rows they carry), so a poller
  // that only acts on live jobs does not read the whole history each time (D1 counts every row read).
  const openOnly = q.open !== undefined && oneOf(q.open, "open", ["1"] as const) === "1";
  const summary = q.fields !== undefined && oneOf(q.fields, "fields", ["summary"] as const) === "summary";
  const paging = q.limit !== undefined || q.cursor !== undefined;
  const limit = seqParam(q.limit, "limit", 1, 1000) ?? 100;
  const [cAt, cId] = q.cursor === undefined ? [null, null] : decodeCursor(q.cursor);
  const take = paging ? limit + 1 : 1000;
  // open=1 spells out the lane and the jobs_open index predicate (migration 0020): SQLite uses a partial index only
  // for a literal match, never through a bound-parameter OR: https://www.sqlite.org/partialindex.html#queries_using_partial_indexes
  // a669afb0: a state filter spells out the stored state too (cancelled is stored as failed), so a caller with a lane
  // seeks jobs_lane_state_created instead of reading every job.
  const lane = (openOnly || state !== null) && c.caller.lane !== null ? "lane = ?1" : "(?1 IS NULL OR lane = ?1)";
  const stored = state === null ? "" : ` AND state = '${state === "cancelled" ? "failed" : state}'`;
  const open = openOnly ? " AND state NOT IN ('done', 'failed', 'dead')" : "";
  // v3.57: scheduled=1 lists only the held drafts.
  const held = q.scheduled !== undefined && oneOf(q.scheduled, "scheduled", ["1"] as const) === "1" ? ` AND ${HELD}` : "";
  // Without a lane, a filter on the state seeks its own index; the unary + keeps the planner off jobs_created (migration
  // 0070), which would walk every job in order to find the few that match: https://www.sqlite.org/optoverview.html
  const order = c.caller.lane === null && (openOnly || state !== null || held !== "") ? "+created_at" : "created_at";
  // v3.46: question, answer and flag writes leave jobs.updated_at alone, so their own times count too (migration 0029).
  const updatedSince = q.updated_since === undefined ? null : isoTime(q.updated_since, "updated_since");
  const changed = updatedSince === null ? "" : `
         AND id IN (SELECT id FROM jobs WHERE updated_at >= ?8
           UNION ALL SELECT job_id FROM questions WHERE asked_at >= ?8 OR answered_at >= ?8
           UNION ALL SELECT job_id FROM job_flags WHERE set_at >= ?8 OR cleared_at >= ?8
           UNION ALL SELECT job_id FROM job_progress WHERE at >= ?8)`;
  const { results } = await c.env.DB
    .prepare(
      `SELECT ${summary ? `${SUMMARY_COLS}, created_at` : JOB_COLS} FROM jobs WHERE ${lane} AND (?2 IS NULL OR ${READ_STATE} = ?2)${stored}${open}${held}
         AND (?3 IS NULL OR EXISTS (SELECT 1 FROM job_flags f WHERE f.job_id = jobs.id AND f.kind = ?3 AND f.cleared_at IS NULL))
         AND (?4 IS NULL OR created_at > ?4 OR (created_at = ?4 AND id > ?5)) AND (?7 IS NULL OR project_id = ?7)${changed}
       ORDER BY ${order}, id LIMIT ?6`,
    )
    .bind(c.caller.lane, state, flag, cAt, cId, take, c.caller.projectId ?? null, ...(updatedSince === null ? [] : [updatedSince]))
    .all<JobRow & { created_at: string }>();
  const more = paging && results.length > limit;
  const page = more ? results.slice(0, limit) : results;
  const last = page[page.length - 1];
  const items = summary
    ? (page as unknown as { created_at: string; flags: string; estimate: unknown }[]).map(({ created_at: _c, ...r }) => ({ ...r, flags: JSON.parse(r.flags) as string[], estimate: parsedOrNull(r.estimate) }))
    : await withQuestions(c.env.DB, page, since, true);
  return json(paging ? { jobs: items, next_cursor: more ? encodeCursor(last.created_at, last.id) : null } : items);
}

const QUEUE_LIMIT = 100;

/**
 * GET /lanes/:lane/queue: the lane's waiting jobs in the order the lane claims them, the most urgent 100 and the total.
 * `position` counts within the job's `stage`, the one a claim names; an approved audit has its own.
 */
export async function laneQueue(c: Ctx): Promise<Response> {
  onlyKeys(Object.fromEntries(c.url.searchParams), []);
  const lane = c.params[0] as Lane;
  if (c.caller.lane && c.caller.lane !== lane) throw wrongLane();
  const waiting = `FROM jobs WHERE lane = ? AND ${QUEUED}`;
  const [rows, count] = await c.env.DB.batch([
    c.env.DB.prepare(
      `SELECT id, title, ${REPO_COL}, ${BOARD_COL}, state, CASE WHEN state = 'approved' AND auditor IS NOT NULL THEN 'audit' ELSE state END AS stage,
         priority, ${QUEUE_COLS} ${waiting} ORDER BY ${QUEUE_ORDER} LIMIT ${QUEUE_LIMIT}`,
    ).bind(lane),
    c.env.DB.prepare(`SELECT COUNT(*) AS total ${waiting}`).bind(lane),
  ]) as [D1Result<{ stage: string }>, D1Result<{ total: number }>];
  const last: Record<string, number> = {};
  const jobs = rows.results.map((j) => ({ ...j, position: (last[j.stage] = (last[j.stage] ?? 0) + 1) }));
  return json({ lane, total: count.results[0].total, jobs });
}
