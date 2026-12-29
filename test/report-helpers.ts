import { env } from "cloudflare:test";
import { iso } from "../src/time";

const db = env.DB;
export const HOUR = 3_600_000;

export interface JobSeed { lane?: string; title?: string; state?: string; project?: string; role?: string; board?: string; note?: string; closed?: number; since?: number; start?: string }
/** A made-up job straight in D1, on project `project` or on standing board `board` (default: the lane's general one). */
export async function job(id: string, nowMs: number, s: JobSeed = {}): Promise<void> {
  const lane = s.lane ?? "work";
  await db.prepare(
    `INSERT INTO jobs (id, lane, repo, path, title, prompt, idempotency_key, state, note, created_at, updated_at, closed_at, flow, project_id, project_role, standing_board, start_at)
     VALUES (?1, ?2, 'o/r', '.', ?3, 'p', ?1, ?4, ?5, ?6, ?6, ?7, 'v3', ?8, ?9, ?10, ?11)`,
  ).bind(id, lane, s.title ?? `Job ${id}`, s.state ?? "building", s.note ?? null, iso(s.since ?? nowMs - 2 * HOUR), s.closed === undefined ? null : iso(s.closed),
    s.project ?? null, s.project ? s.role ?? "change" : null, s.project ? null : s.board ?? `general-${lane}`, s.start ?? null).run();
}

export const project = (id: string, title: string, state = "active", lane = "work") =>
  db.prepare("INSERT INTO projects (id, lane, title, proposal, state, repos, idempotency_key, created_by, created_at, updated_at) VALUES (?1, ?2, ?3, 'p', ?4, '[\"o/r\"]', ?1, 'x', '2026-12-01', '2026-12-01')")
    .bind(id, lane, title, state).run();
export const section = (projectId: string, key: string, jobId: string, skipped: string | null = null) =>
  db.prepare("INSERT INTO project_sections (id, project_id, key, position, title, summary, repo, job_id, skipped_at, created_at, updated_at) VALUES (?1, ?2, ?3, 1, 'S', 's', 'o/r', ?4, ?5, '2026-12-01', '2026-12-01')")
    .bind(`${projectId}-${key}`, projectId, key, jobId, skipped).run();
export const question = (jobId: string, text: string, nowMs: number, audience = "owner") =>
  db.prepare("INSERT INTO questions (id, job_id, text, asked_at, audience) VALUES (?1, ?2, ?3, ?4, ?5)").bind(`q-${jobId}-${audience}`, jobId, text, iso(nowMs - HOUR), audience).run();
export const flag = (jobId: string, kind: string, reason: string, nowMs: number, cleared: string | null = null) =>
  db.prepare("INSERT INTO job_flags (id, job_id, kind, reason, set_by, set_at, cleared_at) VALUES (?1, ?2, ?3, ?4, 'x', ?5, ?6)").bind(`f-${jobId}-${kind}`, jobId, kind, reason, iso(nowMs - HOUR), cleared).run();
export const projectEntry = (projectId: string, jobId: string | null, text: string) =>
  db.prepare("INSERT INTO project_changes (project_id, kind, job_id, text, actor, created_at) VALUES (?, 'note', ?, ?, 'device:x', '2026-12-01')").bind(projectId, jobId, text).run();
export const boardEntry = (boardId: string, jobId: string | null, text: string) =>
  db.prepare("INSERT INTO board_entries (board_id, kind, job_id, text, actor, created_at) VALUES (?, 'log', ?, ?, 'device:x', '2026-12-01')").bind(boardId, jobId, text).run();

/** Every job, project and what hangs on them is gone; consoles keep no report and no daily run. */
export async function clearLanes(): Promise<void> {
  await db.batch(["questions", "job_flags", "job_progress", "project_changes", "project_sections", "board_entries", "jobs", "projects", "console_messages", "runs", "notifications"]
    .map((t) => db.prepare(`DELETE FROM ${t}`)));
  await db.prepare("DELETE FROM kv WHERE key = 'settings' OR key LIKE 'report:%'").run();
}
