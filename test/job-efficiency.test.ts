import { applyD1Migrations, env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { processDeliveries } from "../src/github";
import { deviceCall, makeDevice, type TestDevice } from "./helpers";

interface Item { id: string; state?: string; waiting_minutes?: number | null; builder_minutes: number | null; retries: number; ci_runs?: number | null; cost_usd?: number | null; tokens?: number | null; [k: string]: unknown }

let dev: TestDevice;
const ids = { measured: "", pruned: "", running: "", work: "" };
const UPDATED = "2026-03-01T00:00:00.000Z";

async function job(lane: string, state: string, related = "[]"): Promise<string> {
  const id = crypto.randomUUID();
  await env.DB.prepare(
    `INSERT INTO jobs (id, lane, repo, path, title, prompt, idempotency_key, state, attempts, created_at, updated_at, flow, agent, related_repos)
     VALUES (?1, ?2, 'o/eff', '.', 't', 'p', ?1, ?3, 0, '2026-01-01T00:00:00.000Z', ?4, 'v3', 'ops-builder', ?5)`,
  ).bind(id, lane, state, UPDATED, related).run();
  return id;
}
const event = (id: string, type: string, at: string, data = "{}") =>
  env.DB.prepare("INSERT INTO events (at, actor, type, subject_id, data) VALUES (?, 'x', ?, ?, ?)").bind(at, type, id, data).run();
const run = (id: string, role: string, ms: number | null, cost: number | null, tokens: number | null) =>
  env.DB.prepare(
    `INSERT INTO agent_runs (device_id, lane, run_key, role, job_id, started_at, duration_ms, cost_usd, input_tokens, output_tokens, cache_read_tokens, updated_at)
     VALUES (?, 'personal', ?, ?, ?, '2026-02-01T00:00:00.000Z', ?, ?, ?, ?, ?, '2026-02-01T00:00:00.000Z')`,
  ).bind(dev.id, crypto.randomUUID(), role, id, ms, cost, tokens, tokens, tokens).run();

/** A workflow_run delivery, processed as the hub's timer does. */
async function ciRun(branch: string, repo = "o/eff", action = "completed", conclusion = "success"): Promise<void> {
  const payload = { action, repository: { full_name: repo, default_branch: "main" }, workflow_run: { name: "CI", head_branch: branch, conclusion } };
  await env.DB.prepare("INSERT INTO webhook_deliveries (id, event, payload, received_at) VALUES (?, 'workflow_run', ?, ?)")
    .bind(crypto.randomUUID(), JSON.stringify(payload), new Date().toISOString()).run();
  await processDeliveries(env, Date.now());
}
const ciRuns = (id: string) => env.DB.prepare("SELECT ci_runs FROM jobs WHERE id = ?").bind(id).first("ci_runs");

const history = async (q: string, d = dev): Promise<Item[]> => {
  const r = await deviceCall(d, "GET", `/jobs/history${q}`);
  expect(r.status, q).toBe(200);
  return (await r.json()) as Item[];
};

beforeAll(async () => {
  dev = await makeDevice("personal");
  ids.measured = await job("personal", "done", '["o/Side"]');
  ids.pruned = await job("personal", "done");
  ids.running = await job("personal", "building");
  ids.work = await job("work", "done");
  await event(ids.measured, "job.claimed", "2026-01-01T00:20:00.000Z", '{"state":"qualifying"}');
  await event(ids.measured, "job.claimed", "2026-01-01T01:30:00.000Z", '{"state":"building"}');
  await event(ids.measured, "job.failed", "2026-01-01T01:40:00.000Z");
  await event(ids.measured, "job.claimed", "2026-01-01T01:45:00.000Z", '{"state":"building"}');
  await event(ids.measured, "job.done", "2026-01-01T03:30:00.000Z");
  await run(ids.measured, "builder", 600_000, 1.25, 100);
  await run(ids.measured, "builder", 1_200_000, 2, 200);
  await run(ids.measured, "qualifier", 300_000, 0.5, 10);
  await run(ids.measured, "steven", null, null, null);
  await run(ids.running, "builder", null, 0.75, 5);
  await run(ids.pruned, "steven", null, null, null);
});

describe("GET /jobs/history?detail=1 and ?job=<id> (v3.114)", () => {
  it("counts the completed CI runs on the job's branch in the job's repos, without touching updated_at", async () => {
    await ciRun(`ops/${ids.measured}`);
    await ciRun(`ops/${ids.measured}`, "O/side");
    expect(await ciRuns(ids.measured)).toBe(2);
    await ciRun(`ops/${ids.measured}`, "o/other");
    await ciRun(`ops/${ids.measured}`, "o/eff", "requested");
    await ciRun(`ops/${ids.measured}-2`);
    await ciRun("main");
    await ciRun(`ops/${ids.measured}`, "o/eff", "completed", "skipped"); // a push to a draft PR
    expect(await ciRuns(ids.measured)).toBe(2);
    expect(await ciRuns(ids.pruned)).toBe(0);
    expect(await env.DB.prepare("SELECT updated_at FROM jobs WHERE id = ?").bind(ids.measured).first("updated_at")).toBe(UPDATED);
  });

  it("detail=1 adds waiting, CI runs, cost and tokens over all the job's runs", async () => {
    const got = await history("?detail=1");
    expect(got.find((j) => j.id === ids.measured)).toMatchObject({
      waiting_minutes: 90, builder_minutes: 30, wall_minutes: 120, retries: 1, ci_runs: 2, cost_usd: 3.75, tokens: 930,
    });
    expect(got.find((j) => j.id === ids.pruned)).toMatchObject({ waiting_minutes: null, builder_minutes: null, ci_runs: 0, cost_usd: null, tokens: null });
    expect(got.map((j) => j.id)).not.toContain(ids.running);
    expect(got.map((j) => j.id)).not.toContain(ids.work);
  });

  it("job=<id> returns that one job in any state, only within the caller's lane", async () => {
    expect(await history(`?job=${ids.running}`)).toMatchObject([{ id: ids.running, waiting_minutes: null, wall_minutes: null, ci_runs: 0, cost_usd: 0.75, tokens: 15 }]);
    expect((await history(`?job=${ids.measured}`)).map((j) => j.tokens)).toEqual([930]);
    expect(await history(`?job=${ids.work}`)).toEqual([]);
    expect((await history(`?job=${ids.work}`, await makeDevice("work"))).map((j) => j.id)).toEqual([ids.work]);
  });

  it("without the parameters the answer has no new field; bad values are 422", async () => {
    const plain = (await history("")).find((j) => j.id === ids.measured)!;
    for (const k of ["waiting_minutes", "ci_runs", "cost_usd", "tokens"]) expect(plain, k).not.toHaveProperty(k);
    for (const q of ["?detail=0", "?detail=x", "?job="]) expect((await deviceCall(dev, "GET", `/jobs/history${q}`)).status, q).toBe(422);
  });
});

describe("jobs.ci_runs migration", () => {
  it("a job from before it has no count and never gets one; a later job starts at 0", async () => {
    const db = env.MIG_DB;
    const at = env.TEST_MIGRATIONS.findIndex((m) => m.name.endsWith("_job_ci_runs.sql"));
    expect(at).toBeGreaterThan(0);
    const insert = (id: string) => db.prepare(
      `INSERT INTO jobs (id, lane, repo, path, title, prompt, idempotency_key, state, attempts, created_at, updated_at, flow)
       VALUES (?1, 'work', 'o/r', '.', 't', 'p', ?1, 'done', 0, ?2, ?2, 'v3')`).bind(id, UPDATED).run();
    await applyD1Migrations(db, env.TEST_MIGRATIONS.slice(0, at));
    await insert("before");
    await applyD1Migrations(db, env.TEST_MIGRATIONS);
    await insert("after");
    const { results } = await db.prepare("SELECT id, ci_runs FROM jobs ORDER BY id").all();
    expect(results).toEqual([{ id: "after", ci_runs: 0 }, { id: "before", ci_runs: null }]);
  });
});
