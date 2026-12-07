import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { makeDevice } from "./helpers";
import { tick } from "./loop-helpers";

const M = 60_000;
const H = 60 * M;
const D = 24 * H;
const H0 = Date.parse("2026-10-05T10:00:00.000Z");
const iso = (ms: number) => new Date(ms).toISOString();

const rows = async (device: string) =>
  (await env.DB.prepare("SELECT hour, cpu_pct, mem_pct, swap_pct, disk_free_gb, load1 FROM heartbeat_hourly WHERE device_id = ? ORDER BY hour").bind(device).all()).results;

describe("v3.54 heartbeat_hourly rollup", () => {
  it("rolls an hour of beats into one row (avg, min disk, null stays null), reruns without duplicates, prunes rows past 7 days", async () => {
    const d = (await makeDevice("hub")).id;
    const beat = (at: number, cpu: number, disk: number) => env.DB.prepare(
      "INSERT INTO heartbeats (device_id, at, running_jobs, disk_free_gb, cpu_pct, load1) VALUES (?, ?, '0', ?, ?, 1)",
    ).bind(d, iso(at), disk, cpu);
    await env.DB.batch([
      beat(H0 + 5 * M, 10, 50), beat(H0 + 20 * M, 20, 40), beat(H0 + 40 * M, 30, 45),
      env.DB.prepare("INSERT INTO heartbeat_hourly (device_id, hour, cpu_pct) VALUES (?, ?, 1)").bind(d, iso(H0 - 8 * D)),
      env.DB.prepare("INSERT INTO heartbeat_hourly (device_id, hour, cpu_pct) VALUES (?, ?, 2)").bind(d, iso(H0 - 6 * D)),
    ]);
    const hour = { hour: iso(H0), cpu_pct: 20, mem_pct: null, swap_pct: null, disk_free_gb: 40, load1: 1 };
    const kept = { hour: iso(H0 - 6 * D), cpu_pct: 2, mem_pct: null, swap_pct: null, disk_free_gb: null, load1: null };

    await tick(H0 + 45 * M);
    expect((await rows(d)).slice(1)).toEqual([kept, hour]);

    await tick(H0 + H); // the next hour's first rollup recomputes the previous hour, and the hourly prune runs
    expect(await rows(d)).toEqual([kept, hour]);
  });
});
