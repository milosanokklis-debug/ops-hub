/** Contract v3.27: projects. Section states are derived from their jobs at read time (never stored). */
import { placeJob, type Purpose } from "./boards";
import { eventFor, newToken } from "./events";
import { APPROVES_ITSELF } from "./limits";
import { CAN_END, queueProjectEnd } from "./loops/checks";
import { MANAGED_JOB } from "./owner-path";
import { iso } from "./time";
import { AGENT_SQL, JOB_DATA, READ_STATE, resetJob, setFlag } from "./routes/jobs/shared";

export type SectionState = "done" | "failed" | "active" | "ready" | "blocked" | "skipped";
const SECTION_STATES: SectionState[] = ["done", "active", "failed", "blocked", "ready", "skipped"];
export type ProjectRole = "plan" | "section" | "change";
/** Event data for a project change. */
export const PROJECT_DATA = "json_object('state', state, 'drive', drive, 'doc_version', doc_version)";

export interface SectionRow {
  id: string; project_id: string; key: string; position: number; title: string; summary: string; repo: string; related_repos: string; depends_on: string;
  job_id: string | null; tries: number; skipped_at: string | null; start_requested_at: string | null; logged_state: string | null; created_at: string; updated_at: string;
  job_state: string | null; job_title: string | null; job_pr_url: string | null; job_pr_urls: string | null;
}

/** The statement behind loadSections, for callers that batch it. */
export function sectionsQuery(db: D1Database, projectIds: string[]): D1PreparedStatement {
  return db.prepare(
    `SELECT s.*, (SELECT ${READ_STATE} FROM jobs WHERE id = s.job_id) AS job_state, j.title AS job_title, j.pr_url AS job_pr_url, j.pr_urls AS job_pr_urls
     FROM project_sections s LEFT JOIN jobs j ON j.id = s.job_id
     WHERE s.project_id IN (SELECT value FROM json_each(?)) ORDER BY s.project_id, s.position`,
  ).bind(JSON.stringify(projectIds));
}

/** Sections of the given projects with their job's read state, in position order. */
export async function loadSections(db: D1Database, projectIds: string[]): Promise<SectionRow[]> {
  const { results } = await sectionsQuery(db, projectIds).all<SectionRow>();
  return results;
}

/** The derived state of each section of one project, by key. */
export function sectionStates(rows: Pick<SectionRow, "key" | "depends_on" | "skipped_at" | "job_id" | "job_state">[]): Map<string, SectionState> {
  const out = new Map<string, SectionState>();
  for (const s of rows) {
    if (s.skipped_at) out.set(s.key, "skipped");
    else if (s.job_id) out.set(s.key, s.job_state === "done" ? "done" : ["failed", "dead", "cancelled"].includes(s.job_state ?? "") ? "failed" : "active");
  }
  for (const s of rows) {
    if (out.has(s.key)) continue;
    const deps = JSON.parse(s.depends_on) as string[];
    out.set(s.key, deps.every((d) => out.get(d) === "done" || out.get(d) === "skipped") ? "ready" : "blocked");
  }
  return out;
}

/** How many sections of one project are in each state. */
export function sectionCounts(rows: Parameters<typeof sectionStates>[0]): { total: number } & Record<SectionState, number> {
  const states = [...sectionStates(rows).values()];
  const count = (k: SectionState) => states.filter((s) => s === k).length;
  return { total: states.length, ...(Object.fromEntries(SECTION_STATES.map((k) => [k, count(k)])) as Record<SectionState, number>) };
}

/** The key of a section in `deps` that is part of a dependency cycle, or null. Every dependency is a known key. */
export function findCycle(deps: Map<string, string[]>): string | null {
  const seen = new Map<string, "open" | "closed">();
  const visit = (k: string): string | null => {
    if (seen.get(k) === "closed") return null;
    if (seen.get(k) === "open") return k;
    seen.set(k, "open");
    for (const d of deps.get(k)!) {
      const c = visit(d);
      if (c) return c;
    }
    seen.set(k, "closed");
    return null;
  };
  for (const k of deps.keys()) {
    const c = visit(k);
    if (c) return c;
  }
  return null;
}

export interface NewJob {
  id: string; lane: string; repo: string; related: string[]; title: string; prompt: string; key: string; drive: string;
  projectId: string | null; role: ProjectRole | null; sectionKey: string | null; actor: string; at: string; token: string;
  purpose?: Purpose; priority?: number;
}

/**
 * A v3 project job, inserted straight into `qualifying` (path `.`), with its job.created event. The insert happens
 * only while `guard` (SQL with binds `gb`) holds and the idempotency key is new; the event follows the row's `token`.
 */
