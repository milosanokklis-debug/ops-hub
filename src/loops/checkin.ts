/** Evening check-in (contract v2.9): one checklist of unanswered progress items, rolled forward.
 * Every progress item counts, whatever its push state: with phone push off the website shows the prompts. */
import { enqueue } from "../notify";
import { requestReplan } from "../replan";
import { loadSettings } from "../settings";
import { iso } from "../time";
import { claimRun, dueDate, releaseRun } from "./daily";

export async function eveningCheckin(env: Env, nowMs: number, waitUntil: (p: Promise<unknown>) => void): Promise<void> {
  const db = env.DB;
  const s = await loadSettings(db);
  const date = dueDate(s, s.checkin_time, nowMs);
  if (!date || !(await claimRun(db, `checkin:${date}`, iso(nowMs)))) return;
  let taskIds: string[];
  try {
    taskIds = await runCheckin(db, date, nowMs);
  } catch (e) {
    // A failed run does not use up the day: the next tick tries again.
    await releaseRun(db, `checkin:${date}`);
    throw e;
  }
  // The batch is committed: the rolled items are gone from the next run, so the day stays claimed.
  for (const id of taskIds) {
    try {
      await requestReplan(env, waitUntil, id, "rollover", "hub", nowMs);
    } catch (e) {
      console.error(`checkin replan failed for task ${id}`, e);
    }
  }
}

async function runCheckin(db: D1Database, date: string, nowMs: number): Promise<string[]> {
  const { results } = await db.prepare(
    `SELECT i.notification_id, i.task_id, t.title, t.status FROM notification_items i
       JOIN notifications n ON n.id = i.notification_id JOIN tasks t ON t.id = i.task_id
     WHERE n.kind = 'progress' AND (i.answer IS NULL OR i.answer = 'not_started') AND i.rolled_at IS NULL ORDER BY n.created_at, i.rowid`,
  ).all<{ notification_id: string; task_id: string; title: string; status: string }>();
  if (results.length === 0) return [];
  const now = iso(nowMs);
  const open = new Map<string, string>();
  for (const r of results) if (r.status === "open" || r.status === "in_progress") open.set(r.task_id, r.title);
  const stmts = results.map((r) =>
    db.prepare("UPDATE notification_items SET rolled_at = ? WHERE notification_id = ? AND task_id = ?").bind(now, r.notification_id, r.task_id),
  );
  if (open.size > 0) {
    stmts.push(
      ...enqueue(db, {
        kind: "checkin",
        dedupe_key: `checkin:${date}@${now}`,
        title: "Evening check-in",
        body: [...open.values()].map((t) => `- ${t}`).join("\n"),
        items: [...open].map(([task_id, title]) => ({ task_id, title })),
      }, nowMs),
    );
  }
  await db.batch(stmts);
  return [...open.keys()];
}
