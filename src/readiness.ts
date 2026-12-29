/**
 * Contract v3.118: is AI-managed mode ready to become the main one? Four conditions, counted at read time from what the
 * hub already stores. How each number is counted is in docs/contract.md and on the website's page, in the same words.
 */
import { iso } from "./time";

/** What each condition needs. ended_cases, cost_jobs and cost_days are the hub's choice; the others are the owner's. */
export const TARGETS = {
  projects: 2, done_jobs: 20, settled_share: 0.8, ended_cases: 5, cost_jobs: 10,
  /** Runs are kept 30 days (RUN_KEEP_MS), so an older job's cost is incomplete. */
  cost_days: 30,
  sample_jobs: 100,
} as const;
/** The PM logs an action just after it, so its entry may follow the end of the case. */
const LOG_GRACE_MS = 10 * 60_000;

type State = "pass" | "fail" | "not_enough_data";
const FAST_FIX_STATES = ["open", "merged", "closed", "undone", "dropped"] as const;

interface Project { id: string; title: string; kind: string; state: string; verified_at: string | null }
interface Job { id: string; project_id: string; lane: string; project_role: string | null; state: string; created_at: string; closed_at: string | null }
interface Case { job_id: string; from: string; to: string | null; question?: string }
interface Flag { job_id: string; kind: string; set_at: string; cleared_at: string | null }
interface Entry { job_id: string | null; text: string; created_at: string }
interface CostRow { lane: string; done: number; cost: number | null }

const isDone = (j: Job) => j.state === "done" && j.project_role !== "plan";
const newestClosed = (a: Job, b: Job) => (b.closed_at ?? "").localeCompare(a.closed_at ?? "") || b.id.localeCompare(a.id);

/** The newest closed project jobs of `mode` created since `since`, with their runs' cost (null: none reported). `lanes` is a JSON list. */
const costQuery = (db: D1Database, mode: "managed" | "classic", lanes: string, since: string) => db.prepare(
  // The two values of `state = 'done'` and the exact expressions let SQLite seek jobs_board_closed (migration 0070).
  `SELECT j.lane, j.state = 'done' AND j.project_role IS NOT 'plan' AS done, SUM(r.cost_usd) AS cost
   FROM (SELECT j.id, j.lane, j.state, j.project_role
     FROM projects p CROSS JOIN jobs j INDEXED BY jobs_board_closed ON COALESCE(j.project_id, j.standing_board) = +p.id
     WHERE p.mode = ?1 AND p.lane IN (SELECT value FROM json_each(?2)) AND j.state IN ('done', 'failed', 'dead')
       AND (j.state = 'done') IN (0, 1) AND COALESCE(j.closed_at, '') >= ?3 AND j.created_at >= ?3
     ORDER BY COALESCE(j.closed_at, '') DESC, j.id DESC LIMIT ${TARGETS.sample_jobs}) j
   LEFT JOIN agent_runs r INDEXED BY agent_runs_job ON r.job_id = j.id GROUP BY j.id`,
).bind(mode, lanes, since);

function costSide(rows: CostRow[]) {
  const known = rows.filter((r) => r.cost !== null);
  const cost = known.reduce((sum, r) => sum + r.cost!, 0);
  const done = known.filter((r) => r.done === 1).length;
  return { cost_usd: cost, done_jobs: done, jobs: known.length, without_cost: rows.length - known.length, cost_per_job: done ? cost / done : null };
}

/**
 * Did the PM settle this ended case alone? The hub does not store that; it reads the PM's log. The format is that of
 * ops-controller's opsctl/pmcli.py: `manager: <action>: <why> (<detail>)`, with the detail `question <id> on job <id>: ...`
 * for an answer, and `manager: PM limit: ...` when a limit stopped it and it called the owner. An unknown format counts
 * as not settled, so a change there can only lower the share.
 */
function settledByPm(c: Case, log: Entry[], helpmees: Flag[]): boolean {
  if (helpmees.some((f) => f.set_at >= c.from && f.set_at <= c.to!)) return false;
  if (c.question !== undefined) return log.some((e) => e.text.startsWith("manager: answer: ") && e.text.includes(`question ${c.question} on job ${c.job_id}`));
  const until = iso(Date.parse(c.to!) + LOG_GRACE_MS);
  return log.some((e) => e.job_id === c.job_id && !/^manager: (escalate|PM limit):/.test(e.text) && e.created_at >= c.from && e.created_at <= until);
}

/** Each failure, up to the job's next retry (its own claim, or a retry of a dead job) or its end. `events` are in order. */
function failures(events: { job_id: string; type: string; at: string }[]): Case[] {
  return events.flatMap((e, i) => (e.type !== "job.failed" ? [] : [{
    job_id: e.job_id, from: e.at, to: events.slice(i + 1).find((x) => x.job_id === e.job_id && x.type !== "job.failed")?.at ?? null,
  }]));
}