export function jobInsert(db: D1Database, j: NewJob, guard: string, gb: unknown[]): D1PreparedStatement[] {
  const { priority, standing_board } = placeJob(j);
  return [
    db.prepare(
      `INSERT INTO jobs (id, lane, repo, path, title, prompt, idempotency_key, state, attempts, created_at, updated_at, wtoken, flow, related_repos, created_by, drive, project_id, section_key, project_role, priority, standing_board)
       SELECT ?, ?, ?, '.', ?, ?, ?, 'qualifying', 0, ?, ?, ?, 'v3', ?, ?, ?, ?, ?, ?, ?, ? WHERE ${guard} ON CONFLICT (idempotency_key) DO NOTHING`,
    ).bind(j.id, j.lane, j.repo, j.title, j.prompt, j.key, j.at, j.at, j.token, JSON.stringify(j.related), j.actor, j.drive, j.projectId, j.sectionKey, j.role, priority, standing_board, ...gb),
    eventFor(db, "jobs", j.token, { at: j.at, actor: j.actor, type: "job.created" }, JOB_DATA),
  ];
}

export interface Change { kind: "doc" | "plan" | "section" | "job" | "scope" | "note"; text: string; sectionKey?: string | null; jobId?: string | null; /** Default: the row's own project. */ projectId?: string }

/**
 * A change log entry for the project (or the project job) row carrying `token`, so a write that matched nothing logs
 * nothing.
 */
export function logChange(db: D1Database, from: "projects" | "jobs", token: string, ch: Change, actor: string, at: string): D1PreparedStatement {
  return db.prepare(
    `INSERT INTO project_changes (project_id, kind, section_key, job_id, text, actor, created_at)
     SELECT COALESCE(?, ${from === "projects" ? "id" : "project_id"}), ?, ?, ?, ?, ?, ? FROM ${from} WHERE wtoken = ?`,
  ).bind(ch.projectId ?? null, ch.kind, ch.sectionKey ?? null, ch.jobId ?? null, ch.text.slice(0, 4000), actor, at, token);
}

/** The actor of the jobs and changes the ordering loop makes. */
const HUB = "service:hub";

/**
 * The minute loop (v3.27): for each active project, logs each section's finish once, then either sets the project done
 * (every section done or skipped) or, while no section is active, starts the lowest-position ready section as a job.
 * v3.39: when ready sections are marked to start (start_requested_at), it starts all of them instead, active or not.
 * v3.40: it also auto-approves the waiting jobs of AUTO projects (autoApprove).
 * v3.48: and retries their dead jobs after a backoff, at most AUTO_RETRY_MAX times, then raises HELPMEE (autoRetry).
 * Idempotent: a section starts only while it has no job, under an idempotency key unique per try.
 */
export async function projectsLoop(db: D1Database, nowMs: number): Promise<boolean> {
  const { results: projects } = await db.prepare("SELECT id, lane, title, drive, verify_requested_at FROM projects WHERE state = 'active'").all<StepProject>();
  if (projects.length === 0) return false;
  const all = await loadSections(db, projects.map((p) => p.id));
  const { results: waiting } = await db.prepare(`SELECT id, project_id FROM jobs WHERE ${AUTO_APPROVABLE}`).all<{ id: string; project_id: string }>();
  const { results: dead } = await db.prepare(`SELECT id, project_id, section_key, auto_retries, updated_at, note FROM jobs INDEXED BY jobs_auto_retry WHERE auto_retries <= ${AUTO_RETRY_MAX} AND ${AUTO_RETRYABLE}`).all<DeadJob>();
  const at = iso(nowMs);
  let wrote = false;
  for (const p of projects) {
    try {
      const stmts = [
        ...projectStep(db, p, all.filter((s) => s.project_id === p.id), at),
        ...waiting.filter((j) => j.project_id === p.id).flatMap((j) => autoApprove(db, p.id, j.id, at)),
        ...dead.filter((j) => j.project_id === p.id).flatMap((j) => autoRetry(db, j, nowMs)),
      ];
      if (stmts.length) {
        await db.batch(stmts);
        wrote = true;
      }
    } catch (e) {
      console.error(`projects loop failed on project ${p.id}`, e);
    }
  }
  return wrote;
}

/**
 * v3.40: a waiting section or change job in AUTO drive of an active AUTO project, with a valid agent, tier and mode
 * (as POST /jobs/:id/approve requires). Read on `jobs`; the project's current drive counts, and (v3.109) its approve limit.
 */
