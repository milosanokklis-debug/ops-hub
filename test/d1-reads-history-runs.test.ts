import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { countingDb } from "../src/d1-budget";
import worker from "../src/index";
import { deviceReq, makeDevice, type TestDevice } from "./helpers";

const AT = "2026-02-01T00:00:00.000Z";
let dev: TestDevice;

/** A device call against a counting DB: the JSON body, every row D1 read for it and every SQL text prepared. */
async function measured(method: string, path: string, body?: unknown): Promise<{ rows: number; body: unknown; sqls: string[] }> {
  const req = await deviceReq(dev, method, path, body);
  const spy = vi.spyOn(env.DB, "prepare");
  try {
    const { db, counter } = countingDb(env.DB);
    const ctx = createExecutionContext();
    const res = await worker.fetch(req, { ...env, DB: db }, ctx);
    await waitOnExecutionContext(ctx);
    expect(res.status).toBe(200);
    return { rows: counter.rows_read, body: await res.json(), sqls: spy.mock.calls.map(([sql]) => sql) };
  } finally {
    spy.mockRestore();
  }
}

const series = (n: number) => `WITH RECURSIVE s(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM s WHERE i < ${n})`;

describe("d0227580: GET /jobs/history reads only its done jobs' events and runs", () => {
  beforeAll(async () => {
    dev = await makeDevice("personal");
    await env.DB.batch([
      env.DB.prepare(`${series(5)} INSERT INTO jobs (id, lane, repo, path, title, prompt, idempotency_key, state, created_at, updated_at, flow)
        SELECT 'hr-' || i, 'personal', 'o/hr', '.', 'Job ' || i, 'p', 'hr-idem-' || i, 'done', ?1, ?1, 'v3' FROM s`).bind(AT),
      ...[["job.claimed", "01", '{"state":"building"}'], ["job.rejected", "02", "{}"], ["job.done", "03", "{}"]].map(([type, hour, data]) =>
        env.DB.prepare(`${series(5)} INSERT INTO events (at, actor, type, subject_id, data)
          SELECT '2026-01-01T' || ?2 || ':00:00.000Z', 'x', ?1, 'hr-' || i, ?3 FROM s`).bind(type, hour, data)),
      env.DB.prepare(`${series(5)} INSERT INTO agent_runs (device_id, lane, run_key, role, job_id, started_at, duration_ms, updated_at)
        SELECT ?1, 'personal', 'hr-' || i, 'builder', 'hr-' || i, ?2, 600000, ?2 FROM s`).bind(dev.id, AT),
    ]);
  });

  it("reads the same rows after other jobs gain events and builder runs, through the per-job indexes", async () => {
    const before = await measured("GET", "/jobs/history?repo=o/hr");
    await env.DB.batch([
      ...["job.done", "job.claimed"].map((type) => env.DB.prepare(`${series(500)} INSERT INTO events (at, actor, type, subject_id, data)
        SELECT ?2, 'x', ?1, 'hr-other-' || i, '{"state":"building"}' FROM s`).bind(type, AT)),
      env.DB.prepare(`${series(500)} INSERT INTO agent_runs (device_id, lane, run_key, role, job_id, started_at, duration_ms, updated_at)
        SELECT ?1, 'personal', 'hr-other-' || i, 'builder', 'hr-other-' || i, ?2, 1000, ?2 FROM s`).bind(dev.id, AT),
    ]);
    const after = await measured("GET", "/jobs/history?repo=o/hr");
    console.log(`history rows read: ${before.rows} -> ${after.rows}`);
    expect(before.body).toHaveLength(5);
    expect((before.body as unknown[])[0]).toMatchObject({ builder_minutes: 10, wall_minutes: 120, rejects: 1, retries: 0 });
    expect(after.body).toEqual(before.body);

    const sql = after.sqls.find((s) => s.includes("wall_minutes"))!;
    const plan = await env.DB.prepare(`EXPLAIN QUERY PLAN ${sql}`).bind("personal", "o/hr", 50).all<{ detail: string }>();
    const details = plan.results.map((r) => r.detail).join("\n");
    console.log(details);
    expect(Math.abs(after.rows - before.rows)).toBeLessThanOrEqual(5);
    expect(details).not.toMatch(/events_type_at|agent_runs_role_agent/);
  });
});

describe("d0227580: POST /runs reads back only its own run", () => {
  it("reads the same rows after 2,000 other runs, seeking UNIQUE(device_id, run_key)", async () => {
    dev = await makeDevice("personal");
    const started = new Date().toISOString();
    const post = () => measured("POST", "/runs", { run_key: "mine", role: "builder", started_at: started });
    await post();
    const before = await post();
    await env.DB.prepare(`${series(2000)} INSERT INTO agent_runs (device_id, lane, run_key, role, started_at, updated_at)
      SELECT ?1, 'personal', 'other-' || i, 'builder', ?2, ?2 FROM s`).bind(dev.id, AT).run();
    const after = await post();
    console.log(`run post rows read: ${before.rows} -> ${after.rows}`);
    // Each post stamps updated_at with its own time.
    const row = ({ body }: { body: unknown }) => ({ ...(body as object), updated_at: null });
    expect(row(before)).toMatchObject({ run_key: "mine", device_id: dev.id });
    expect(row(after)).toEqual(row(before));

    const sql = after.sqls.find((s) => s.includes("AS running"))!;
    const plan = await env.DB.prepare(`EXPLAIN QUERY PLAN ${sql}`).bind(AT, null, null, dev.id, "mine", 0, 50).all<{ detail: string }>();
    const details = plan.results.map((r) => r.detail).join("\n");
    console.log(details);
    expect(Math.abs(after.rows - before.rows)).toBeLessThanOrEqual(5);
    expect(details).toContain("sqlite_autoindex_agent_runs_1 (device_id=? AND run_key=?)");
  });
});
