/**
 * v3.57: the scheduled loop (every 5 minutes). It releases each held job that is due into its normal flow, the way
 * submit does (draft to qualifying), or to approved when its handoff, agent, tier and mode are already set. A job whose
 * after-trigger ended failed, dead or cancelled stays held with trigger_failed_at set, and the owner is told once.
 * Each due project schedule adds one change job to its project (or ends, once the project is done or archived).
 */
import { newToken } from "../events";
import { assertHubRepos } from "../hub-repos";
import { enqueue } from "../notify";
import { jobInsert, logChange } from "../projects";
import { BUILD_SET, moveJob } from "../routes/jobs/shared";
import { loadSettings } from "../settings";
import { iso, nextDaily, type Weekday } from "../time";

const HUB = "service:hub";
/** SQL on `jobs`: a held job that may skip qualifying (approve's checks, and never a PLAN job, which the owner approves). */
const QUALIFIED = `handoff IS NOT NULL AND handoff != '' AND repo != '' AND drive = 'auto' AND ${BUILD_SET}`;

interface Due { id: string; qualified: number }
interface DueSchedule { id: string; project_id: string; at_hhmm: string; weekday: Weekday | null; title: string; prompt: string; next_run_at: string; lane: "personal" | "work" | "hub"; p_state: string; repos: string; drive: string; priority: number; priority_by_owner: number }
interface Waiting { id: string; title: string; after_job_id: string; after_delay_min: number; t_state: string; t_at: string; t_note: string | null }

export async function scheduledLoop(db: D1Database, nowMs: number): Promise<boolean> {
  const now = iso(nowMs);
  const [{ results: byTime }, { results: waiting }, { results: schedules }] = await db.batch([
    db.prepare(`SELECT id, ${QUALIFIED} AS qualified FROM jobs WHERE state = 'draft' AND released_at IS NULL AND start_at <= ?`).bind(now),
    db.prepare(
      `SELECT h.id, h.title, h.after_job_id, h.after_delay_min, t.state AS t_state, t.updated_at AS t_at, t.note AS t_note
       FROM jobs h JOIN jobs t ON t.id = h.after_job_id
       WHERE h.state = 'draft' AND h.released_at IS NULL AND h.after_job_id IS NOT NULL AND h.trigger_failed_at IS NULL AND t.state IN ('done', 'failed', 'dead')`,
    ),
    db.prepare(
      `SELECT s.id, s.project_id, s.at_hhmm, s.weekday, s.title, s.prompt, s.next_run_at, s.priority, s.priority_by_owner, p.lane, p.state AS p_state, p.repos, p.drive
       FROM project_schedules s JOIN projects p ON p.id = s.project_id WHERE s.ended_at IS NULL AND s.next_run_at <= ?`,
    ).bind(now),
  ]) as [D1Result<Due>, D1Result<Waiting>, D1Result<DueSchedule>];
  const after = waiting.filter((w) => w.t_state === "done" && Date.parse(w.t_at) + w.after_delay_min * 60_000 <= nowMs);
  const failed = waiting.filter((w) => w.t_state !== "done");
  const quals = after.length
    ? (await db.prepare(`SELECT id, ${QUALIFIED} AS qualified FROM jobs WHERE id IN (SELECT value FROM json_each(?))`).bind(JSON.stringify(after.map((w) => w.id))).all<Due>()).results
    : [];
  const stmts = [
    ...byTime.flatMap((j) => release(db, j, now, " AND start_at <= ?", [now])),
    ...quals.flatMap((j) => release(db, j, now, " AND start_at IS NULL AND after_job_id = ?", [after.find((w) => w.id === j.id)!.after_job_id])),
  ];
  for (const w of failed) {
    const why = w.t_state === "failed" && (w.t_note ?? "").startsWith("cancelled") ? "cancelled" : w.t_state;
    stmts.push(
      db.prepare("UPDATE jobs SET trigger_failed_at = ?, updated_at = ? WHERE id = ? AND state = 'draft' AND released_at IS NULL AND trigger_failed_at IS NULL AND after_job_id = ?")
        .bind(now, now, w.id, w.after_job_id),
      ...enqueue(db, {
        kind: "warning", dedupe_key: `sched_trigger:${w.id}:${w.after_job_id}`, title: "Scheduled job held",
        body: `"${w.title.slice(0, 200)}" waits on job ${w.after_job_id}, which ended ${why}. It stays held: reschedule or cancel it.`,
      }, nowMs),
    );
  }
  if (schedules.length) {
    const tz = (await loadSettings(db)).timezone;
    for (const sc of schedules) stmts.push(...await scheduleRun(db, sc, nowMs, tz));
  }
  if (stmts.length) await db.batch(stmts);
  return stmts.length > 0;
}

