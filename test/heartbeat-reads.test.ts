import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { pruneHistory } from "../src/prune";
import { STAMP_LAST_SEEN } from "./budget-seed";
import { makeDevice } from "./helpers";

const M = 60_000;
const DAY = 24 * 60 * M;
const DEVICES = 10;
const PER_DEVICE = 5_000;

const now = Date.UTC(2026, 5, 1);
const iso = (ms: number) => new Date(ms).toISOString();

async function reads(stmts: D1PreparedStatement[]): Promise<number> {
  const res = await env.DB.batch(stmts);
  return res.reduce((n, r) => n + (r.meta.rows_read ?? 0), 0);
}

beforeAll(async () => {
  const ids: string[] = [];
  for (let i = 0; i < DEVICES; i++) ids.push((await makeDevice("work")).id);
  for (const id of ids) {
    const stmts: D1PreparedStatement[] = [];
    for (let i = 0; i < PER_DEVICE; i += 500) {
      const rows = Array.from({ length: 500 }, (_, k) => `('${id}', '${iso(now - 12 * DAY + (i + k) * 3 * M)}', '0', 20.0, 50.0)`);
      stmts.push(env.DB.prepare(`INSERT INTO heartbeats (device_id, at, running_jobs, disk_free_gb, swap_pct) VALUES ${rows.join(",")}`));
    }
    await env.DB.batch(stmts);
  }
  await env.DB.prepare(STAMP_LAST_SEEN).run();
}, 60_000);

describe("heartbeat reads stay bounded on 50k heartbeats", () => {
  it("the simulator reports rows_read", async () => {
    expect(await reads([env.DB.prepare("SELECT id FROM heartbeats LIMIT 10")])).toBeGreaterThan(0);
  });

  it("latest-per-device queries read about one heartbeat per device", async () => {
    const queries = [
      `SELECT d.id, h.at FROM devices d LEFT JOIN heartbeats h ON h.id = (SELECT id FROM heartbeats WHERE device_id = d.id ORDER BY at DESC, id DESC LIMIT 1)`,
      `SELECT d.id FROM devices d JOIN heartbeats h ON h.id = (SELECT id FROM heartbeats WHERE device_id = d.id ORDER BY at DESC, id DESC LIMIT 1) WHERE h.swap_pct > 90`,
    ];
    for (const q of queries) expect(await reads([env.DB.prepare(q)])).toBeLessThan(1000);
  });

  it("one prune run reads and deletes a bounded number of rows and keeps each device's latest", async () => {
    const before = (await env.DB.prepare("SELECT count(*) AS n FROM heartbeats").first<{ n: number }>())!.n;
    const spy = vi.spyOn(env.DB, "batch");
    await pruneHistory(env.DB, now);
    const results = (await Promise.all(spy.mock.results.map((r) => r.value as Promise<D1Result[]>))).flat();
    spy.mockRestore();
    const rowsRead = results.reduce((n, r) => n + (r.meta.rows_read ?? 0), 0);
    const after = (await env.DB.prepare("SELECT count(*) AS n FROM heartbeats").first<{ n: number }>())!.n;
    expect(before - after).toBeGreaterThan(0);
    expect(Math.max(...results.map((r) => r.meta.changes))).toBeLessThanOrEqual(500);
    expect(rowsRead).toBeLessThan(5 * (before - after) + 1000);
    const latest = await env.DB.prepare("SELECT count(DISTINCT device_id) AS n FROM heartbeats").first<{ n: number }>();
    expect(latest!.n).toBe(DEVICES);
  });
});
