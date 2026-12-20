import { eventDirect } from "./events";
import { HttpError, notFound } from "./http";
import { requestReplan } from "./replan";
import { COLS, toTask, wrongLane, type TaskRow } from "./routes/tasks";
import { badBody, int, oneOf } from "./validate";

export type Answer = "done" | "partly" | "not_started";
export const ANSWERS = ["done", "partly", "not_started"] as const;

export interface ProgressCaller { actor: string; lane: string | null }

/** Validates {answer, minutes_left?} (v2.2). */
export function parseProgress(b: Record<string, unknown>): { answer: Answer; minutes: number | null } {
  const answer = oneOf(b.answer, "answer", ANSWERS);
  let minutes: number | null = null;
  if (b.minutes_left !== undefined && b.minutes_left !== null) {
    if (answer !== "partly") throw badBody("minutes_left only goes with partly");
    minutes = int(b.minutes_left, "minutes_left");
    if (minutes > 10_000) throw badBody("minutes_left must be at most 10000");
  }
  return { answer, minutes };
}

export const taskClosed = () => new HttpError(409, "task_closed", "the task is done or dropped");

/**
 * Applies a progress answer to a task (v2.2): updates the task, records the answer, answers the task's open
 * notification items, logs task.progress and, for partly, requests a replan. A done answer on a closed task
 * changes nothing; partly or not_started there throws 409 task_closed.
 */
export async function applyProgress(
  env: Env,
  waitUntil: (p: Promise<unknown>) => void,
  taskId: string,
  answer: Answer,
  minutes: number | null,
  who: ProgressCaller,
  nowMs: number,
) {
  const db = env.DB;
  const cur = await db.prepare(`SELECT ${COLS} FROM tasks WHERE id = ?`).bind(taskId).first<TaskRow>();
  if (!cur) throw notFound("no such task");
  if (who.lane && who.lane !== cur.lane) throw wrongLane();
  const closed = cur.status === "done" || cur.status === "dropped";
  if (closed) {
    if (answer === "done") return { task: toTask(cur), applied: false };
    throw taskClosed();
  }
  const at = new Date(nowMs).toISOString();
  const stmts: D1PreparedStatement[] = [];
  if (answer === "done") stmts.push(db.prepare("UPDATE tasks SET status = 'done', updated_at = ? WHERE id = ?").bind(at, taskId));
  if (answer === "partly")
    stmts.push(db.prepare("UPDATE tasks SET status = 'in_progress', estimate_min = COALESCE(?, estimate_min), updated_at = ? WHERE id = ?").bind(minutes, at, taskId));
  stmts.push(
    db.prepare("INSERT INTO progress (task_id, at, answer, minutes_left, actor) VALUES (?, ?, ?, ?, ?)").bind(taskId, at, answer, minutes, who.actor),
    db.prepare("UPDATE notification_items SET answer = ?, answered_at = ? WHERE task_id = ? AND answer IS NULL AND rolled_at IS NULL").bind(answer, at, taskId),
    eventDirect(db, taskId, { at, actor: who.actor, type: "task.progress" }, { answer, minutes_left: minutes }),
    db.prepare(`SELECT ${COLS} FROM tasks WHERE id = ?`).bind(taskId),
  );
  const res = await db.batch(stmts);
  const row = (res[res.length - 1].results as TaskRow[])[0];
  if (answer === "partly") {
    try {
      await requestReplan(env, waitUntil, taskId, "partly", who.actor, nowMs);
    } catch (e) {
      // The answer is committed; a lost replan.requested must not make the caller retry it.
      console.error(`replan request failed for task ${taskId}`, e);
    }
  }
  return { task: toTask(row), applied: true };
}
