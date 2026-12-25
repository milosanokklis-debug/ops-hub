/** Contract v3.104: the Kanban boards, a project's or one of the standing ones (migration 0069). */
import type { Lane } from "../auth";
import { json, notFound } from "../http";
import type { Ctx, Route } from "../router";
import { onlyKeys } from "../validate";
import { SUMMARY_COLS } from "./jobs/list";
import { estimateOf } from "./jobs/shared";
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

export const boardRoutes: Route[] = [
  { method: "GET", pattern: /^\/boards\/([^/]+)$/, bases: ["device", "person"], handler: getBoard },
];