const AUTO_APPROVABLE = `flow = 'v3' AND state = 'awaiting_approval' AND project_role IN ('section', 'change') AND drive = 'auto' AND repo <> ''
  AND agent IN ${AGENT_SQL} AND tier IN ('opus', 'sonnet') AND mode IN ('light', 'critical')
  AND project_id IN (SELECT id FROM projects WHERE state = 'active' AND drive = 'auto' AND ${APPROVES_ITSELF})`;

/** v3.40: approves one job as the hub, only while it is still AUTO_APPROVABLE, so a manual decision in between wins. */
function autoApprove(db: D1Database, projectId: string, jobId: string, at: string): D1PreparedStatement[] {
  const token = newToken();
  return [
    db.prepare(`UPDATE jobs SET state = 'approved', attempts = 0, decision_note = ?, updated_at = ?, wtoken = ? WHERE id = ? AND ${AUTO_APPROVABLE}`)
      .bind(`auto-approved: project ${projectId} runs in AUTO drive`, at, token, jobId),
    eventFor(db, "jobs", token, { at, actor: HUB, type: "job.approved" }, JOB_DATA),
    logChange(db, "jobs", token, { kind: "job", text: `job ${jobId} auto-approved (project AUTO)`, jobId }, HUB, at),
  ];
}

/** v3.48: an AUTO project retries a dead job at most this many times, then raises HELPMEE. */
const AUTO_RETRY_MAX = 3;

/**
 * v3.48: a dead section or change job of an active AUTO project; a section job only while its section still runs it
 * and is not skipped. Read on `jobs`; the candidate read adds `auto_retries <= AUTO_RETRY_MAX` for the partial index.
 */
const AUTO_RETRYABLE = `state = 'dead' AND project_role IN ('section', 'change')
  AND project_id IN (SELECT id FROM projects WHERE state = 'active' AND drive = 'auto')
  AND (project_role = 'change' OR EXISTS (SELECT 1 FROM project_sections s WHERE s.project_id = jobs.project_id AND s.key = jobs.section_key AND s.job_id = jobs.id AND s.skipped_at IS NULL))`;

interface DeadJob { id: string; project_id: string; section_key: string | null; auto_retries: number; updated_at: string; note: string | null }

/**
 * v3.48: retry n (1..AUTO_RETRY_MAX) of a dead job, due 15 * 2^(n-1) minutes after it died; at the cap, one HELPMEE
 * (auto_retries goes past the cap so a cleared flag stays cleared). Every write holds only while the job is still
 * AUTO_RETRYABLE at the count read, so a manual retry, skip or cancel in between, or an overlapping run, wins.
 */
function autoRetry(db: D1Database, j: DeadJob, nowMs: number): D1PreparedStatement[] {
  const at = iso(nowMs);
  const token = newToken();
  const guard = `auto_retries = ${Number(j.auto_retries)} AND ${AUTO_RETRYABLE}`;
  const last = (j.note ?? "").slice(0, 300);
  if (j.auto_retries >= AUTO_RETRY_MAX) {
    return [
      db.prepare(`UPDATE jobs SET auto_retries = auto_retries + 1, wtoken = ? WHERE id = ? AND ${guard}`).bind(token, j.id),
      ...setFlag(db, j.id, "helpmee", `auto-retry gave up after ${AUTO_RETRY_MAX} retries; last error: ${last}`, { at, actor: HUB, type: "flag.set" },
        // v3.122: in a managed project the job is the manager's fault to settle; it raises what it cannot.
        `EXISTS (SELECT 1 FROM jobs WHERE id = ? AND wtoken = ?) AND NOT ${MANAGED_JOB}`, [j.id, token, j.id]),
    ];
  }
  if (Date.parse(j.updated_at) + 15 * 60_000 * 2 ** j.auto_retries > nowMs) return [];
  const n = j.auto_retries + 1;
  return [
    ...resetJob(db, j.id, token, { at, actor: HUB, type: "job.retried" }, "auto_retries + 1", guard),
    db.prepare("INSERT INTO job_progress (id, job_id, at, actor, text) SELECT ?, id, ?, ?, ? FROM jobs WHERE wtoken = ?")
      .bind(crypto.randomUUID(), at, HUB, `auto-retry ${n}/${AUTO_RETRY_MAX} after dead: ${last}`, token),
    logChange(db, "jobs", token, { kind: "job", text: `job ${j.id} auto-retried (${n}/${AUTO_RETRY_MAX})`, sectionKey: j.section_key, jobId: j.id }, HUB, at),
  ];
}

