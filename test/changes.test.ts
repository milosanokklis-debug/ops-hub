import { env } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import { deviceCall, makeDevice, personCall, type TestDevice } from "./helpers";
import { tick } from "./loop-helpers";

type Changes = { seq: number; changed: boolean };
const changes = async (d: TestDevice, since: number) => {
  const r = await deviceCall(d, "GET", `/changes?since=${since}`);
  expect(r.status).toBe(200);
  return (await r.json()) as Changes;
};
const jobBody = (lane: string) => ({ lane, repo: "owner/changes", path: `src/c-${crypto.randomUUID()}`, title: "Change", prompt: "p", idempotency_key: `ch-${crypto.randomUUID()}`, flow: "v3" });

describe("v3.43 change stamp and GET /changes", () => {
  it("a job POST bumps the stamp; a heartbeat, a run and a usage-windows post do not", async () => {
    const d = await makeDevice("work");
    const { seq: s0 } = await changes(d, -1);
    expect(await changes(d, s0)).toEqual({ seq: s0, changed: false });

    expect((await deviceCall(d, "POST", "/jobs", jobBody("work"))).status).toBeLessThan(300);
    const after = await changes(d, s0);
    expect(after.changed).toBe(true);
    expect(after.seq).toBeGreaterThan(s0);

    expect((await deviceCall(d, "POST", "/heartbeat", { running_jobs: 0, disk_free_gb: 50 })).status).toBe(200);
    const at = new Date().toISOString();
    expect((await deviceCall(d, "POST", "/runs", { run_key: `r-${crypto.randomUUID()}`, role: "builder", started_at: at })).status).toBeLessThan(300);
    const windows = { five_hour: { pct: 1, resets_at: 1_796_000_000, status: "allowed" } };
    expect((await deviceCall(d, "PUT", "/usage/windows", { windows, source: "stream", observed_at: at })).status).toBe(200);
    expect(await changes(d, after.seq)).toEqual({ seq: after.seq, changed: false });
  });

  it("answers a person, and 422 for a since that is not an integer", async () => {
    const r = await personCall("GET", "/changes?since=0");
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual(expect.objectContaining({ seq: expect.any(Number), changed: expect.any(Boolean) }));
    expect((await personCall("GET", "/changes?since=abc")).status).toBe(422);
  });

  it("a tick that expires a lease bumps the stamp; an idle tick does not", async () => {
    const d = await makeDevice("work");
    const job = (await (await deviceCall(d, "POST", "/jobs", jobBody("work"))).json()) as { id: string };
    const { seq } = await changes(d, -1);
    const now = Date.now();
    await tick(now);
    expect((await changes(d, seq)).changed).toBe(false);
    await env.DB.prepare("UPDATE jobs SET state = 'claimed', lease_expires_at = ?, claimed_by = 'dev-x' WHERE id = ?").bind(new Date(now - 1000).toISOString(), job.id).run();
    await tick(now + 60_000);
    expect((await changes(d, seq)).changed).toBe(true);
  });

  it("reads one kv row through its primary key", async () => {
    const d = await makeDevice("work");
    const spy = vi.spyOn(env.DB, "prepare");
    try {
      await changes(d, 0);
      const sql = spy.mock.calls.map(([q]) => q).find((q) => q.includes("kv"))!;
      expect(sql).toBeDefined();
      const { results } = await env.DB.prepare(`EXPLAIN QUERY PLAN ${sql}`).all<{ detail: string }>();
      expect(results.map((r) => r.detail).join("\n")).toMatch(/^SEARCH kv USING INDEX sqlite_autoindex_kv_1 \(key=\?\)$/);
    } finally {
      spy.mockRestore();
    }
  });
});
