import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { deviceCall, makeDevice, personCall, type TestDevice } from "./helpers";
import { newProject, sec } from "./project-helpers";

const QUALIFY = { handoff: "# Handoff", brief: "Adds it.", agent: "ops-builder", tier: "sonnet", mode: "light", reasoning: "Small." };
const ESTIMATE = { bucket: "M", reason: "like #x", basis_job_ids: ["x"], low_confidence: false };
let seq = 0;

beforeEach(() => env.DB.prepare("UPDATE jobs SET state = 'done', lease_expires_at = NULL, claimed_by = NULL WHERE state NOT IN ('done', 'dead', 'failed')").run());

const qualify = (d: TestDevice, id: string, b: unknown) => deviceCall(d, "POST", `/queue/${id}/qualify`, b);

/** A v3 job held in qualifying by device d. */
async function held(d: TestDevice): Promise<string> {
  const n = `${++seq}-${crypto.randomUUID().slice(0, 8)}`;
  const r = await personCall("POST", "/jobs", { lane: "work", repo: "owner/est", path: `src/${n}`, title: "t", prompt: "p", idempotency_key: `est-${n}`, flow: "v3" });
  const { id } = (await r.json()) as { id: string };
  expect((await personCall("POST", `/jobs/${id}/submit`)).status).toBe(200);
  expect((await deviceCall(d, "POST", "/queue/claim", { stage: "qualifying" })).status).toBe(200);
  return id;
}

async function listed(d: TestDevice, id: string, query = "") {
  const r = await deviceCall(d, "GET", `/jobs${query}`);
  expect(r.status).toBe(200);
  return ((await r.json()) as { id: string; estimate: unknown }[]).find((j) => j.id === id)!;
}

