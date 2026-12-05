import { env } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import { pruneHistory } from "../src/prune";
import { makeDevice } from "./helpers";
import { tick } from "./loop-helpers";

const H = 3_600_000;
const D = 24 * H;
const iso = (ms: number) => new Date(ms).toISOString();

async function event(type: string, at: number): Promise<number> {
  const r = await env.DB.prepare("INSERT INTO events (at, actor, type, subject_id, data) VALUES (?, 'hub', ?, 'prune-test', '{}') RETURNING id")
    .bind(iso(at), type).first<{ id: number }>();
  return r!.id;
}
async function heartbeat(device: string, at: number): Promise<number> {
  const r = await env.DB.prepare("INSERT INTO heartbeats (device_id, at, running_jobs, disk_free_gb) VALUES (?, ?, '0', NULL) RETURNING id")
    .bind(device, iso(at)).first<{ id: number }>();
  return r!.id;
}
const exists = async (table: string, id: number) => !!(await env.DB.prepare(`SELECT 1 FROM ${table} WHERE id = ?`).bind(id).first());

describe("hourly prune of renew events and heartbeats", () => {
  it("AC-4.1 renew events and heartbeats over 7 days old go; other events and each device's latest heartbeat stay", async () => {
    const now = Math.floor(Date.now() / H) * H;
    const oldRenew = await event("job.renewed", now - 8 * D);
    const newRenew = await event("job.renewed", now - 6 * D);
    const oldCreated = await event("job.created", now - 30 * D);
    const quiet = (await makeDevice("work")).id;
    const q1 = await heartbeat(quiet, now - 11 * D);
    const q2 = await heartbeat(quiet, now - 10 * D);
    const busy = (await makeDevice("work")).id;
    const b1 = await heartbeat(busy, now - 9 * D);
    const b2 = await heartbeat(busy, now - H);

    await tick(now + 30 * 60_000);
    expect(await exists("events", oldRenew)).toBe(true);

    await tick(now);
    expect(await exists("events", oldRenew)).toBe(false);
    expect(await exists("events", newRenew)).toBe(true);
    expect(await exists("events", oldCreated)).toBe(true);
    expect([await exists("heartbeats", q1), await exists("heartbeats", q2)]).toEqual([false, true]);
    expect([await exists("heartbeats", b1), await exists("heartbeats", b2)]).toEqual([false, true]);
  });

  it("one prune run deletes at most 500 heartbeats per device and a few runs drain the rest", async () => {
    const now = Math.floor(Date.now() / H) * H;
    const dev = (await makeDevice("work")).id;
    const rows = Array.from({ length: 1200 }, (_, i) => `('${dev}', '${iso(now - 9 * D + i * 60_000)}', '0')`);
    await env.DB.prepare(`INSERT INTO heartbeats (device_id, at, running_jobs) VALUES ${rows.join(",")}`).run();
    const count = async () => (await env.DB.prepare("SELECT count(*) AS n FROM heartbeats WHERE device_id = ?").bind(dev).first<{ n: number }>())!.n;
    const spy = vi.spyOn(env.DB, "batch");
    await pruneHistory(env.DB, now);
    const per = (await Promise.all(spy.mock.results.map((r) => r.value as Promise<D1Result[]>))).flat();
    spy.mockRestore();
    expect(Math.max(...per.map((r) => r.meta.changes))).toBeLessThanOrEqual(500);
    expect(await count()).toBe(1);
  });

  it("AC-4.2 the database still refuses every other event delete", async () => {
    const now = Date.now();
    const youngRenew = await event("job.renewed", now - 6 * D);
    const oldCreated = await event("job.created", now - 30 * D);
    for (const id of [youngRenew, oldCreated])
      await expect(env.DB.prepare("DELETE FROM events WHERE id = ?").bind(id).run()).rejects.toThrow(/append-only/);
    const oldRenew = await event("job.renewed", now - 8 * D);
    await env.DB.prepare("DELETE FROM events WHERE id = ?").bind(oldRenew).run();
    expect(await exists("events", oldRenew)).toBe(false);
    expect(await exists("events", youngRenew)).toBe(true);
  });
});
