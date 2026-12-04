import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { deviceCall, makeDevice } from "./helpers";
import { pruneHistory } from "../src/prune";

const hb = (body: unknown, d: Awaited<ReturnType<typeof makeDevice>>) => deviceCall(d, "POST", "/heartbeat", body);
const NOW = Date.parse("2026-11-10T12:02:30.000Z");
const iso = (ms: number) => new Date(ms).toISOString();

describe("v3.40 heartbeat metrics, units and timers", () => {
  it("stores metrics, units and timers; metrics.disk_free_gb fills in for the top-level one", async () => {
    const d = await makeDevice("hub");
    const r = await hb({
      running_jobs: 0, metrics: { cpu_pct: 12.5, mem_pct: 40, swap_pct: 0, disk_free_gb: 80, load1: 0.7 },
      units: { "ops-listener.service": "active" }, timers: { sweep: "2026-11-10T11:00:00Z", clean: "2026-11-10T03:00:00+01:00" },
    }, d);
    expect(r.status).toBe(200);
    const row = await env.DB.prepare("SELECT cpu_pct, mem_pct, swap_pct, disk_free_gb, load1, units, timers FROM heartbeats WHERE device_id = ?").bind(d.id).first();
    expect(row).toEqual({ cpu_pct: 12.5, mem_pct: 40, swap_pct: 0, disk_free_gb: 80, load1: 0.7,
      units: JSON.stringify({ "ops-listener.service": "active" }), timers: JSON.stringify({ sweep: "2026-11-10T11:00:00.000Z", clean: "2026-11-10T02:00:00.000Z" }) });
    expect((await hb({ running_jobs: 0, disk_free_gb: 5 }, d)).status).toBe(200);
  });

  it("rejects bad metrics, units and timers", async () => {
    const d = await makeDevice("work");
    const ok = { running_jobs: 0, disk_free_gb: 1 };
    const bad: unknown[] = [
      { running_jobs: 0 }, { running_jobs: 0, metrics: { cpu_pct: 1 } },
      { ...ok, metrics: { swap_pct: 120 } }, { ...ok, metrics: { cpu_pct: -1 } }, { ...ok, metrics: { load1: -0.1 } }, { ...ok, metrics: { gpu_pct: 1 } },
      { ...ok, metrics: { mem_pct: "5" } }, { ...ok, metrics: [] }, { ...ok, metrics: { disk_free_gb: -1 } },
      { ...ok, units: { a: "x".repeat(33) } }, { ...ok, units: { ["u".repeat(101)]: "active" } }, { ...ok, units: { a: 1 } }, { ...ok, units: [] },
      { ...ok, units: Object.fromEntries(Array.from({ length: 51 }, (_, i) => [`u${i}`, "active"])) },
      { ...ok, timers: { backup: "2026-11-10T11:00:00Z" } }, { ...ok, timers: { sweep: "yesterday" } },
    ];
    for (const b of bad) expect((await hb(b, d)).status, JSON.stringify(b)).toBe(422);
  });

  it("pruneHistory keeps one heartbeat per 5 minutes past 10 minutes, all newer ones, and each device's latest past 7 days", async () => {
    const d = await makeDevice("hub");
    const old = await makeDevice("work");
    const ins = (dev: string, ms: number) => env.DB.prepare("INSERT INTO heartbeats (device_id, at, running_jobs, disk_free_gb, cpu_pct) VALUES (?, ?, '0', 1, 5)").bind(dev, iso(ms));
    // Every minute for 20 minutes, from 11:43 to 12:02.
    const times = Array.from({ length: 20 }, (_, i) => NOW - 30_000 - (19 - i) * 60_000);
    await env.DB.batch([...times.map((t) => ins(d.id, t)), ins(d.id, NOW - 8 * 86_400_000), ins(old.id, NOW - 9 * 86_400_000), ins(old.id, NOW - 8 * 86_400_000)]);

    await pruneHistory(env.DB, NOW);

    const left = (await env.DB.prepare("SELECT at FROM heartbeats WHERE device_id = ? ORDER BY at").bind(d.id).all<{ at: string }>()).results.map((r) => r.at);
    const recent = times.filter((t) => t >= NOW - 10 * 60_000).map(iso);
    const older = left.filter((a) => Date.parse(a) < NOW - 10 * 60_000);
    // Older than 10 minutes: 11:43..11:52 fall in buckets 11:40, 11:45, 11:50; the newest of each bucket stays, and in
    // 11:50 that is 11:54, a recent row.
    expect(older).toEqual(["2026-11-10T11:44:00.000Z", "2026-11-10T11:49:00.000Z"]);
    expect(left.slice(older.length)).toEqual(recent);
    expect((await env.DB.prepare("SELECT at FROM heartbeats WHERE device_id = ?").bind(old.id).all()).results).toEqual([{ at: iso(NOW - 8 * 86_400_000) }]);
  });
});
