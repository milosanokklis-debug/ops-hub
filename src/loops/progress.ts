/** Progress check (contract v2.9): when a block ends, ask about its unfinished tasks in one notification. */
import { enqueue } from "../notify";
import { loadSettings } from "../settings";
import { iso } from "../time";
import { holdUntil } from "./hold";

const LOOKBACK_MS = 24 * 3_600_000;

interface BlockRow { id: string; title: string; task_ids: string }

export async function progressCheck(env: Env, nowMs: number): Promise<void> {
  const db = env.DB;
  const now = iso(nowMs);
  const { results: blocks } = await db.prepare(
    "SELECT id, title, task_ids FROM blocks WHERE checked_at IS NULL AND end_at <= ? AND end_at > ? ORDER BY end_at, id LIMIT 50",
  ).bind(now, iso(nowMs - LOOKBACK_MS)).all<BlockRow>();
  if (blocks.length === 0) return;
  const settings = await loadSettings(db);
  let hold: Promise<string | null> | undefined;
  for (const b of blocks) {
    const ids = JSON.parse(b.task_ids) as string[];
    // Tasks a feed already marked done (or dropped) are the evidence: they are closed and not asked about.
    const { results: open } = await db.prepare(
      "SELECT id, title FROM tasks WHERE id IN (SELECT value FROM json_each(?)) AND status IN ('open', 'in_progress')",
    ).bind(JSON.stringify(ids)).all<{ id: string; title: string }>();
    const order = new Map(ids.map((id, i) => [id, i]));
    open.sort((x, y) => order.get(x.id)! - order.get(y.id)!);
    const stmts: D1PreparedStatement[] = [
      db.prepare("UPDATE blocks SET checked_at = ? WHERE id = ? AND checked_at IS NULL").bind(now, b.id),
      db.prepare("INSERT INTO events (at, actor, type, subject_id, data) VALUES (?, 'hub', 'block.checked', ?, ?)")
        .bind(now, b.id, JSON.stringify({ asked: open.length, closed: ids.length - open.length })),
    ];
    if (open.length > 0) {
      stmts.push(
        ...enqueue(db, {
          kind: "progress",
          dedupe_key: `progress:${b.id}`,
          title: `How did ${b.title} go?`,
          body: open.map((t) => `- ${t.title}`).join("\n"),
          items: open.map((t) => ({ task_id: t.id, title: t.title })),
          hold_until: await (hold ??= holdUntil(db, settings, nowMs)),
        }, nowMs),
      );
    }
    await db.batch(stmts);
  }
}