export async function readiness(db: D1Database, now: number) {
  const since = iso(now - TARGETS.cost_days * 86_400_000);
  const [projectRows, jobRows, fixRows] = await db.batch([
    db.prepare("SELECT id, title, kind, state, verified_at FROM projects WHERE mode = 'managed' ORDER BY updated_at DESC, id"),
    db.prepare(
      `SELECT j.id, j.project_id, j.lane, j.project_role, j.state, j.created_at, j.closed_at
       FROM projects p CROSS JOIN jobs j INDEXED BY jobs_project ON j.project_id = p.id WHERE p.mode = 'managed'`,
    ),
    db.prepare("SELECT f.state, COUNT(*) AS n FROM fast_fixes f JOIN projects p ON p.id = f.project_id WHERE p.mode = 'managed' GROUP BY f.state"),
  ]);
  const jobs = jobRows.results as unknown as Job[];
  const fixes = new Map((fixRows.results as { state: string; n: number }[]).map((r) => [r.state, r.n]));
  const sample = jobs.filter((j) => ["done", "failed", "dead"].includes(j.state)).sort(newestClosed).slice(0, TARGETS.sample_jobs);
  const projectOf = new Map(jobs.map((j) => [j.id, j.project_id]));
  const planJobs = jobs.filter((j) => j.project_role === "plan");
  const ids = JSON.stringify(sample.map((j) => j.id));
  const sampleProjects = new Set(sample.map((j) => j.project_id));
  const flagJobs = JSON.stringify([...new Set([...sample, ...planJobs.filter((j) => sampleProjects.has(j.project_id))].map((j) => j.id))]);

  const [questionRows, flagRows, eventRows, logRows, managedRows] = await db.batch([
    db.prepare("SELECT id, job_id, asked_at, answered_at FROM questions WHERE job_id IN (SELECT value FROM json_each(?))").bind(ids),
    db.prepare("SELECT job_id, kind, set_at, cleared_at FROM job_flags WHERE job_id IN (SELECT value FROM json_each(?)) AND kind IN ('devops', 'stalled', 'helpmee')").bind(flagJobs),
    db.prepare(
      `SELECT subject_id AS job_id, type, at FROM events INDEXED BY events_subject_type WHERE subject_id IN (SELECT value FROM json_each(?))
         AND type IN ('job.failed', 'job.claimed', 'job.retried', 'job.done', 'job.cancelled', 'job.not_achieved') ORDER BY id`,
    ).bind(ids),
    db.prepare(
      `SELECT job_id, text, created_at FROM project_changes INDEXED BY project_changes_manager
       WHERE project_id IN (SELECT value FROM json_each(?)) AND text GLOB 'manager:*' AND actor GLOB 'device:*'`,
    ).bind(JSON.stringify([...sampleProjects])),
    costQuery(db, "managed", JSON.stringify([...new Set(jobs.map((j) => j.lane))]), since),
  ]);
  const flags = flagRows.results as unknown as Flag[];
  const log = logRows.results as unknown as Entry[];
  const inSample = new Set(sample.map((j) => j.id));
  const cases: Case[] = [
    ...(questionRows.results as { id: string; job_id: string; asked_at: string; answered_at: string | null }[]).map((q) => ({ job_id: q.job_id, from: q.asked_at, to: q.answered_at, question: q.id })),
    ...flags.filter((f) => f.kind !== "helpmee" && inSample.has(f.job_id)).map((f) => ({ job_id: f.job_id, from: f.set_at, to: f.cleared_at })),
    ...failures(eventRows.results as { job_id: string; type: string; at: string }[]),
  ];
  // A HELPMEE about a job is set on that job or on its project's plan job.
  const plans = new Set(planJobs.map((j) => j.id));
  const helpmees = (jobId: string) => flags.filter((f) => f.kind === "helpmee" && (f.job_id === jobId || (plans.has(f.job_id) && projectOf.get(f.job_id) === projectOf.get(jobId))));
  const ended = cases.filter((c) => c.to !== null);
  const settled = ended.filter((c) => settledByPm(c, log, helpmees(c.job_id))).length;

  const managedCosts = managedRows.results as unknown as CostRow[];
  const lanes = [...new Set(managedCosts.filter((r) => r.cost !== null).map((r) => r.lane))];
  const managed = costSide(managedCosts);
  const classic = costSide((await costQuery(db, "classic", JSON.stringify(lanes), since).all<CostRow>()).results);

  const doneJobs = jobs.filter(isDone);
  const withDone = new Set(doneJobs.map((j) => j.project_id));
  const finished = (projectRows.results as unknown as Project[])
    .filter((p) => p.kind === "coding" && (p.state === "done" || (p.state === "archived" && p.verified_at !== null)) && withDone.has(p.id));
  const enough = doneJobs.length >= TARGETS.done_jobs;
  const fixCounts = Object.fromEntries(FAST_FIX_STATES.map((s) => [s, fixes.get(s) ?? 0])) as Record<(typeof FAST_FIX_STATES)[number], number>;
  const judge = (known: boolean, pass: boolean): State => (!known ? "not_enough_data" : pass ? "pass" : "fail");

  const conditions = [
    { key: "finished_work", state: judge(enough && finished.length >= TARGETS.projects, true), projects: finished.map(({ id, title }) => ({ id, title })) },
    {
      key: "settled_by_pm", state: judge(enough && ended.length >= TARGETS.ended_cases, settled >= TARGETS.settled_share * ended.length),
      settled, ended: ended.length, open: cases.length - ended.length, share: ended.length ? settled / ended.length : null, jobs: sample.length,
    },
    {
      key: "cost_per_job",
      state: judge(enough && managed.done_jobs >= TARGETS.cost_jobs && classic.done_jobs >= TARGETS.cost_jobs, (managed.cost_per_job ?? 0) <= (classic.cost_per_job ?? 0)),
      managed, classic,
    },
    { key: "fast_fixes", state: fixCounts.merged > 0 ? "fail" as const : judge(enough, true), ...fixCounts },
  ];
  return { ready: conditions.every((c) => c.state === "pass"), done_jobs: doneJobs.length, targets: TARGETS, conditions };
}