type StepProject = { id: string; lane: string; title: string; drive: string; verify_requested_at: string | null };

/**
 * One project's step. v3.77: an AUTO project whose sections are all done or skipped stays active: the first time, it
 * sets verify_requested_at and waits for the manager's POST /projects/:id/finish. v3.116: a managed project's end
 * queues its one Taskmaster check.
 */
export function projectStep(db: D1Database, p: StepProject, rows: SectionRow[], at: string): D1PreparedStatement[] {
  const states = sectionStates(rows);
  const out: D1PreparedStatement[] = [];
  for (const s of rows) {
    const st = states.get(s.key)!;
    if ((st !== "done" && st !== "failed") || s.logged_state === st) continue;
    out.push(
      db.prepare(
        `INSERT INTO project_changes (project_id, kind, section_key, job_id, text, actor, created_at)
         SELECT ?, 'section', ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM project_sections WHERE id = ? AND job_id = ? AND logged_state IS NOT ?)`,
      ).bind(p.id, s.key, s.job_id, `section ${s.key} ${st} (job ${s.job_id})`, HUB, at, s.id, s.job_id, st),
      db.prepare("UPDATE project_sections SET logged_state = ? WHERE id = ? AND job_id = ?").bind(st, s.id, s.job_id),
    );
  }
  const finished = [...states.values()];
  if (rows.length > 0 && finished.every((st) => st === "done" || st === "skipped")) {
    const token = newToken();
    if (p.drive === "auto") {
      if (p.verify_requested_at) return out;
      out.push(
        db.prepare(`UPDATE projects SET verify_requested_at = ?, updated_at = ?, wtoken = ? WHERE id = ? AND state = 'active' AND drive = 'auto' AND verify_requested_at IS NULL AND ${CAN_END}`)
          .bind(at, at, token, p.id),
        eventFor(db, "projects", token, { at, actor: HUB, type: "project.change" }, PROJECT_DATA),
        logChange(db, "projects", token, { kind: "scope", text: "all sections finished; waiting for the manager's final verification" }, HUB, at),
        queueProjectEnd(db, p.id, token, at),
      );
      return out;
    }
    const m = { at, actor: HUB, type: "project.state" };
    out.push(
      db.prepare(`UPDATE projects SET state = 'done', updated_at = ?, wtoken = ? WHERE id = ? AND state = 'active' AND ${CAN_END}`).bind(at, token, p.id),
      eventFor(db, "projects", token, m, PROJECT_DATA),
      logChange(db, "projects", token, { kind: "scope", text: "state active -> done (every section done or skipped)" }, HUB, at),
      // Set: the project was switched from AUTO after its end, which queued the check.
      ...(p.verify_requested_at ? [] : [queueProjectEnd(db, p.id, token, at)]),
    );
    return out;
  }
  const ready = rows.filter((s) => states.get(s.key) === "ready");
  const marked = ready.filter((s) => s.start_requested_at);
  for (const next of marked.length ? marked : finished.includes("active") ? [] : ready.slice(0, 1)) {
    const id = crypto.randomUUID();
    const token = newToken();
    out.push(
      ...jobInsert(db, {
        id, lane: p.lane, repo: next.repo, related: JSON.parse(next.related_repos) as string[], title: `${p.title}: ${next.title}`,
        prompt: `${next.summary}\n\nProject: ${p.id}\nSection: ${next.key}`, key: `project:${p.id}:section:${next.key}:${next.tries + 1}`,
        drive: p.drive, projectId: p.id, role: "section", sectionKey: next.key, actor: HUB, at, token,
      }, "EXISTS (SELECT 1 FROM project_sections s JOIN projects pr ON pr.id = s.project_id WHERE s.id = ? AND s.job_id IS NULL AND s.skipped_at IS NULL AND pr.state = 'active')", [next.id]),
      db.prepare("UPDATE project_sections SET job_id = (SELECT id FROM jobs WHERE wtoken = ?1), tries = tries + 1, logged_state = NULL, start_requested_at = NULL, updated_at = ?2 WHERE id = ?3 AND EXISTS (SELECT 1 FROM jobs WHERE wtoken = ?1)")
        .bind(token, at, next.id),
      logChange(db, "jobs", token, { kind: "section", text: `section ${next.key} started as job ${id}`, sectionKey: next.key, jobId: id }, HUB, at),
      db.prepare("UPDATE projects SET updated_at = ? WHERE id = ? AND EXISTS (SELECT 1 FROM jobs WHERE wtoken = ?)").bind(at, p.id, token),
    );
  }
  return out;
}
