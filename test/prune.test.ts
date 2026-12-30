import { env } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import { countingDb } from "../src/d1-budget";
import { pruneHistory } from "../src/prune";
import { pruneRuns } from "../src/routes/runs";
import { STAMP_LAST_SEEN } from "./budget-seed";
import { deviceCall, makeDevice } from "./helpers";
import { tick } from "./loop-helpers";

const H = 3_600_000;
const D = 24 * H;
const iso = (ms: number) => new Date(ms).toISOString();

async function event(type: string, at: number): Promise<number> {
  const r = await env.DB.prepare("INSERT INTO events (at, actor, type, subject_id, data) VALUES (?, 'hub', ?, 'prune-test', '{}') RETURNING id")
    .bind(iso(at), type).first<{ id: number }>();
  return r!.id;
}
/** A heartbeat as POST /heartbeat stores it: the row plus the device's last_seen_at. */
async function heartbeat(device: string, at: number): Promise<number> {
  const [r] = await env.DB.batch([
    env.DB.prepare("INSERT INTO heartbeats (device_id, at, running_jobs, disk_free_gb) VALUES (?, ?, '0', NULL) RETURNING id").bind(device, iso(at)),
    env.DB.prepare("UPDATE devices SET last_seen_at = max(COALESCE(last_seen_at, ''), ?2) WHERE id = ?1").bind(device, iso(at)),
  ]);
  return (r.results[0] as { id: number }).id;
}
const exists = async (table: string, id: number) => !!(await env.DB.prepare(`SELECT 1 FROM ${table} WHERE id = ?`).bind(id).first());

describe("v3.120: runs too old to store", () => {
  it("a new run is refused from 2 hours before the cleanup would take it", async () => {
    const dev = await makeDevice("work");
    const post = async (run_key: string, age: number) => (await deviceCall(dev, "POST", "/runs", { run_key, role: "builder", started_at: iso(Date.now() - age) })).status;
    expect(await post("young", 30 * D - 3 * H)).toBe(200);
    expect(await post("old", 30 * D - H)).toBe(410);
  });
});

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
    await env.DB.prepare(STAMP_LAST_SEEN).run();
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

describe("prune closes stale open runs", () => {
  it("AC-2 open runs of a done or cancelled job, or with a stale row and heartbeat, end as unknown; a building job's run stays open", async () => {
    const now = Date.now();
    const job = async (state: string, note: string | null = null) => {
      const id = crypto.randomUUID();
      await env.DB.prepare(`INSERT INTO jobs (id, lane, repo, path, title, prompt, idempotency_key, state, note, attempts, created_at, updated_at, flow)
        VALUES (?, 'work', 'o/r', '.', 't', 'p', ?, ?, ?, 0, ?, ?, 'v3')`).bind(id, id, state, note, iso(now - H), iso(now - H)).run();
      return id;
    };
    const fresh = (await makeDevice("work")).id;
    await heartbeat(fresh, now - 60_000);
    const quiet = (await makeDevice("work")).id;
    await heartbeat(quiet, now - H);
    const run = async (device: string, key: string, jobId: string | null, updatedMs: number) => {
      await env.DB.prepare(`INSERT INTO agent_runs (device_id, lane, run_key, role, agent, job_id, started_at, updated_at)
        VALUES (?, 'work', ?, 'auditor', 'agent-improver', ?, ?, ?)`).bind(device, key, jobId, iso(now - 2 * H), iso(updatedMs)).run();
    };
    await run(fresh, "done", await job("done"), now - 60_000);
    await run(fresh, "cancelled", await job("failed", "cancelled by owner"), now - 60_000);
    await run(quiet, "stale", null, now - H);
    await run(fresh, "building", await job("building"), now - H);
    await run(fresh, "nojob", null, now - H);

    await pruneRuns(env.DB, now);
    const { results } = await env.DB.prepare("SELECT run_key, ended_at, outcome FROM agent_runs WHERE device_id IN (?, ?) ORDER BY run_key")
      .bind(fresh, quiet).all<{ run_key: string; ended_at: string | null; outcome: string | null }>();
    expect(results).toEqual([
      { run_key: "building", ended_at: null, outcome: null },
      { run_key: "cancelled", ended_at: iso(now), outcome: "unknown" },
      { run_key: "done", ended_at: iso(now), outcome: "unknown" },
      { run_key: "nojob", ended_at: null, outcome: null },
      { run_key: "stale", ended_at: iso(now), outcome: "unknown" },
    ]);
  });
});

