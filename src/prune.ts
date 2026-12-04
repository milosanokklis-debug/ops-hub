import { iso } from "./time";

const KEEP_MS = 7 * 24 * 3_600_000;

const RECENT_MS = 10 * 60_000;

/**
 * Timer: job.renewed events and heartbeats older than 7 days go; each device keeps its latest heartbeat.
 * v3.40: past 10 minutes a device keeps only the newest heartbeat of each 5-minute bucket.
 */
export async function pruneHistory(db: D1Database, nowMs: number): Promise<void> {
  const before = iso(nowMs - KEEP_MS);
  await db.batch([
    db.prepare("DELETE FROM events WHERE type = 'job.renewed' AND at < ?").bind(before),
    db.prepare(
      `DELETE FROM heartbeats WHERE device_id IN (SELECT id FROM devices) AND at < ?
         AND id != (SELECT n.id FROM heartbeats n WHERE n.device_id = heartbeats.device_id ORDER BY n.at DESC, n.id DESC LIMIT 1)`,
    ).bind(before),
    db.prepare(
      `DELETE FROM heartbeats WHERE at < ? AND EXISTS (SELECT 1 FROM heartbeats n WHERE n.device_id = heartbeats.device_id
         AND (n.at > heartbeats.at OR (n.at = heartbeats.at AND n.id > heartbeats.id))
         AND n.at < strftime('%Y-%m-%dT%H:%M:%S.000Z', (strftime('%s', heartbeats.at) / 300 + 1) * 300, 'unixepoch'))`,
    ).bind(iso(nowMs - RECENT_MS)),
  ]);
}
