import { iso } from "./time";

const KEEP_MS = 7 * 24 * 3_600_000;

/**
 * Timer: job.renewed events and heartbeats older than 7 days go; each device keeps its latest heartbeat.
 */
export async function pruneHistory(db: D1Database, nowMs: number): Promise<void> {
  const before = iso(nowMs - KEEP_MS);
  await db.batch([
    db.prepare("DELETE FROM events WHERE type = 'job.renewed' AND at < ?").bind(before),
    db.prepare(
      `DELETE FROM heartbeats WHERE device_id IN (SELECT id FROM devices) AND at < ?
         AND id != (SELECT n.id FROM heartbeats n WHERE n.device_id = heartbeats.device_id ORDER BY n.at DESC, n.id DESC LIMIT 1)`,
    ).bind(before),
  ]);
}