describe("a669afb0: set-based heartbeat prune", () => {
  it("3 devices keep the same heartbeats (the newer than 7 days and each device's latest) and the prune runs one heartbeats DELETE a round", async () => {
    const now = Math.floor(Date.now() / H) * H;
    const devs = [(await makeDevice("work")).id, (await makeDevice("work")).id, (await makeDevice("work")).id];
    const keep: number[] = [];
    let old = 0;
    for (const [k, dev] of devs.entries()) {
      const rows = Array.from({ length: 100 }, (_, i) => `('${dev}', '${iso(now - 9 * D + i * 60_000)}', '0')`);
      await env.DB.prepare(`INSERT INTO heartbeats (device_id, at, running_jobs) VALUES ${rows.join(",")}`).run();
      old += rows.length;
      // The third device went quiet 8 days ago: only its latest old heartbeat stays.
      if (k === 2) keep.push(await heartbeat(dev, now - 8 * D));
      else for (let i = 0; i < 3; i++) keep.push(await heartbeat(dev, now - i * H));
    }
    const { db, counter } = countingDb(env.DB);
    const spy = vi.spyOn(db, "batch");
    const prep = vi.spyOn(env.DB, "prepare");
    await pruneHistory(db, now);
    const rounds = spy.mock.calls.length;
    const deletes = prep.mock.calls.filter(([sql]) => /DELETE FROM heartbeats/.test(sql)).length;
    spy.mockRestore();
    prep.mockRestore();
    const left = (await env.DB.prepare(`SELECT id FROM heartbeats WHERE device_id IN (?, ?, ?) ORDER BY id`).bind(...devs).all<{ id: number }>()).results;
    expect(left.map((r) => r.id)).toEqual(keep);
    expect(rounds).toBeLessThanOrEqual(3);
    // Set-based: one heartbeats DELETE a round, however many devices (before: one per device a round).
    expect(deletes).toBe(rounds);
    // D1 reads about 4 rows per row a bounded (LIMIT) delete removes: the id list, the row and its index entry.
    expect(counter.rows_read, `deleted ${old}`).toBeLessThan(4 * old + 50);
  });

  it("a large backlog is pruned in at most 3 rounds of at most 500 rows a statement", async () => {
    const now = Math.floor(Date.now() / H) * H;
    const dev = (await makeDevice("work")).id;
    const rows = Array.from({ length: 2500 }, (_, i) => `('${dev}', '${iso(now - 20 * D + i * 60_000)}', '0')`);
    for (let i = 0; i < rows.length; i += 500) await env.DB.prepare(`INSERT INTO heartbeats (device_id, at, running_jobs) VALUES ${rows.slice(i, i + 500).join(",")}`).run();
    await heartbeat(dev, now - H);
    const spy = vi.spyOn(env.DB, "batch");
    await pruneHistory(env.DB, now);
    const res = (await Promise.all(spy.mock.results.map((r) => r.value as Promise<D1Result[]>))).flat();
    spy.mockRestore();
    expect(spy.mock.calls.length).toBeLessThanOrEqual(3);
    expect(Math.max(...res.map((r) => r.meta.changes))).toBeLessThanOrEqual(500);
    const n = (await env.DB.prepare("SELECT count(*) AS n FROM heartbeats WHERE device_id = ?").bind(dev).first<{ n: number }>())!.n;
    expect(n).toBe(2501 - 1500);
  });
});
