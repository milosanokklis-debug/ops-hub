import { env } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import { countingDb } from "../src/d1-budget";
import { processDeliveries } from "../src/github";
import { expireLeases } from "../src/lease";
import { deviceCall, makeDevice } from "./helpers";

const M = 60_000;
const iso = (ms: number) => new Date(ms).toISOString();

async function job(id: string, lane: string, state: string, createdMs: number, o: { note?: string; lease?: number } = {}) {
  await env.DB.prepare(
    `INSERT INTO jobs (id, lane, repo, path, title, prompt, idempotency_key, state, note, attempts, created_at, updated_at, flow, lease_expires_at)
     VALUES (?1, ?2, 'o/r', '.', ?1, 'p', ?1, ?3, ?4, 0, ?5, ?5, 'v3', ?6)`,
  ).bind(id, lane, state, o.note ?? null, iso(createdMs), o.lease === undefined ? null : iso(o.lease)).run();
}

/** The SQL `run` prepares and each one's query plan. */
async function plans(run: () => Promise<unknown>): Promise<{ sql: string; plan: string[] }[]> {
  const spy = vi.spyOn(env.DB, "prepare");
  let sqls: Set<string>;
  try {
    await run();
    sqls = new Set(spy.mock.calls.map(([s]) => s));
  } finally {
    spy.mockRestore();
  }
  const out = [];
  for (const sql of sqls) {
    const n = Math.max(0, ...[...sql.matchAll(/\?(\d*)/g)].map((m, i) => (m[1] ? Number(m[1]) : i + 1)));
    const plan = (await env.DB.prepare(`EXPLAIN QUERY PLAN ${sql}`).bind(...Array(n).fill(null)).all<{ detail: string }>()).results.map((r) => r.detail);
    out.push({ sql, plan });
  }
  return out;
}

describe("a669afb0: polling queries search an index, never scan jobs", () => {
  it("GET /jobs?state=draft (and cancelled, failed) lists the same jobs through jobs_lane_state_created", async () => {
    const t = Date.now() - 600 * M;
    const d = await makeDevice("work");
    await job("sc-d2", "work", "draft", t + 2 * M);
    await job("sc-d1", "work", "draft", t + M);
    await job("sc-dp", "personal", "draft", t);
    await job("sc-c", "work", "failed", t + 3 * M, { note: "cancelled by owner" });
    await job("sc-f", "work", "failed", t + 4 * M, { note: "boom" });
    for (let i = 0; i < 30; i++) await job(`sc-done-${i}`, "work", "done", t - i * M);
    const ids = async (state: string) =>
      ((await (await deviceCall(d, "GET", `/jobs?state=${state}`)).json()) as { id: string; state: string }[]).filter((j) => j.id.startsWith("sc-")).map((j) => `${j.id}:${j.state}`);
    let got: Record<string, string[]> = {};
    const ps = await plans(async () => {
      got = { draft: await ids("draft"), cancelled: await ids("cancelled"), failed: await ids("failed") };
    });
    expect(got).toEqual({ draft: ["sc-d1:draft", "sc-d2:draft"], cancelled: ["sc-c:cancelled"], failed: ["sc-f:failed"] });
    const list = ps.filter((p) => /FROM jobs WHERE/.test(p.sql) && /ORDER BY created_at, id/.test(p.sql));
    expect(list.length).toBeGreaterThan(0);
    for (const p of list) {
      expect(p.plan.filter((l) => /^SCAN jobs\b/.test(l)), p.sql).toEqual([]);
      expect(p.plan.join("\n"), p.sql).toMatch(/SEARCH jobs USING INDEX jobs_lane_state_created \(lane=\? AND state=\?\)/);
    }
  });

  it("the lease skip check reads only expired leases through jobs_lease, and an expired lease still expires", async () => {
    const now = Date.now();
    for (let i = 0; i < 40; i++) await job(`ls-live-${i}`, "work", "building", now - 60 * M, { lease: now + 10 * M });
    const { db, counter } = countingDb(env.DB);
    expect(await expireLeases(db, now)).toBe(false);
    expect(counter.rows_read, "skip check with 40 live leases").toBeLessThanOrEqual(2);

    await job("ls-old", "work", "building", now - 60 * M, { lease: now - M });
    const ps = await plans(() => expireLeases(env.DB, now));
    const skip = ps.find((p) => /^SELECT 1 FROM jobs\b/.test(p.sql))!;
    expect(skip.plan.join("\n")).toMatch(/SEARCH jobs USING (COVERING )?INDEX jobs_lease \(lease_expires_at/);
    expect(await env.DB.prepare("SELECT state, lease_expires_at FROM jobs WHERE id = 'ls-old'").first()).toEqual({ state: "approved", lease_expires_at: null });
    expect(await env.DB.prepare("SELECT count(*) AS n FROM jobs WHERE id LIKE 'ls-live-%' AND state = 'building'").first("n")).toBe(40);
  });

  it("the hourly link_uses prune seeks an index on at and keeps the uses of the last 8 days", async () => {
    const H = 3_600_000;
    const T = Math.floor(Date.now() / H) * H;
    await env.DB.batch([
      env.DB.prepare("INSERT INTO link_uses (token_hash, at) VALUES ('lu-old', ?), ('lu-new', ?)").bind(iso(T - 9 * 24 * H), iso(T - 24 * H)),
    ]);
    const ps = await plans(() => processDeliveries(env, T));
    const del = ps.find((p) => /DELETE FROM link_uses/.test(p.sql))!;
    expect(del.plan.filter((l) => /^SCAN link_uses\b/.test(l)), del.sql).toEqual([]);
    expect((await env.DB.prepare("SELECT token_hash FROM link_uses WHERE token_hash LIKE 'lu-%'").all()).results).toEqual([{ token_hash: "lu-new" }]);
  });
});
