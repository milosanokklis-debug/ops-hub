import { env } from "cloudflare:test";
import { accessToken, personCall } from "./helpers";

/** Rows for the readiness numbers, written straight into D1 so every time and cost is exact. */
export const MIN = 60_000;
export const DAY = 24 * 60 * MIN;
export const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

let n = 0;
const next = (p: string) => `${p}-${++n}`;
const run = (sql: string, ...binds: unknown[]) => env.DB.prepare(sql).bind(...binds).run();

/** Events are append-only and stay: their jobs are gone. */
export async function clearReadiness(): Promise<void> {
  await env.DB.batch(["agent_runs", "questions", "job_flags", "fast_fixes", "project_changes", "project_sections", "jobs", "projects"].map((t) => env.DB.prepare(`DELETE FROM ${t}`)));
  await env.DB.prepare("DELETE FROM kv WHERE key = 'default_project_mode'").run();
}

export async function addProject(o: { mode?: string; lane?: string; state?: string; kind?: string; title?: string; verified?: boolean } = {}): Promise<string> {
  const id = next("p");
  await run(
    `INSERT INTO projects (id, lane, kind, title, proposal, drive, state, mode, repos, idempotency_key, created_by, created_at, updated_at, verified_at)
     VALUES (?1, ?2, ?3, ?4, 'p', 'auto', ?5, ?6, '[]', ?1, 'seed', ?7, ?7, ?8)`,
    id, o.lane ?? "work", o.kind ?? "coding", o.title ?? `Project ${id}`, o.state ?? "done", o.mode ?? "managed", ago(20 * DAY), o.verified ? ago(DAY) : null,
  );
  return id;
}

/** A closed job by default: created 5 days ago, closed 1 day ago. `cost` null: no run reported one. */
export async function addJob(project: string | null, o: { state?: string; role?: string; lane?: string; cost?: number | null; created?: number; closed?: number; board?: string } = {}): Promise<string> {
  const id = next("j");
  const state = o.state ?? "done";
  const closed = ["done", "failed", "dead"].includes(state) ? ago(o.closed ?? DAY) : null;
  await run(
    `INSERT INTO jobs (id, lane, repo, path, title, prompt, idempotency_key, state, created_at, updated_at, closed_at, flow, project_id, project_role, standing_board)
     VALUES (?1, ?2, 'o/r', '.', 'J', 'p', ?1, ?3, ?4, ?4, ?5, 'v3', ?6, ?7, ?8)`,
    id, o.lane ?? "work", state, ago(o.created ?? 5 * DAY), closed, project, project ? o.role ?? "section" : null, project ? null : o.board ?? "general-work",
  );
  if (o.cost !== undefined) await addRun(id, o.cost);
  return id;
}

export async function addRun(job: string, cost: number | null): Promise<void> {
  await run("INSERT OR IGNORE INTO devices (id, name, lane, public_key, created_at) VALUES ('seed', 'seed', 'work', 'x', ?)", ago(0));
  await run("INSERT INTO agent_runs (device_id, lane, run_key, role, job_id, started_at, updated_at, cost_usd) VALUES ('seed', 'work', ?1, 'builder', ?2, ?3, ?3, ?4)", next("run"), job, ago(2 * DAY), cost);
}

/** `n` more jobs like `job`, each with its run, in two statements: row by row, a hundred take seconds on a busy machine. */
export async function copyJob(job: string, n: number): Promise<void> {
  const numbers = JSON.stringify(Array.from({ length: n }, (_, i) => i));
  await env.DB.batch([
    `INSERT INTO jobs (id, lane, repo, path, title, prompt, idempotency_key, state, created_at, updated_at, closed_at, flow, project_id, project_role, standing_board)
     SELECT j.id || '-' || value, lane, repo, path, title, prompt, j.id || '-' || value, state, created_at, updated_at, closed_at, flow, project_id, project_role, standing_board FROM jobs j, (SELECT value FROM json_each(?2)) WHERE j.id = ?1`,
    `INSERT INTO agent_runs (device_id, lane, run_key, role, job_id, started_at, updated_at, cost_usd)
     SELECT device_id, lane, run_key || '-' || value, role, job_id || '-' || value, started_at, updated_at, cost_usd FROM agent_runs, (SELECT value FROM json_each(?2)) WHERE job_id = ?1`,
  ].map((sql) => env.DB.prepare(sql).bind(job, numbers)));
}

