/** Contract v3.104: the Kanban boards, a project's or one of the standing ones (migration 0069). */
import { isOwner, type Lane } from "../auth";
import { priorityBody } from "../boards";
import { eventFor, newToken } from "../events";
import { json, notFound } from "../http";
import { logChange } from "../projects";
import { jsonBody, type Ctx, type Route } from "../router";
import { iso } from "../time";
import { badBody, onlyKeys, reqStr, str } from "../validate";
import { fastFixesQuery } from "./fast-fixes";
import { SUMMARY_COLS } from "./jobs/list";
import { auditRow, badState, DRIVE_STATES, parsedOrNull, forbidden, isDevice, JOB_DATA, meta, oneJob, ownerTurnOnly, PROJECT_JOB_OPEN, RUNNING_STATES } from "./jobs/shared";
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
const LOG_LIMIT = 20;
const ENTRY_COLS = "seq, board_id, kind, job_id, text, actor, created_at, read_at";
const MAX_LOG = 4000;
const MAX_MESSAGE = 10_000;
const BOARD_JOB_COLS = `${SUMMARY_COLS}, created_at, ${STATE_SINCE} AS state_since, pr_urls, project_role`;

interface Board { id: string; lane: Lane; kind: "project" | "standing"; name: string; mode: "classic" | "managed" | null; goal: string | null; state: string | null }

/** What a move needs beyond the board: a workspace takes and gives no jobs; a project with AUTO drive, or a managed one that was started or has limits, has its jobs approved without the owner. */
interface LoadedBoard { board: Board; workspace: boolean; approvesItself: boolean }

/** 404 when unknown, 403 wrong_lane when it is not in `lane` (null: any). */
async function loadBoard(db: D1Database, id: string, lane: Lane | null): Promise<LoadedBoard> {
  const row = await db.prepare(
    `SELECT id, lane, 'project' AS kind, title AS name, mode, goal, state, kind = 'workspace' AS workspace, drive = 'auto' OR (mode = 'managed' AND (state <> 'planning' OR limits IS NOT NULL)) AS approves FROM projects WHERE id = ?1
     UNION ALL SELECT id, lane, 'standing', name, NULL, NULL, NULL, 0, 0 FROM standing_boards WHERE id = ?1`,
  ).bind(id).first<Board & { workspace: number; approves: number }>();
  if (!row) throw notFound("no such board");
  if (lane && row.lane !== lane) throw wrongLane();
  const { workspace, approves, ...board } = row;
  return { board, workspace: workspace === 1, approvesItself: approves === 1 };
}

interface BoardJobRow { state: string; flags: string; estimate: unknown; pr_urls: string | null }

