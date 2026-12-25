/** Contract v3.104: the Kanban boards, a project's or one of the standing ones (migration 0069). */
import type { Lane } from "../auth";
import { json, notFound } from "../http";
import type { Ctx, Route } from "../router";
import { iso } from "../time";
import { onlyKeys } from "../validate";
import { SUMMARY_COLS } from "./jobs/list";
import { estimateOf, PROJECT_JOB_OPEN, RUNNING_STATES } from "./jobs/shared";
import { readLane } from "./lane-query";
import { wrongLane } from "./tasks";

/** These spell the expressions and predicates of the jobs_board_* indexes (migration 0070), which SQLite uses only for a literal match: https://www.sqlite.org/expridx.html */
const BOARD = "COALESCE(project_id, standing_board)";
const OPEN = "state NOT IN ('done', 'failed', 'dead')";
const CLOSED = "state IN ('done', 'failed', 'dead')";
const CLOSED_AT = "COALESCE(closed_at, '')";
/** A board shows this many of its done jobs, and as many of its failed, dead and cancelled ones. */
const CLOSED_LIMIT = 20;
const STATE_SINCE = "COALESCE(state_since, created_at)";
const BOARD_JOB_COLS = `${SUMMARY_COLS}, created_at, ${STATE_SINCE} AS state_since, pr_urls, project_role`;

interface Board { id: string; lane: Lane; kind: "project" | "standing"; name: string; mode: "classic" | "managed" | null; goal: string | null; state: string | null }

/** The board; 404 when unknown, 403 wrong_lane when a device of another lane asks. */
async function loadBoard(c: Ctx, id: string): Promise<Board> {
  const board = await c.env.DB.prepare(
    `SELECT id, lane, 'project' AS kind, title AS name, mode, goal, state FROM projects WHERE id = ?1
     UNION ALL SELECT id, lane, 'standing', name, NULL, NULL, NULL FROM standing_boards WHERE id = ?1`,
  ).bind(id).first<Board>();
  if (!board) throw notFound("no such board");
  if (c.caller.lane && board.lane !== c.caller.lane) throw wrongLane();
  return board;
}

interface BoardJobRow { state: string; flags: string; estimate: unknown; pr_urls: string | null }

/** GET /boards/:id: the board with its open jobs, most urgent then oldest first, and its newest closed ones, by read state. */
async function getBoard(c: Ctx): Promise<Response> {
  onlyKeys(Object.fromEntries(c.url.searchParams), []);
  const board = await loadBoard(c, c.params[0]);
  const db = c.env.DB;
  const closed = (done: 0 | 1) => db.prepare(
    `SELECT ${BOARD_JOB_COLS} FROM jobs WHERE ${BOARD} = ? AND (state = 'done') = ${done} AND ${CLOSED} ORDER BY ${CLOSED_AT} DESC, id DESC LIMIT ${CLOSED_LIMIT}`,
  ).bind(board.id);
  const read = await db.batch<BoardJobRow>([
    db.prepare(`SELECT ${BOARD_JOB_COLS} FROM jobs WHERE ${BOARD} = ? AND ${OPEN} ORDER BY priority, created_at, id`).bind(board.id),
    closed(1),
    closed(0),
  ]);
  const jobs: Record<string, unknown[]> = {};
  for (const r of read.flatMap((x) => x.results)) {
    (jobs[r.state] ??= []).push({ ...r, flags: JSON.parse(r.flags), estimate: estimateOf(r.estimate), pr_urls: JSON.parse(r.pr_urls ?? "[]") });
  }
  return json({ board, jobs });
}

/** A standing board never ends, so its `done` counts this many days, not all time. */
const STANDING_DONE_DAYS = 7;
const NEEDS_LIMIT = 10;
const NEED_COUNTS = { question: "questions", helpmee: "helpmee", approval: "approvals" } as const;

interface Need { board_id: string; job_id: string; title: string; kind: keyof typeof NEED_COUNTS; since: string }
interface OpenJob { board_id: string; job_id: string; title: string; state: string; project_role: string | null; since: string }
interface Counts { board_id: string; open: number; done: number; total: number }

