/** Contract v3.104: the Kanban boards, a project's or one of the standing ones (migration 0069). */
import { isOwner, type Lane } from "../auth";
import { priorityBody, QUEUE_ORDER } from "../boards";
import { eventFor, newToken } from "../events";
import { HttpError, json, notFound } from "../http";
import { limitsBody } from "../limits";
import { logChange, sectionCounts, type SectionRow } from "../projects";
import { jsonBody, type Ctx, type Route } from "../router";
import { iso } from "../time";
import { badBody, int, oneOf, onlyKeys, reqStr, str } from "../validate";
import { fastFixesQuery } from "./fast-fixes";
import { SUMMARY_COLS } from "./jobs/list";
import { auditRow, badState, DRIVE_STATES, parsedOrNull, forbidden, isDevice, JOB_DATA, meta, oneJob, ownerTurnOnly, PROJECT_JOB_OPEN, RUNNING_STATES, SCHED_COL } from "./jobs/shared";
import { readLane } from "./lane-query";
import { goalBody } from "./projects";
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
/** v3.113: the owner's messages and the manager's replies; the literal WHERE of the index board_entries_chat (migration 0079). */
const CHAT = "(kind = 'message' OR reply_to IS NOT NULL)";
const CHAT_COLS = `${ENTRY_COLS}, reply_to, proposal`;
const CHAT_LIMIT = 30;
const RESULT_LIMIT = 20;
const MEMORY_KINDS = ["decision", "preference", "open"] as const;
const MEMORY_COLS = "id, kind, text, message_seq, actor, created_at";
const MAX_MEMORY = 30;
const MAX_MEMORY_TEXT = 300;
const BOARD_JOB_COLS = `${SUMMARY_COLS}, created_at, ${STATE_SINCE} AS state_since, pr_urls, project_role, ${SCHED_COL}`;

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

interface BoardJobRow { state: string; flags: string; estimate: unknown; pr_urls: string | null; scheduled: string | null }