describe("job estimate (v3.32)", () => {
  it("a qualify with an estimate stores it; GET /jobs (full and summary) and GET /jobs/:id return the object", async () => {
    const d = await makeDevice("work");
    const id = await held(d);
    const r = await qualify(d, id, { ...QUALIFY, estimate: ESTIMATE });
    expect(r.status).toBe(200);
    expect(((await r.json()) as { estimate: unknown }).estimate).toEqual(ESTIMATE);
    expect((await listed(d, id)).estimate).toEqual(ESTIMATE);
    expect((await listed(d, id, "?fields=summary")).estimate).toEqual(ESTIMATE);
    expect(((await (await deviceCall(d, "GET", `/jobs/${id}`)).json()) as { estimate: unknown }).estimate).toEqual(ESTIMATE);
  });

  it("optional min_minutes/max_minutes are stored and returned everywhere; without them the object is unchanged", async () => {
    const d = await makeDevice("work");
    const withRange = { ...ESTIMATE, min_minutes: 15, max_minutes: 30 };
    const id = await held(d);
    const r = await qualify(d, id, { ...QUALIFY, estimate: withRange });
    expect(r.status).toBe(200);
    expect(((await r.json()) as { estimate: unknown }).estimate).toEqual(withRange);
    expect((await listed(d, id)).estimate).toEqual(withRange);
    expect((await listed(d, id, "?fields=summary")).estimate).toEqual(withRange);
    expect(((await (await deviceCall(d, "GET", `/jobs/${id}`)).json()) as { estimate: unknown }).estimate).toEqual(withRange);
    const id2 = await held(d);
    expect((await qualify(d, id2, { ...QUALIFY, estimate: ESTIMATE })).status).toBe(200);
    const row = await env.DB.prepare("SELECT estimate FROM jobs WHERE id = ?").bind(id2).first<{ estimate: string }>();
    expect(JSON.parse(row!.estimate)).toEqual(ESTIMATE);
    expect(row!.estimate).not.toContain("minutes");
  });

  it("min_minutes/max_minutes: wrong pairs and values are 422 bad_body", async () => {
    const d = await makeDevice("work");
    const id = await held(d);
    const bad = [
      { min_minutes: 30, max_minutes: 15 },
      { min_minutes: 15 },
      { max_minutes: 30 },
      { min_minutes: 0, max_minutes: 30 },
      { min_minutes: "15", max_minutes: 30 },
      { min_minutes: 1.5, max_minutes: 30 },
      { min_minutes: 15, max_minutes: 2881 },
    ];
    for (const range of bad) {
      const r = await qualify(d, id, { ...QUALIFY, estimate: { ...ESTIMATE, ...range } });
      expect(r.status, JSON.stringify(range)).toBe(422);
      expect(((await r.json()) as { error: string }).error).toBe("bad_body");
    }
  });

  it("a qualify without an estimate still works and stores null", async () => {
    const d = await makeDevice("work");
    const id = await held(d);
    expect((await qualify(d, id, QUALIFY)).status).toBe(200);
    expect((await listed(d, id)).estimate).toBeNull();
    expect((await listed(d, id, "?fields=summary")).estimate).toBeNull();
  });

  it("an invalid estimate is 422 bad_body and leaves the job qualifying", async () => {
    const d = await makeDevice("work");
    const id = await held(d);
    const bad = [
      { ...ESTIMATE, bucket: "XXL" },
      { ...ESTIMATE, reason: "" },
      { ...ESTIMATE, reason: "two\nlines" },
      { ...ESTIMATE, reason: "x".repeat(301) },
      { ...ESTIMATE, basis_job_ids: "x" },
      { ...ESTIMATE, basis_job_ids: Array.from({ length: 11 }, (_, i) => `j${i}`) },
      { ...ESTIMATE, basis_job_ids: [1] },
      { ...ESTIMATE, low_confidence: "no" },
      { ...ESTIMATE, extra: 1 },
      { bucket: "M" },
      "M",
      null,
    ];
    for (const estimate of bad) {
      const r = await qualify(d, id, { ...QUALIFY, estimate });
      expect(r.status, JSON.stringify(estimate)).toBe(422);
      expect(((await r.json()) as { error: string }).error).toBe("bad_body");
    }
    expect((await env.DB.prepare("SELECT state FROM jobs WHERE id = ?").bind(id).first<{ state: string }>())!.state).toBe("qualifying");
  });

  it("a project's estimate is its planning job's; each jobs[] item carries its own", async () => {
    const d = await makeDevice("work");
    const p = await newProject();
    const plan = p.jobs[0].id;
    const got = (await (await deviceCall(d, "POST", "/queue/claim", { stage: "qualifying" })).json()) as { id: string };
    expect(got.id).toBe(plan);
    const before = (await (await personCall("GET", `/projects/${p.id}`)).json()) as { estimate: unknown; jobs: { estimate: unknown }[] };
    expect(before.estimate).toBeNull();
    expect(before.jobs[0].estimate).toBeNull();
    const est = { ...ESTIMATE, bucket: "XL", low_confidence: true };
    expect((await qualify(d, plan, { ...QUALIFY, estimate: est })).status).toBe(200);
    const after = (await (await personCall("GET", `/projects/${p.id}`)).json()) as { estimate: unknown; jobs: { id: string; estimate: unknown }[] };
    expect(after.estimate).toEqual(est);
    expect(after.jobs.find((j) => j.id === plan)!.estimate).toEqual(est);
  });

  it("PUT /projects/:id/sections with an estimate stores it on the planning job; without one it keeps it; an invalid one is 422", async () => {
    const d = await makeDevice("work");
    const p = await newProject();
    const put = (b: Record<string, unknown>) => deviceCall(d, "PUT", `/projects/${p.id}/sections`, { sections: [sec("a")], ...b });
    const est = { ...ESTIMATE, bucket: "L" };
    const r = await put({ estimate: est });
    expect(r.status).toBe(200);
    expect(((await r.json()) as { estimate: unknown }).estimate).toEqual(est);
    const got = (await (await personCall("GET", `/projects/${p.id}`)).json()) as { estimate: unknown; jobs: { id: string; estimate: unknown }[] };
    expect(got.estimate).toEqual(est);
    expect(got.jobs.find((j) => j.id === p.jobs[0].id)!.estimate).toEqual(est);
    expect((await put({})).status).toBe(200);
    expect(((await (await personCall("GET", `/projects/${p.id}`)).json()) as { estimate: unknown }).estimate).toEqual(est);
    for (const estimate of [{ ...ESTIMATE, bucket: "XXL" }, { ...ESTIMATE, reason: "a\nb" }, null]) {
      const bad = await put({ estimate });
      expect(bad.status, JSON.stringify(estimate)).toBe(422);
      expect(((await bad.json()) as { error: string }).error).toBe("bad_body");
    }
    expect(((await (await personCall("GET", `/projects/${p.id}`)).json()) as { estimate: unknown }).estimate).toEqual(est);
  });
});