/** GET /boards/:id: the board with its open jobs, most urgent then oldest first, and its newest closed ones, by read state. v3.109: and its newest log entries and owner messages; v3.115: and its fast fixes. */
async function getBoard(c: Ctx): Promise<Response> {
  onlyKeys(Object.fromEntries(c.url.searchParams), []);
  const db = c.env.DB;
  const { board } = await loadBoard(db, c.params[0], c.caller.lane);
  const closed = (done: 0 | 1) => db.prepare(
    `SELECT ${BOARD_JOB_COLS} FROM jobs WHERE ${BOARD} = ? AND (state = 'done') = ${done} AND ${CLOSED} ORDER BY ${CLOSED_AT} DESC, id DESC LIMIT ${CLOSED_LIMIT}`,
  ).bind(board.id);
  const [log, fastFixes, ...read] = await db.batch([
    db.prepare(`SELECT ${ENTRY_COLS} FROM board_entries WHERE board_id = ? ORDER BY seq DESC LIMIT ${LOG_LIMIT}`).bind(board.id),
    fastFixesQuery(db, board.id),
    db.prepare(`SELECT ${BOARD_JOB_COLS} FROM jobs WHERE ${BOARD} = ? AND ${OPEN} ORDER BY priority, created_at, id`).bind(board.id),
    closed(1),
    closed(0),
  ]);
  const jobs: Record<string, unknown[]> = {};
  for (const r of read.flatMap((x) => x.results as BoardJobRow[])) {
    (jobs[r.state] ??= []).push({ ...r, flags: JSON.parse(r.flags), estimate: parsedOrNull(r.estimate), pr_urls: JSON.parse(r.pr_urls ?? "[]") });
  }
  return json({ board, jobs, log: log.results, fast_fixes: fastFixes.results });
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
  const live = "project_id IN (SELECT id FROM projects WHERE state <> 'archived')";
  const [boards, projects, sections, openJobs, standingDone, asks] = await db.batch([
    db.prepare(
      `SELECT id, lane, 'standing' AS kind, name, NULL AS mode, NULL AS goal, NULL AS state,
         (SELECT json_object('at', created_at, 'actor', actor, 'text', text) FROM board_entries WHERE board_id = standing_boards.id AND kind = 'log' AND text GLOB 'manager:*' ORDER BY seq DESC LIMIT 1) AS pm
       FROM standing_boards WHERE ?1 IS NULL OR lane = ?1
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

interface Placed { lane: Lane; state: string; drive: string; priority: number; project_id: string | null; project_role: string | null; board_id: string }

/** The job to change; 404 when unknown, 403 wrong_lane for a caller of another lane. */
async function placedJob(c: Ctx, id: string): Promise<Placed> {
  const job = await c.env.DB.prepare(`SELECT lane, state, drive, priority, project_id, project_role, ${BOARD} AS board_id FROM jobs WHERE id = ?`).bind(id).first<Placed>();
  if (!job) throw notFound("no such job");
  if (c.caller.lane && job.lane !== c.caller.lane) throw wrongLane();
  return job;
}

/** A lane device (the project manager runs on one) changes only jobs of standing boards and managed projects. */
function deviceMayChange(c: Ctx, board: Board): void {
  if (isDevice(c) && board.kind === "project" && board.mode !== "managed") throw forbidden("a device changes only jobs on a standing board or in a managed project");
}

/**
 * One guarded change of job `id`: `set` applies only while `guard` holds, with its event, its audit entry and a change
 * log entry on each of `projects`, in one batch. 409 when the job or the target changed since it was read.
 */
async function changeJob(c: Ctx, id: string, set: string, binds: unknown[], guard: string, gb: unknown[], ch: { type: string; audit: string; log: string; projects: (string | null)[] }): Promise<Response> {
  const db = c.env.DB;
  const token = newToken();
  const m = meta(c, ch.type);
  const [upd] = await db.batch([
    db.prepare(`UPDATE jobs SET ${set}, updated_at = ?, wtoken = ? WHERE id = ? AND ${guard} RETURNING id`).bind(...binds, m.at, token, id, ...gb),
    eventFor(db, "jobs", token, m, JOB_DATA),
    auditRow(db, c, `${ch.audit} by ${m.actor}`, "jobs", token),
    ...ch.projects.filter((p) => p !== null).map((projectId) => logChange(db, "jobs", token, { kind: "job", text: ch.log, jobId: id, projectId }, m.actor, m.at)),
  ]);
  if (upd.results.length === 0) throw badState("the job changed meanwhile; read it again");
  return json(await oneJob(db, id));
}

/** POST /jobs/:id/priority: the owner on any job, a lane device on a standing board or in a managed project. */
export async function setPriority(c: Ctx): Promise<Response> {
  const b = jsonBody(c);
  onlyKeys(b, ["priority"]);
  const priority = priorityBody(b.priority);
  if (priority === undefined) throw badBody("priority is required");
  ownerTurnOnly(c, "changes a job's priority");
  const id = c.params[0];
  const job = await placedJob(c, id);
  deviceMayChange(c, (await loadBoard(c.env.DB, job.board_id, job.lane)).board);
  if (job.priority === priority) return json(await oneJob(c.env.DB, id));
  if (["done", "failed"].includes(job.state)) throw badState("the priority of a closed job cannot change");
  const change = `priority ${job.priority} -> ${priority}`;
  return changeJob(c, id, "priority = ?", [priority], `state NOT IN ('done', 'failed') AND priority = ? AND ${BOARD} = ?`, [job.priority, job.board_id],
    { type: "job.priority", audit: change, log: `job ${id} ${change}`, projects: [job.project_id] });
}

/** POST /jobs/:id/board: moves an open job to another board of its lane. It keeps its state, so a running one runs on. */
export async function setBoard(c: Ctx): Promise<Response> {
  const b = jsonBody(c);
  onlyKeys(b, ["board_id"]);
  const target = reqStr(b.board_id, "board_id", 200);
  ownerTurnOnly(c, "moves a job");
  const db = c.env.DB;
  const id = c.params[0];
  const job = await placedJob(c, id);
  const from = await loadBoard(db, job.board_id, job.lane);
  const to = await loadBoard(db, target, job.lane);
  deviceMayChange(c, from.board);
  deviceMayChange(c, to.board);
  if (job.board_id === target) return json(await oneJob(db, id));
  if (["done", "failed", "dead"].includes(job.state)) throw badState("a closed job cannot move");
  if (job.project_role === "plan" || job.project_role === "section") throw badState(`a project's ${job.project_role} job stays on its project`);
  if (from.workspace || to.workspace) throw badState("a job cannot move into or out of a workspace project");
  if (to.board.state === "done" || to.board.state === "archived") throw badState(`a ${to.board.state} project takes no jobs`);
  if (isDevice(c) && to.approvesItself && job.drive === "auto" && DRIVE_STATES.includes(job.state)) throw forbidden("the owner has not approved the job yet, and this project would approve it without the owner");
  const project = to.board.kind === "project" ? target : null;
  const change = `board ${job.board_id} -> ${target}`;
  return changeJob(c, id, "project_id = ?, project_role = ?, standing_board = ?", [project, project && "change", project ? null : target],
    `state = ? AND ${BOARD} = ? AND (? IS NULL OR EXISTS (SELECT 1 FROM projects WHERE id = ? AND state = ?))`, [job.state, job.board_id, project, project, to.board.state],
    { type: "job.moved", audit: change, log: `job ${id} moved: ${change}`, projects: [job.project_id, project] });
}

const addEntry = (c: Ctx, e: { board: string; kind: "log" | "message"; job: string | null; text: string }) => c.env.DB.prepare(
  `INSERT INTO board_entries (board_id, kind, job_id, text, actor, created_at) VALUES (?, ?, ?, ?, ?, ?) RETURNING ${ENTRY_COLS}`,
).bind(e.board, e.kind, e.job, e.text, c.caller.actor, iso(c.now)).first();

const entryText = (v: unknown, max: number): string => {
  const text = reqStr(v, "text", max).trim();
  if (!text) throw badBody("text must not be blank");
  return text;
};

/** POST /boards/:id/log: what the manager of a standing board did and why; a project has project_changes for that. */
async function logEntry(c: Ctx): Promise<Response> {
  const b = jsonBody(c);
  onlyKeys(b, ["text", "job_id"]);
  const text = entryText(b.text, MAX_LOG);
  const job = str(b.job_id, "job_id", { optional: true, max: 200 }) ?? null;
  const { board } = await loadBoard(c.env.DB, c.params[0], c.caller.lane);
  if (board.kind === "project") throw badState("a project logs in its changes: POST /projects/:id/changes");
  if (job && !(await c.env.DB.prepare(`SELECT 1 FROM jobs WHERE id = ? AND ${BOARD} = ?`).bind(job, board.id).first())) throw badBody("job_id must be a job of this board");
  return json(await addEntry(c, { board: board.id, kind: "log", job, text }), 201);
}

/** POST /boards/:id/messages: an instruction to the board's manager, so only the owner writes one. */
async function sendMessage(c: Ctx): Promise<Response> {
  if (!isOwner(c.caller)) throw forbidden("only the owner writes to a board's manager");
  const b = jsonBody(c);
  onlyKeys(b, ["text"]);
  const text = entryText(b.text, MAX_MESSAGE);
  const { board } = await loadBoard(c.env.DB, c.params[0], null);
  if (board.mode === "classic") throw badState("a classic project has no manager to write to");
  if (board.state === "archived") throw badState("the project is archived");
  return json(await addEntry(c, { board: board.id, kind: "message", job: null, text }), 201);
}

/** SQL on `board_entries`: the lane of the entry's board. */
const ENTRY_LANE = "COALESCE((SELECT lane FROM projects WHERE id = board_id), (SELECT lane FROM standing_boards WHERE id = board_id))";

/** GET /boards/messages: the owner's messages of the lane that no manager has read, oldest first. */
async function unreadMessages(c: Ctx): Promise<Response> {
  onlyKeys(Object.fromEntries(c.url.searchParams), []);
  const { results } = await c.env.DB.prepare(`SELECT ${ENTRY_COLS} FROM board_entries WHERE kind = 'message' AND read_at IS NULL AND ${ENTRY_LANE} = ? ORDER BY seq`).bind(c.caller.lane).all();
  return json(results);
}

/** POST /boards/messages/:seq/read: a second call keeps the first time. */
async function readMessage(c: Ctx): Promise<Response> {
  onlyKeys(jsonBody(c), []);
  const db = c.env.DB;
  const seq = Number(c.params[0]);
  const m = await db.prepare(`SELECT ${ENTRY_LANE} AS lane FROM board_entries WHERE seq = ? AND kind = 'message'`).bind(seq).first<{ lane: string }>();
  if (!m) throw notFound("no such message");
  if (m.lane !== c.caller.lane) throw wrongLane();
  return json(await db.prepare(`UPDATE board_entries SET read_at = COALESCE(read_at, ?) WHERE seq = ? RETURNING ${ENTRY_COLS}`).bind(iso(c.now), seq).first());
}

export const boardRoutes: Route[] = [
  { method: "GET", pattern: /^\/boards\/messages$/, bases: ["device"], handler: unreadMessages },
  { method: "POST", pattern: /^\/boards\/messages\/(\d{1,7})\/read$/, bases: ["device"], handler: readMessage },
  { method: "POST", pattern: /^\/boards\/([^/]+)\/messages$/, bases: ["device", "person"], handler: sendMessage },
  { method: "POST", pattern: /^\/boards\/([^/]+)\/log$/, bases: ["device"], handler: logEntry },
  { method: "GET", pattern: /^\/boards$/, bases: ["device", "person"], handler: listBoards },
  { method: "GET", pattern: /^\/boards\/([^/]+)$/, bases: ["device", "person"], handler: getBoard },
  { method: "POST", pattern: /^\/jobs\/([^/]+)\/priority$/, bases: ["device", "person"], handler: setPriority },
  { method: "POST", pattern: /^\/jobs\/([^/]+)\/board$/, bases: ["device", "person"], handler: setBoard },
];