/** `at` and `ended` are ms ago. */
export async function addQuestion(job: string, o: { at?: number; ended?: number | null } = {}): Promise<string> {
  const id = next("q");
  const ended = o.ended === null ? null : ago(o.ended ?? 2 * DAY - 5 * MIN);
  await run("INSERT INTO questions (id, job_id, text, answer, asked_at, answered_at, answered_by) VALUES (?, ?, 'q?', ?, ?, ?, 'device:x')", id, job, ended && "a", ago(o.at ?? 2 * DAY), ended);
  return id;
}

export async function addFlag(job: string, kind: string, o: { at?: number; ended?: number | null } = {}): Promise<void> {
  await run("INSERT INTO job_flags (id, job_id, kind, reason, set_by, set_at, cleared_at) VALUES (?, ?, ?, 'r', 'seed', ?, ?)", next("f"), job, kind, ago(o.at ?? 2 * DAY), o.ended === null ? null : ago(o.ended ?? 2 * DAY - 5 * MIN));
}

export const addEvent = (job: string, type: string, at = 2 * DAY) =>
  run("INSERT INTO events (at, actor, type, subject_id, data) VALUES (?, 'seed', ?, ?, '{}')", ago(at), type, job);

/** An entry of the project's log; the PM's comes from a device. */
export const addLog = (project: string, job: string | null, text: string, at = 2 * DAY - 5 * MIN, actor = "device:pc") =>
  run("INSERT INTO project_changes (project_id, kind, job_id, text, actor, created_at) VALUES (?, 'note', ?, ?, ?, ?)", project, job, text, actor, ago(at));

/** A question the PM answered, the way `opsctl pm answer` logs it. */
export async function settledQuestion(project: string, job: string): Promise<void> {
  const q = await addQuestion(job);
  await addLog(project, job, `manager: answer: the plan says so (question ${q} on job ${job}: use 8080)`, 2 * DAY - 5 * MIN - 1000);
}

export const addFastFix = (project: string, job: string, state: string) => {
  const id = next("ff");
  const ended = ["open", "merged"].includes(state) ? null : ago(DAY);
  return run(
    `INSERT INTO fast_fixes (id, project_id, job_id, lane, repo, reason, fast_pr, fast_sha, permanent_pr, undo_pr, state, starter, started_by, created_at, updated_at, ended_at)
     VALUES (?1, ?2, ?3, 'work', 'o/r', 'r', ?1, 'a', 'x', 'y', ?4, 'devops', 'seed', ?5, ?5, ?6)`, id, project, job, state, ago(2 * DAY), ended);
};

export interface Setup { projects: string[]; jobs: string[]; classic: string }

/** Two finished managed projects with 20 done jobs at $1, 5 questions the PM answered, and a classic project of 10 done jobs at $2: every condition passes. */
export async function readyHub(): Promise<Setup> {
  const projects = [await addProject({ title: "Pilot one" }), await addProject({ title: "Pilot two" })];
  const jobs: string[] = [];
  for (const p of projects) for (let i = 0; i < 10; i++) jobs.push(await addJob(p, { cost: 1 }));
  for (const j of jobs.slice(0, 5)) await settledQuestion(projects[0], j);
  const classic = await addProject({ mode: "classic" });
  for (let i = 0; i < 10; i++) await addJob(classic, { cost: 2 });
  return { projects, jobs, classic };
}

export interface Condition { key: string; state: string; [k: string]: unknown }
export interface ManagedMode { default_mode: string; ready: boolean; done_jobs: number; targets: Record<string, number>; conditions: Condition[] }

export async function readManagedMode(): Promise<ManagedMode & { of: (key: string) => Condition; states: Record<string, string> }> {
  const r = await personCall("GET", "/managed-mode");
  if (r.status !== 200) throw new Error(`GET /managed-mode: ${r.status}`);
  const m = (await r.json()) as ManagedMode;
  return { ...m, of: (key) => m.conditions.find((x) => x.key === key)!, states: Object.fromEntries(m.conditions.map((x) => [x.key, x.state])) };
}

export const serviceToken = (common_name: string) => accessToken({ sub: "", common_name });
