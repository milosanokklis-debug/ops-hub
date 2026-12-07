import { applyD1Migrations, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";

// Migration 0035 runs on the second, empty database (MIG_DB): everything before it, seed, then 0035.
const all = env.TEST_MIGRATIONS;
const db = env.MIG_DB;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const H = 3_600_000;

describe("migration 0035 (heartbeat_hourly)", () => {
  it("backfills hourly rows from the last 7 days of heartbeats only", async () => {
    await applyD1Migrations(db, all.filter((m) => m.name < "0035"));
    const beat = (at: string, cpu: number, disk: number) =>
      db.prepare("INSERT INTO heartbeats (device_id, at, running_jobs, disk_free_gb, cpu_pct) VALUES ('d1', ?, '0', ?, ?)").bind(at, disk, cpu);
    const hour = ago(2 * H).slice(0, 13);
    await db.batch([
      db.prepare("INSERT INTO devices (id, name, lane, public_key, created_at) VALUES ('d1', 'pc', 'hub', 'k', ?)").bind(ago(0)),
      beat(`${hour}:05:00.000Z`, 10, 50), beat(`${hour}:50:00.000Z`, 30, 40),
      beat(ago(8 * 24 * H), 99, 1),
    ]);
    await applyD1Migrations(db, all.filter((m) => m.name.startsWith("0035")));
    expect((await db.prepare("SELECT device_id, hour, cpu_pct, mem_pct, disk_free_gb FROM heartbeat_hourly").all()).results).toEqual([
      { device_id: "d1", hour: `${hour}:00:00.000Z`, cpu_pct: 20, mem_pct: null, disk_free_gb: 40 },
    ]);
  });
});