/** GET /boards/:id: the board with its open jobs, in queue order, and its newest closed ones, by read state. v3.109: and its newest log entries and owner messages; v3.115: and its fast fixes. */
async function getBoard(c: Ctx): Promise<Response> {
  onlyKeys(Object.fromEntries(c.url.searchParams), []);
  const db = c.env.DB;
  const { board } = await loadBoard(db, c.params[0], c.caller.lane);
  const closed = (done: 0 | 1) => db.prepare(
    `SELECT ${BOARD_JOB_COLS} FROM jobs WHERE ${BOARD} = ? AND (state = 'done') = ${done} AND ${CLOSED} ORDER BY ${CLOSED_AT} DESC, id DESC LIMIT ${CLOSED_LIMIT}`,
  ).bind(board.id);
  const [log, fastFixes, ...read] = await db.batch([
    db.prepare(`SELECT ${ENTRY_COLS} FROM board_entries WHERE board_id = ? AND reply_to IS NULL ORDER BY seq DESC LIMIT ${LOG_LIMIT}`).bind(board.id),
    fastFixesQuery(db, board.id),
    db.prepare(`SELECT ${BOARD_JOB_COLS} FROM jobs WHERE ${BOARD} = ? AND ${OPEN} ORDER BY ${QUEUE_ORDER}`).bind(board.id),
    closed(1),
    closed(0),
  ]);
  const jobs: Record<string, unknown[]> = {};
  for (const r of read.flatMap((x) => x.results as BoardJobRow[])) {
    (jobs[r.state] ??= []).push({ ...r, flags: JSON.parse(r.flags), estimate: parsedOrNull(r.estimate), pr_urls: JSON.parse(r.pr_urls ?? "[]"), scheduled: parsedOrNull(r.scheduled) });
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
      `SELECT id, lane, 'standing' AS kind, name, NULL AS mode, NULL AS goal, NULL AS state, NULL AS drive, NULL AS updated_at, NULL AS verify_requested_at,
         (SELECT json_object('at', created_at, 'actor', actor, 'text', text) FROM board_entries WHERE board_id = standing_boards.id AND kind = 'log' AND reply_to IS NULL AND text GLOB 'manager:*' ORDER BY seq DESC LIMIT 1) AS pm
       FROM standing_boards WHERE ?1 IS NULL OR lane = ?1
       UNION ALL SELECT id, lane, 'project', title, mode, goal, state, drive, updated_at, verify_requested_at,
         (SELECT json_object('at', created_at, 'actor', actor, 'text', text) FROM project_changes WHERE project_id = projects.id AND text GLOB 'manager:*' ORDER BY seq DESC LIMIT 1)
       FROM projects WHERE state <> 'archived' AND (?1 IS NULL OR lane = ?1)
       ORDER BY lane, kind DESC, name, id`,
    ).bind(lane),
    db.prepare(
      `SELECT project_id AS board_id, COUNT(*) AS total, COUNT(CASE WHEN state = 'done' THEN 1 END) AS done, COUNT(CASE WHEN ${PROJECT_JOB_OPEN} THEN 1 END) AS open
       FROM jobs WHERE ${live} AND project_role IS NOT 'plan' GROUP BY project_id`,
    ),
    db.prepare(
      `SELECT s.project_id, s.key, s.depends_on, s.skipped_at, s.job_id, j.state AS job_state
       FROM project_sections s LEFT JOIN jobs j ON j.id = s.job_id WHERE s.${live}`,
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
  const sectionRows = rows<Parameters<typeof sectionCounts>[0][number] & Pick<SectionRow, "project_id">>(sections);
  const doneJobs = byBoard(standingDone);
  const open = rows<OpenJob>(openJobs);
  const needs = [...rows<Need>(asks), ...open.filter((j) => j.state === "awaiting_approval").map((j): Need => ({ ...j, kind: "approval" }))]
    .sort((a, b) => a.since.localeCompare(b.since) || a.job_id.localeCompare(b.job_id));

  const progressOf = (b: Board) => {
    const own = open.filter((j) => j.board_id === b.id && j.project_role !== "plan");
    const running = own.filter((j) => RUNNING_STATES.includes(j.state)).length;
    if (b.kind === "project") {
      const jobs = projectJobs.get(b.id);
      return { open: jobs?.open ?? 0, running, done: jobs?.done ?? 0, total: jobs?.total ?? 0, sections: sectionCounts(sectionRows.filter((s) => s.project_id === b.id)) };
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

interface Placed { lane: Lane; state: string; drive: string; priority: number; project_id: string | null; project_role: string | null; board_id: string; priority_by_owner: number }

/** The job to change; 404 when unknown, 403 wrong_lane for a caller of another lane. */
async function placedJob(c: Ctx, id: string): Promise<Placed> {
  const job = await c.env.DB.prepare(`SELECT lane, state, drive, priority, project_id, project_role, ${BOARD} AS board_id, priority_by_owner FROM jobs WHERE id = ?`).bind(id).first<Placed>();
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

/** Gives the plan section whose current job is `id` the owner's priority. */
async function sectionPriority(db: D1Database, id: string, job: Placed, priority: number): Promise<void> {
  if (job.project_role !== "section") return;
  await db.prepare("UPDATE project_sections SET priority = ?, priority_by_owner = 1 WHERE project_id = ? AND job_id = ?").bind(priority, job.project_id, id).run();
}

/** POST /jobs/:id/priority: the owner on any job, a lane device on a standing board or in a managed project. The owner's goes to the job's plan section too, so a retry starts with it. */
export async function setPriority(c: Ctx): Promise<Response> {
  const b = jsonBody(c);
  onlyKeys(b, ["priority"]);
  const priority = priorityBody(b.priority);
  if (priority === undefined) throw badBody("priority is required");
  ownerTurnOnly(c, "changes a job's priority");
  const id = c.params[0];
  const job = await placedJob(c, id);
  deviceMayChange(c, (await loadBoard(c.env.DB, job.board_id, job.lane)).board);
  const byOwner = isOwner(c.caller) ? 1 : 0;
  if (job.priority === priority) {
    if (byOwner > job.priority_by_owner) await c.env.DB.prepare("UPDATE jobs SET priority_by_owner = 1 WHERE id = ? AND priority = ?").bind(id, priority).run();
    if (byOwner) await sectionPriority(c.env.DB, id, job, priority);
    return json(await oneJob(c.env.DB, id));
  }
  if (!byOwner && job.priority_by_owner) throw forbidden("the owner set this job's priority; no agent changes it");
  if (["done", "failed"].includes(job.state)) throw badState("the priority of a closed job cannot change");
  const change = `priority ${job.priority} -> ${priority}`;
  const changed = await changeJob(c, id, "priority = ?, priority_by_owner = ?, queue_rise = 0, queue_rise_kept = 0, waiting_since = ?", [priority, byOwner, iso(c.now)],
    `state NOT IN ('done', 'failed') AND priority = ? AND priority_by_owner = ? AND ${BOARD} = ?`, [job.priority, job.priority_by_owner, job.board_id],
    { type: "job.priority", audit: change, log: `job ${id} ${change}`, projects: [job.project_id] });
  if (byOwner) await sectionPriority(c.env.DB, id, job, priority);
  return changed;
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

/** The board of the request when it has a manager, for writes to its chat and memory. */
async function managerBoard(c: Ctx, lane: Lane | null): Promise<Board> {
  const { board } = await loadBoard(c.env.DB, c.params[0], lane);
  if (board.mode === "classic") throw badState("a classic project has no manager");
  if (board.state === "archived") throw badState("the project is archived");
  return board;
}

/** POST /boards/:id/messages: an instruction to the board's manager, so only the owner writes one. */
async function sendMessage(c: Ctx): Promise<Response> {
  if (!isOwner(c.caller)) throw forbidden("only the owner writes to a board's manager");
  const b = jsonBody(c);
  onlyKeys(b, ["text"]);
  const text = entryText(b.text, MAX_MESSAGE);
  const board = await managerBoard(c, null);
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

async function ownerMessage(c: Ctx, board: Board, v: unknown, name: string): Promise<number> {
  const seq = int(v, name);
  if (!(await c.env.DB.prepare("SELECT 1 FROM board_entries WHERE seq = ? AND board_id = ? AND kind = 'message'").bind(seq, board.id).first())) throw badBody(`${name} must be an owner message of this board`);
  return seq;
}

/** A new goal or limits in the shape PATCH /projects/:id takes. */
function proposalBody(v: unknown, board: Board): string {
  if (board.mode !== "managed") throw badBody("only a managed project has a goal and limits to propose");
  if (!v || typeof v !== "object" || Array.isArray(v)) throw badBody("proposal must be an object");
  const { goal, limits } = v as Record<string, unknown>;
  onlyKeys(v as Record<string, unknown>, ["goal", "limits"]);
  if (goal === undefined && limits === undefined) throw badBody("proposal needs a goal or limits");
  return JSON.stringify({ ...(goal === undefined ? {} : { goal: goalBody(goal) }), ...(limits === undefined ? {} : { limits: limitsBody(limits) }) });
}

interface ChatRow { proposal: string | null }
const said = (row: ChatRow) => ({ ...row, proposal: parsedOrNull(row.proposal) });

/** POST /boards/:id/replies: the manager's answer to one owner message. A proposal is only stored: the owner saves it with PATCH /projects/:id. */
async function postReply(c: Ctx): Promise<Response> {
  const b = jsonBody(c);
  onlyKeys(b, ["reply_to", "text", "proposal"]);
  const text = entryText(b.text, MAX_LOG);
  const board = await managerBoard(c, c.caller.lane);
  const proposal = b.proposal === undefined ? null : proposalBody(b.proposal, board);
  const replyTo = await ownerMessage(c, board, b.reply_to, "reply_to");
  const row = await c.env.DB.prepare(
    `INSERT INTO board_entries (board_id, kind, text, actor, created_at, reply_to, proposal) VALUES (?, 'log', ?, ?, ?, ?, ?) RETURNING ${CHAT_COLS}`,
  ).bind(board.id, text, c.caller.actor, iso(c.now), replyTo, proposal).first<ChatRow>();
  return json(said(row!), 201);
}

const noItem = () => notFound("no such memory item on this board");

/** POST /boards/:id/memory: one item more, or new content for the item `replaces`, which keeps its id. */
async function addMemory(c: Ctx): Promise<Response> {
  const b = jsonBody(c);
  onlyKeys(b, ["kind", "text", "message_seq", "replaces"]);
  const kind = oneOf(b.kind, "kind", MEMORY_KINDS);
  const text = entryText(b.text, MAX_MEMORY_TEXT);
  const replaces = b.replaces === undefined ? null : int(b.replaces, "replaces");
  const board = await managerBoard(c, c.caller.lane);
  const message = b.message_seq === undefined ? null : await ownerMessage(c, board, b.message_seq, "message_seq");
  const values = [board.id, kind, text, message, c.caller.actor, iso(c.now)];
  const row = replaces === null
    ? await c.env.DB.prepare(
      `INSERT INTO board_memory (board_id, kind, text, message_seq, actor, created_at)
       SELECT ?1, ?2, ?3, ?4, ?5, ?6 WHERE (SELECT COUNT(*) FROM board_memory WHERE board_id = ?1) < ${MAX_MEMORY} RETURNING ${MEMORY_COLS}`,
    ).bind(...values).first()
    : await c.env.DB.prepare(
      `UPDATE board_memory SET kind = ?2, text = ?3, message_seq = ?4, actor = ?5, created_at = ?6 WHERE id = ?7 AND board_id = ?1 RETURNING ${MEMORY_COLS}`,
    ).bind(...values, replaces).first();
  if (!row && replaces !== null) throw noItem();
  if (!row) throw new HttpError(409, "memory_full", `the board's memory holds ${MAX_MEMORY} items; replace or remove one`);
  return json(row, 201);
}

/** POST /boards/:id/memory/:item/remove: returns the removed item. */
async function removeMemory(c: Ctx): Promise<Response> {
  onlyKeys(jsonBody(c), []);
  const board = await managerBoard(c, c.caller.lane);
  const gone = await c.env.DB.prepare(`DELETE FROM board_memory WHERE id = ? AND board_id = ? RETURNING ${MEMORY_COLS}`).bind(Number(c.params[1]), board.id).first();
  if (!gone) throw noItem();
  return json(gone);
}

/** GET /boards/:id/chat: the conversation oldest first, the board's memory, and what its manager did lately, newest first. */
async function getChat(c: Ctx): Promise<Response> {
  onlyKeys(Object.fromEntries(c.url.searchParams), []);
  const db = c.env.DB;
  const { board } = await loadBoard(db, c.params[0], c.caller.lane);
  const from = board.kind === "project" ? "project_changes WHERE project_id = ?" : "board_entries WHERE board_id = ? AND kind = 'log' AND reply_to IS NULL";
  const [messages, memory, results] = await db.batch([
    db.prepare(`SELECT ${CHAT_COLS} FROM board_entries WHERE board_id = ? AND ${CHAT} ORDER BY seq DESC LIMIT ${CHAT_LIMIT}`).bind(board.id),
    db.prepare(`SELECT ${MEMORY_COLS} FROM board_memory WHERE board_id = ? ORDER BY id`).bind(board.id),
    db.prepare(`SELECT seq, job_id, text, actor, created_at FROM ${from} AND text GLOB 'manager:*' ORDER BY seq DESC LIMIT ${RESULT_LIMIT}`).bind(board.id),
  ]);
  return json({ board, messages: (messages.results as ChatRow[]).reverse().map(said), memory: memory.results, results: results.results });
}

export const boardRoutes: Route[] = [
  { method: "GET", pattern: /^\/boards\/messages$/, bases: ["device"], handler: unreadMessages },
  { method: "POST", pattern: /^\/boards\/messages\/(\d{1,7})\/read$/, bases: ["device"], handler: readMessage },
  { method: "POST", pattern: /^\/boards\/([^/]+)\/messages$/, bases: ["device", "person"], handler: sendMessage },
  { method: "POST", pattern: /^\/boards\/([^/]+)\/log$/, bases: ["device"], handler: logEntry },
  { method: "POST", pattern: /^\/boards\/([^/]+)\/replies$/, bases: ["device"], handler: postReply },
  { method: "POST", pattern: /^\/boards\/([^/]+)\/memory$/, bases: ["device"], handler: addMemory },
  { method: "POST", pattern: /^\/boards\/([^/]+)\/memory\/(\d{1,7})\/remove$/, bases: ["device"], handler: removeMemory },
  { method: "GET", pattern: /^\/boards\/([^/]+)\/chat$/, bases: ["device", "person"], handler: getChat },
  { method: "GET", pattern: /^\/boards$/, bases: ["device", "person"], handler: listBoards },
  { method: "GET", pattern: /^\/boards\/([^/]+)$/, bases: ["device", "person"], handler: getBoard },
  { method: "POST", pattern: /^\/jobs\/([^/]+)\/priority$/, bases: ["device", "person"], handler: setPriority },
  { method: "POST", pattern: /^\/jobs\/([^/]+)\/board$/, bases: ["device", "person"], handler: setBoard },
];
