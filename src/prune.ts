import { iso } from "./time";

const KEEP_MS = 7 * 24 * 3_600_000;
const BATCH = 500;
const MAX_ROUNDS = 10;

/**
 * Timer: job.renewed events and heartbeats older than 7 days go; each device keeps its latest heartbeat.
 * v3.54: heartbeat_hourly rows older than 7 days go too.
 */
export async function pruneHistory(db: D1Database, nowMs: number): Promise<void> {
  const before = iso(nowMs - KEEP_MS);
  const { results: devices } = await db.prepare("SELECT id FROM devices").all<{ id: string }>();
  await db.prepare("DELETE FROM heartbeat_hourly WHERE device_id IN (SELECT id FROM devices) AND hour < ?").bind(before).run();
  for (let round = 0; round < MAX_ROUNDS; round++) {
    const res = await db.batch([
      db.prepare("DELETE FROM events WHERE id IN (SELECT id FROM events WHERE type = 'job.renewed' AND at < ? LIMIT ?)").bind(before, BATCH),
      ...devices.map((d) => db.prepare(
        `DELETE FROM heartbeats WHERE id IN (
           SELECT id FROM heartbeats WHERE device_id = ?1 AND at < ?2
             AND id != (SELECT id FROM heartbeats WHERE device_id = ?1 ORDER BY at DESC, id DESC LIMIT 1)
           LIMIT ?3)`,
      ).bind(d.id, before, BATCH)),
    ]);
    if (!res.some((r) => r.meta.changes >= BATCH)) return;
  }
}
