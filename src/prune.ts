import { iso } from "./time";

const KEEP_MS = 7 * 24 * 3_600_000;
const BATCH = 500;
const MAX_ROUNDS = 3;

/**
 * Timer: job.renewed events and heartbeats older than 7 days go; each device keeps its latest heartbeat.
 * v3.55: heartbeat_hourly rows older than 7 days go too.
 * a669afb0: one set-based heartbeat DELETE a round: a device's latest heartbeat is at its devices.last_seen_at, so a
 * row older than both the cutoff and that is never the latest (a device with no last_seen_at keeps all its rows).
 * CROSS JOIN keeps devices the outer loop, so each device range-reads heartbeats_device_at.
 */
export async function pruneHistory(db: D1Database, nowMs: number): Promise<void> {
  const before = iso(nowMs - KEEP_MS);
  await db.prepare("DELETE FROM heartbeat_hourly WHERE device_id IN (SELECT id FROM devices) AND hour < ?").bind(before).run();
  for (let round = 0; round < MAX_ROUNDS; round++) {
    const res = await db.batch([
      db.prepare("DELETE FROM events WHERE id IN (SELECT id FROM events WHERE type = 'job.renewed' AND at < ? LIMIT ?)").bind(before, BATCH),
      db.prepare(
        `DELETE FROM heartbeats WHERE id IN (
           SELECT h.id FROM devices d CROSS JOIN heartbeats h ON h.device_id = d.id AND h.at < min(?1, d.last_seen_at) LIMIT ?2)`,
      ).bind(before, BATCH),
    ]);
    if (!res.some((r) => r.meta.changes >= BATCH)) return;
  }
}
