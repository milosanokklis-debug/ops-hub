/** Contract v3.103: the one rule for a new job's priority and standing board (migration 0069 applied it to the older jobs). */
import { badBody } from "./validate";

/** The default priority by what the job is for; 0 is the most urgent. */
const PRIORITY = { kit_fault: 0, check_fix: 1, finding_fix: 1, planned: 2, audit: 3, improvement: 3 } as const;
export type Purpose = keyof typeof PRIORITY;
export const DEFAULT_PRIORITY = PRIORITY.planned;

/** A fix of what an improver found is an improvement. */
export const fixPurpose = (auditor: string | undefined): Purpose => (auditor === "agent-improver" || auditor === "hub-improver" ? "improvement" : "finding_fix");

/** v3.68: the jobs a manager starts (idempotency key `pm:...`) per project, and (v3.109) per standing board, in 24 hours. */
export const MANAGER_JOBS_PER_DAY = 3;

/** SQL on `jobs`: the level the queue works by: the set priority, less the levels the job rose, at best 1; only a set 0 is 0. The index jobs_waiting (migration 0083) spells it the same. */
export const QUEUE_LEVEL = "MAX(MIN(priority, 1), priority - queue_rise)";
/** SQL on `jobs`: the order in which a lane works its waiting jobs of one stage. */
export const QUEUE_ORDER = `${QUEUE_LEVEL}, queue_restarted DESC, created_at, id`;
/** SQL on `jobs`: the job waits in its lane's queue. The state list is spelled like the index jobs_waiting. */
export const QUEUED = "state IN ('ready', 'qualifying', 'approved') AND claimed_by IS NULL";
/** SQL on `jobs`: the read columns of a job's place in the queue; `waiting_since` is null unless it waits there. */
export const QUEUE_READ = {
  queue_priority: `${QUEUE_LEVEL} AS queue_priority`,
  queue_restarted: "queue_restarted",
  waiting_since: `CASE WHEN ${QUEUED} THEN COALESCE(waiting_since, created_at) END AS waiting_since`,
};
export const QUEUE_COLS = Object.values(QUEUE_READ).join(", ");

/** The optional `priority` of a request body. */
export function priorityBody(v: unknown): number | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== "number" || ![0, 1, 2, 3].includes(v)) throw badBody("priority must be an integer from 0 to 3");
  return v;
}

/** An explicit priority wins. `standing_board` is null exactly for a project's job, which is on its project's board. */
export function placeJob(j: { lane: string; projectId: string | null; purpose?: Purpose; priority?: number }): { priority: number; standing_board: string | null } {
  const priority = j.priority ?? PRIORITY[j.purpose ?? "planned"];
  if (j.projectId !== null) return { priority, standing_board: null };
  if (j.lane !== "hub" || priority === 2) return { priority, standing_board: `general-${j.lane}` };
  return { priority, standing_board: priority === 3 ? "agent-improvement" : "hub-fixes" };
}