/** GET /boards: every standing board and every project that is not archived, with its progress, what waits on the owner and its manager's last change. */
async function listBoards(c: Ctx): Promise<Response> {
  onlyKeys(Object.fromEntries(c.url.searchParams), ["lane"]);
  const lane = readLane(c);
  const db = c.env.DB;
  // One poll reads every board, so each statement below groups over all boards instead of running once per board.
  const live = "project_id IN (SELECT id FROM projects WHERE state <> 'archived')";
  const [boards, projects, sections, openJobs, standingDone, asks] = await db.batch([
    db.prepare(
      `SELECT id, lane, 'standing' AS kind, name, NULL AS mode, NULL AS goal, NULL AS state, NULL AS pm FROM standing_boards WHERE ?1 IS NULL OR lane = ?1
       UNION ALL SELECT id, lane, 'project', title, mode, goal, state,
         (SELECT json_object('at', created_at, 'actor', actor, 'text', text) FROM project_changes WHERE project_id = projects.id AND text GLOB 'manager:*' ORDER BY seq DESC LIMIT 1)
       FROM projects WHERE state <> 'archived' AND (?1 IS NULL OR lane = ?1)
       ORDER BY lane, kind DESC, name, id`,
    ).bind(lane),
    db.prepare(
      `SELECT project_id AS board_id, COUNT(*) AS total, COUNT(CASE WHEN state = 'done' THEN 1 END) AS done, COUNT(CASE WHEN ${PROJECT_JOB_OPEN} THEN 1 END) AS open
       FROM jobs WHERE ${live} AND project_role IS NOT 'plan' GROUP BY project_id`,
    ),
    db.prepare(
      `SELECT s.project_id AS board_id, COUNT(*) AS total, COUNT(CASE WHEN s.skipped_at IS NULL AND j.state = 'done' THEN 1 END) AS done
       FROM project_sections s LEFT JOIN jobs j ON j.id = s.job_id WHERE s.${live} GROUP BY s.project_id`,
    ),
    db.prepare(
      `SELECT ${BOARD} AS board_id, id AS job_id, title, state, project_role, ${STATE_SINCE} AS since FROM jobs WHERE ${OPEN}`,
    ),
    // `+b.id` drops the column's TEXT affinity, which would keep SQLite off the expression index: https://www.sqlite.org/datatype3.html#affinity
    db.prepare(
      `SELECT b.id AS board_id, (SELECT COUNT(*) FROM jobs INDEXED BY jobs_board_closed WHERE ${BOARD} = +b.id AND (state = 'done') = 1 AND ${CLOSED} AND ${CLOSED_AT} >= ?) AS done
       FROM standing_boards b`,
    ).bind(iso(c.now - STANDING_DONE_DAYS * 86_400_000)),
    db.prepare(
      `SELECT 'question' AS kind, ${BOARD} AS board_id, j.id AS job_id, j.title, q.asked_at AS since FROM questions q JOIN jobs j ON j.id = q.job_id WHERE q.answer IS NULL AND q.audience = 'owner'
       UNION ALL SELECT 'helpmee', ${BOARD}, j.id, j.title, f.set_at FROM job_flags f JOIN jobs j ON j.id = f.job_id WHERE f.cleared_at IS NULL AND f.kind = 'helpmee'`,
    ),
  ]);
  const rows = <T>(r: D1Result<unknown>) => r.results as T[];
  const byBoard = (r: D1Result<unknown>) => new Map(rows<Counts>(r).map((x) => [x.board_id, x]));
  const projectJobs = byBoard(projects);
  const sectionCounts = byBoard(sections);
  const doneJobs = byBoard(standingDone);
  const open = rows<OpenJob>(openJobs);
  const needs = [...rows<Need>(asks), ...open.filter((j) => j.state === "awaiting_approval").map((j): Need => ({ ...j, kind: "approval" }))]
    .sort((a, b) => a.since.localeCompare(b.since) || a.job_id.localeCompare(b.job_id));

  const progressOf = (b: Board) => {
    const own = open.filter((j) => j.board_id === b.id && j.project_role !== "plan");
    const running = own.filter((j) => RUNNING_STATES.includes(j.state)).length;
    if (b.kind === "project") {
      const jobs = projectJobs.get(b.id);
      const s = sectionCounts.get(b.id);
      return { open: jobs?.open ?? 0, running, done: jobs?.done ?? 0, total: jobs?.total ?? 0, sections: { done: s?.done ?? 0, total: s?.total ?? 0 } };
    }
    const done = doneJobs.get(b.id)?.done ?? 0;
    return { open: own.length, running, done, total: own.length + done };
  };
  const needsOf = (b: Board) => {
    const own = needs.filter((n) => n.board_id === b.id);
    const counts = Object.fromEntries(Object.entries(NEED_COUNTS).map(([kind, name]) => [name, own.filter((n) => n.kind === kind).length]));
    return { ...counts, items: own.slice(0, NEEDS_LIMIT).map(({ job_id, title, kind }) => ({ job_id, title, kind })) };
  };
  return json(rows<Board & { pm: string | null }>(boards).map(({ pm, ...b }) => ({
    ...b, progress: progressOf(b), needs_owner: needsOf(b), pm: pm === null ? null : JSON.parse(pm),
  })));
}

export const boardRoutes: Route[] = [
  { method: "GET", pattern: /^\/boards$/, bases: ["device", "person"], handler: listBoards },
  { method: "GET", pattern: /^\/boards\/([^/]+)$/, bases: ["device", "person"], handler: getBoard },
];
