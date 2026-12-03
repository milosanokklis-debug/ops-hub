import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { deviceCall, makeDevice, personCall, type TestDevice } from "./helpers";

interface Item { id: string; repo: string; title: string; agent: string | null; tier: string | null; mode: string | null; steps: number | null; builder_minutes: number | null; wall_minutes: number | null; rejects: number; retries: number; estimate: unknown; project_role: string | null }

const EST = { bucket: "L", reason: "like y", basis_job_ids: ["y"], low_confidence: true };
let dev: TestDevice;
const ids = { old: "", recent: "", work: "", open: "" };

async function job(lane: string, repo: string, state: string, updated: string, extra: { estimate?: unknown; project_role?: string } = {}): Promise<string> {
  const id = crypto.randomUUID();
  await env.DB.prepare(
    `INSERT INTO jobs (id, lane, repo, path, title, prompt, idempotency_key, state, attempts, created_at, updated_at, flow, agent, tier, mode, estimate, project_role)
     VALUES (?, ?, ?, '.', ?, 'p', ?, ?, 0, '2026-01-01T00:00:00.000Z', ?, 'v3', 'ops-builder', 'sonnet', 'light', ?, ?)`,
  ).bind(id, lane, repo, `t ${id}`, `hist-${id}`, state, updated, extra.estimate ? JSON.stringify(extra.estimate) : null, extra.project_role ?? null).run();
  return id;
}
const event = (id: string, type: string, at: string, data = "{}") =>
  env.DB.prepare("INSERT INTO events (at, actor, type, subject_id, data) VALUES (?, 'x', ?, ?, ?)").bind(at, type, id, data).run();
const run = (id: string, key: string, ms: number, role = "builder") =>
  env.DB.prepare(
    `INSERT INTO agent_runs (device_id, lane, run_key, role, job_id, started_at, duration_ms, updated_at) VALUES (?, 'personal', ?, ?, ?, '2026-02-01T00:00:00.000Z', ?, '2026-02-01T00:00:00.000Z')`,
  ).bind(dev.id, key, role, id, ms).run();

beforeAll(async () => {
  dev = await makeDevice("personal");
  ids.old = await job("personal", "o/hist", "done", "2026-02-01T00:00:00.000Z", { estimate: EST, project_role: "plan" });
  ids.recent = await job("personal", "o/other", "done", "2026-03-01T00:00:00.000Z");
  ids.work = await job("work", "o/hist", "done", "2026-03-02T00:00:00.000Z");
  ids.open = await job("personal", "o/hist", "building", "2026-03-03T00:00:00.000Z");
  // old: two builder runs of 400000 + 200000 ms, a qualifier run (not counted), one reject, one retry, 4 steps.
  await run(ids.old, `${ids.old}-1`, 400_000);
  await run(ids.old, `${ids.old}-2`, 200_000);
  await run(ids.old, `${ids.old}-q`, 999_000, "qualifier");
  await event(ids.old, "job.rejected", "2026-01-01T01:00:00.000Z");
  await event(ids.old, "job.claimed", "2026-01-01T02:00:00.000Z", '{"state":"qualifying","attempts":0}');
  await event(ids.old, "job.claimed", "2026-01-01T03:00:00.000Z", '{"state":"building","attempts":0}');
  await event(ids.old, "job.lease_expired", "2026-01-01T03:10:00.000Z");
  await event(ids.old, "job.claimed", "2026-01-01T03:20:00.000Z", '{"state":"building","attempts":1}');
  await event(ids.old, "job.done", "2026-01-01T04:30:00.000Z");
  for (const [step, of] of [[1, 3], [2, 4]])
    await env.DB.prepare("INSERT INTO job_progress (id, job_id, at, actor, text, step, of) VALUES (?, ?, '2026-01-01T03:30:00.000Z', 'x', 't', ?, ?)")
      .bind(crypto.randomUUID(), ids.old, step, of).run();
  // recent: runs pruned, no progress.
  await event(ids.recent, "job.claimed", "2026-02-10T00:00:00.000Z", '{"state":"building","attempts":0}');
  await event(ids.recent, "job.done", "2026-02-10T00:45:00.000Z");
});

const history = async (d: TestDevice, q = "") => {
  const r = await deviceCall(d, "GET", `/jobs/history${q}`);
  expect(r.status).toBe(200);
  return (await r.json()) as Item[];
};

describe("GET /jobs/history (v3.32)", () => {
  it("returns the lane's done jobs newest first with minutes, rejects, retries, steps and estimate", async () => {
    const got = (await history(dev)).filter((j) => Object.values(ids).includes(j.id));
    expect(got.map((j) => j.id)).toEqual([ids.recent, ids.old]);
    const [recent, old] = got;
    expect(old).toEqual({
      id: ids.old, repo: "o/hist", title: `t ${ids.old}`, agent: "ops-builder", tier: "sonnet", mode: "light", steps: 4,
      builder_minutes: 10, wall_minutes: 90, rejects: 1, retries: 1, estimate: EST, project_role: "plan",
    });
    expect(recent).toMatchObject({ builder_minutes: null, wall_minutes: 45, rejects: 0, retries: 0, steps: null, estimate: null, project_role: null });
  });

  it("filters by repo and caps the limit", async () => {
    expect((await history(dev, "?repo=o/hist")).map((j) => j.id)).toEqual([ids.old]);
    expect(await history(dev, "?limit=1")).toHaveLength(1);
    for (const q of ["?limit=500", "?limit=0", "?limit=x", "?repo=bad", "?state=done"])
      expect((await deviceCall(dev, "GET", `/jobs/history${q}`)).status, q).toBe(422);
  });

  it("a work device sees only work jobs; a person sees both lanes", async () => {
    const w = await makeDevice("work");
    const got = (await history(w)).map((j) => j.id);
    expect(got).toContain(ids.work);
    expect(got).not.toContain(ids.old);
    const all = ((await (await personCall("GET", "/jobs/history")).json()) as Item[]).map((j) => j.id);
    expect(all).toEqual(expect.arrayContaining([ids.old, ids.recent, ids.work]));
    expect(all).not.toContain(ids.open);
  });
});