/**
 * One due run of a project schedule: a change job in qualifying under the key sched:<id>:<run>, so a run makes at most
 * one job, then the next run. A project done or archived ends the schedule; one planning or paused, or a repo the lane
 * rules refuse, makes no job for this run.
 */
async function scheduleRun(db: D1Database, sc: DueSchedule, nowMs: number, tz: string): Promise<D1PreparedStatement[]> {
  const at = iso(nowMs);
  const same = "EXISTS (SELECT 1 FROM project_schedules WHERE id = ? AND next_run_at = ? AND ended_at IS NULL)";
  if (sc.p_state === "done" || sc.p_state === "archived") {
    return [db.prepare("UPDATE project_schedules SET ended_at = ?, updated_at = ? WHERE id = ? AND ended_at IS NULL").bind(at, at, sc.id)];
  }
  const advance = db.prepare("UPDATE project_schedules SET next_run_at = ?, updated_at = ? WHERE id = ? AND next_run_at = ?")
    .bind(iso(nextDaily(sc.at_hhmm, nowMs, tz, sc.weekday ?? undefined)), at, sc.id, sc.next_run_at);
  if (sc.p_state !== "active") return [advance];
  const repo = (JSON.parse(sc.repos) as string[])[0] ?? "";
  try {
    await assertHubRepos(db, sc.lane, [repo].filter(Boolean));
  } catch (e) {
    console.error(`project schedule ${sc.id} made no job`, e);
    return [advance];
  }
  const id = crypto.randomUUID();
  const token = newToken();
  return [
    ...jobInsert(db, {
      id, lane: sc.lane, repo, related: [], title: sc.title, prompt: `${sc.prompt}\n\nProject: ${sc.project_id}\nSchedule: ${sc.id}`, key: `sched:${sc.id}:${sc.next_run_at}`,
      drive: sc.drive, projectId: sc.project_id, role: "change", sectionKey: null, actor: HUB, at, token, priority: sc.priority, byOwner: sc.priority_by_owner === 1,
    }, same, [sc.id, sc.next_run_at]),
    logChange(db, "jobs", token, { kind: "job", text: `job ${id} started by schedule ${sc.id}: ${sc.title}`, jobId: id }, HUB, at),
    db.prepare("UPDATE projects SET updated_at = ? WHERE id = ? AND EXISTS (SELECT 1 FROM jobs WHERE wtoken = ?)").bind(at, sc.project_id, token),
    advance,
  ];
}

/**
 * Submit (or approve) one held job as the hub, only while it is still held and still due as read (`due`, with `binds`),
 * so a second run never releases it twice and a reschedule in between wins.
 */
function release(db: D1Database, j: Due, now: string, due: string, binds: unknown[]): D1PreparedStatement[] {
  const [set, type] = j.qualified ? ["state = 'approved', attempts = 0, released_at = ?", "job.approved"] : ["state = 'qualifying', released_at = ?", "job.submitted"];
  return moveJob(db, j.id, "draft", set, [now], { at: now, actor: HUB, type }, newToken(), null, ` AND released_at IS NULL${due}`, binds);
}
