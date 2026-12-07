import { iso } from "./time";

const HOUR_MS = 3_600_000;

/**
 * v3.55: recomputes heartbeat_hourly for the previous and the current hour (UTC). Older hours are frozen, as in
 * rollupUsage. Heartbeats are range-read per device through heartbeats_device_at.
 */
export async function rollupHeartbeats(db: D1Database, nowMs: number): Promise<void> {
  await db.prepare(
    `INSERT OR REPLACE INTO heartbeat_hourly (device_id, hour, cpu_pct, mem_pct, swap_pct, disk_free_gb, load1)
     SELECT d.id, substr(h.at, 1, 13) || ':00:00.000Z', avg(h.cpu_pct), avg(h.mem_pct), avg(h.swap_pct), min(h.disk_free_gb), avg(h.load1)
     FROM devices d JOIN heartbeats h ON h.device_id = d.id AND h.at >= ?
     GROUP BY 1, 2`,
  ).bind(iso((Math.floor(nowMs / HOUR_MS) - 1) * HOUR_MS)).run();
}
