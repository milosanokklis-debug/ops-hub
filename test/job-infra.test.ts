import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { consoleCall, consoleTurn } from "./console-helpers";
import { deviceCall, makeDevice, personCall, type TestDevice } from "./helpers";

const QUALIFY = { handoff: "# Handoff\nThe owner approves up to 35 dollars a month.", brief: "Adds it.", agent: "ops-builder", tier: "sonnet", mode: "light", reasoning: "Small." };
const CAPS = {
  cost_usd_month: 25,
  grafana_free: { active_series: 10000, logs_gb_month: 50, traces_gb_month: 50 },
  grafana_baseline: { active_series: 0, logs_gb_month: 0, traces_gb_month: 0 },
};
const NUMBERS = { cost_usd_month: 30, grafana_queries_day: 100, grafana_active_series: 200, grafana_logs_gb_month: 1, grafana_traces_gb_month: 0, storage_mb_month: 10, latency_ms_p95: 0 };
const BASIS = { cost: "one worker", grafana: "one dashboard", storage: "rows", latency: "None expected: no request path" };
const ESTIMATE = { ...NUMBERS, basis: BASIS, caps: CAPS, grafana_others: { active_series: 0, logs_gb_month: 0, traces_gb_month: 0 } };
const SHA = "a".repeat(40);
const REVIEW = { reviewer: "qa-kevin", sha: SHA, pr: "https://github.com/owner/infra/pull/1", final: { ...NUMBERS, cost_usd_month: 33 }, basis: BASIS, agree: false, verdict: "FAIL" };

interface Approval { by: string; source: string; at: string; quote?: string }
interface Job { id: string; handoff_at: string | null; infra_estimate: (typeof ESTIMATE & { approval: Approval | null }) | null; infra_review: (typeof REVIEW & { approval: Approval | null }) | null }

let seq = 0;
let d: TestDevice;
beforeEach(async () => {
  await env.DB.prepare("UPDATE jobs SET state = 'done', lease_expires_at = NULL, claimed_by = NULL WHERE state NOT IN ('done', 'dead', 'failed')").run();
  d = await makeDevice("work");
});

/** A v3 work-lane job held in qualifying by device d. */
async function held(): Promise<string> {
  const n = `${++seq}-${crypto.randomUUID().slice(0, 8)}`;
  const r = await personCall("POST", "/jobs", { lane: "work", repo: "owner/infra", path: `src/${n}`, title: "t", prompt: "Build it. Owner: approved up to 40 dollars.", idempotency_key: `infra-${n}`, flow: "v3" });
  const { id } = (await r.json()) as { id: string };
  expect((await personCall("POST", `/jobs/${id}/submit`)).status).toBe(200);
  expect((await deviceCall(d, "POST", "/queue/claim", { stage: "qualifying" })).status).toBe(200);
  return id;
}
const qualify = (id: string, infra: unknown) => deviceCall(d, "POST", `/queue/${id}/qualify`, { ...QUALIFY, infra_estimate: infra });
const read = async (id: string) => (await (await personCall("GET", `/jobs/${id}`)).json()) as Job;
const errorOf = async (r: Response) => ((await r.json()) as { error: string }).error;
async function reviewing(): Promise<string> {
  const id = await held();
  expect((await qualify(id, ESTIMATE)).status).toBe(200);
  await env.DB.prepare("UPDATE jobs SET state = 'review', claimed_by = ? WHERE id = ?").bind(d.id, id).run();
  return id;
}

describe("job infra estimate and review (v3.64)", () => {
  it("AC-1 a qualify with infra_estimate stores it; reads return the object with approval null, infra_review null", async () => {
    const id = await held();
    const r = await qualify(id, ESTIMATE);
    expect(r.status).toBe(200);
    expect(((await r.json()) as Job).infra_estimate).toEqual({ ...ESTIMATE, approval: null });
    const j = await read(id);
    expect(j.infra_estimate).toEqual({ ...ESTIMATE, approval: null });
    expect(j.infra_review).toBeNull();
    expect(j.handoff_at).toMatch(/^\d{4}-/);
  });

  it("AC-3 infra-review outside building or review is 409 bad_state", async () => {
    const id = await held();
    expect((await qualify(id, ESTIMATE)).status).toBe(200);
    const r = await deviceCall(d, "PUT", `/jobs/${id}/infra-review`, REVIEW);
    expect(r.status).toBe(409);
    expect(await errorOf(r)).toBe("bad_state");
  });

  it("AC-1 a qualify without infra_estimate stores null", async () => {
    const id = await held();
    expect((await deviceCall(d, "POST", `/queue/${id}/qualify`, QUALIFY)).status).toBe(200);
    expect((await read(id)).infra_estimate).toBeNull();
  });

  it("AC-1 a negative or string number, a missing basis or a multi-line basis is 422 bad_body", async () => {
    const id = await held();
    for (const bad of [
      { ...ESTIMATE, cost_usd_month: -1 },
      { ...ESTIMATE, storage_mb_month: "10" },
      { ...ESTIMATE, latency_ms_p95: undefined },
      { ...ESTIMATE, basis: { ...BASIS, cost: "" } },
      { ...ESTIMATE, basis: { ...BASIS, grafana: "a\nb" } },
      { ...ESTIMATE, approval: { by: "x", source: "owner", at: "now" } },
    ]) {
      const r = await qualify(id, bad);
      expect(r.status, JSON.stringify(bad)).toBe(422);
      expect(await errorOf(r)).toBe("bad_body");
    }
  });

  it("AC-1 the owner approves the cost of a qualifying job: infra_estimate.approval is set, with an audit row", async () => {
    const id = await held();
    expect((await qualify(id, ESTIMATE)).status).toBe(200);
    await env.DB.prepare("UPDATE jobs SET state = 'qualifying' WHERE id = ?").bind(id).run();
    const r = await personCall("POST", `/jobs/${id}/infra-approve`, {});
    expect(r.status).toBe(200);
    const a = ((await r.json()) as Job).infra_estimate!.approval!;
    expect(a.by).toBe("person:owner@example.edu");
    expect(a.source).toBe("owner");
    expect(a.at).toMatch(/^\d{4}-/);
    expect(await env.DB.prepare("SELECT 1 FROM job_progress WHERE job_id = ? AND text LIKE 'infra cost approved by person:owner@example.edu%'").bind(id).first()).not.toBeNull();
  });

  it("AC-1 a device is 403 on infra-approve; a console event turn is 403, an owner turn 200", async () => {
    const id = await held();
    expect((await qualify(id, ESTIMATE)).status).toBe(200);
    const r = await deviceCall(d, "POST", `/jobs/${id}/infra-approve`, {});
    expect(r.status).toBe(403);
    expect((await read(id)).infra_estimate!.approval).toBeNull();
    const ev = await consoleTurn(d, "event");
    expect((await consoleCall(d, "POST", `/console/jobs/${id}/infra-approve`, {}, ev)).status).toBe(403);
    const own = await consoleTurn(d, "owner");
    const ok = await consoleCall(d, "POST", `/console/jobs/${id}/infra-approve`, {}, own);
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as Job).infra_estimate!.approval!.by).toBe("console:work");
  });

  it("AC-1 infra-approve on a job without an estimate or a done job is 409", async () => {
    const id = await held();
    expect((await deviceCall(d, "POST", `/queue/${id}/qualify`, QUALIFY)).status).toBe(200);
    expect((await personCall("POST", `/jobs/${id}/infra-approve`, {})).status).toBe(409);
    const done = await reviewing();
    await env.DB.prepare("UPDATE jobs SET state = 'done' WHERE id = ?").bind(done).run();
    expect((await personCall("POST", `/jobs/${done}/infra-approve`, {})).status).toBe(409);
  });

  it("AC-1 a re-qualify keeps the owner approval when the cost is not higher, and drops it when it is", async () => {
    const id = await held();
    expect((await qualify(id, ESTIMATE)).status).toBe(200);
    expect((await personCall("POST", `/jobs/${id}/infra-approve`, {})).status).toBe(200);
    const again = async (cost: number) => {
      expect((await personCall("POST", `/jobs/${id}/reject`, { note: "again" })).status).toBe(200);
      expect((await deviceCall(d, "POST", "/queue/claim", { stage: "qualifying" })).status).toBe(200);
      expect((await qualify(id, { ...ESTIMATE, cost_usd_month: cost })).status).toBe(200);
      return (await read(id)).infra_estimate!.approval;
    };
    expect((await again(28))?.source).toBe("owner");
    expect(await again(31)).toBeNull();
  });

  it("AC-1 PUT /jobs/:id/infra-review stores Kevin's review; the owner's approval then goes on the review", async () => {
    const id = await reviewing();
    const r = await deviceCall(d, "PUT", `/jobs/${id}/infra-review`, REVIEW);
    expect(r.status).toBe(200);
    expect(((await r.json()) as Job).infra_review).toEqual({ ...REVIEW, approval: null });
    const a = await personCall("POST", `/jobs/${id}/infra-approve`, { note: "fine" });
    expect(a.status).toBe(200);
    const j = (await a.json()) as Job;
    expect(j.infra_review!.approval!.source).toBe("owner");
    expect(j.infra_estimate!.approval).toBeNull();
  });

  it("AC-1 infra-review: a person is 404, bad numbers 422, a task approval needs the quote verbatim in the prompt or handoff, an owner source from a device 422", async () => {
    const id = await reviewing();
    expect((await personCall("PUT", `/jobs/${id}/infra-review`, REVIEW)).status).toBe(404);
    expect((await deviceCall(d, "PUT", `/jobs/${id}/infra-review`, { ...REVIEW, final: { ...REVIEW.final, cost_usd_month: "x" } })).status).toBe(422);
    expect((await deviceCall(d, "PUT", `/jobs/${id}/infra-review`, { ...REVIEW, sha: "abc" })).status).toBe(422);
    const bad = await deviceCall(d, "PUT", `/jobs/${id}/infra-review`, { ...REVIEW, approval: { source: "task", quote: "owner approves everything" } });
    expect(bad.status).toBe(422);
    expect((await deviceCall(d, "PUT", `/jobs/${id}/infra-review`, { ...REVIEW, approval: { source: "owner" } })).status).toBe(422);
    for (const quote of ["The owner approves up to 35 dollars a month.", "Owner: approved up to 40 dollars."]) {
      const ok = await deviceCall(d, "PUT", `/jobs/${id}/infra-review`, { ...REVIEW, approval: { source: "task", quote } });
      expect(ok.status).toBe(200);
      const a = ((await ok.json()) as Job).infra_review!.approval!;
      expect(a).toMatchObject({ source: "task", quote, by: `device:${d.id}` });
    }
  });

  it("AC-1 a new review keeps the review's approval only when no final number is higher", async () => {
    const id = await reviewing();
    expect((await deviceCall(d, "PUT", `/jobs/${id}/infra-review`, REVIEW)).status).toBe(200);
    expect((await personCall("POST", `/jobs/${id}/infra-approve`, {})).status).toBe(200);
    const lower = { ...REVIEW, sha: "b".repeat(40), final: { ...REVIEW.final, cost_usd_month: 32 } };
    expect(((await (await deviceCall(d, "PUT", `/jobs/${id}/infra-review`, lower)).json()) as Job).infra_review!.approval?.source).toBe("owner");
    const higher = { ...lower, sha: "c".repeat(40), final: { ...lower.final, storage_mb_month: 11 } };
    expect(((await (await deviceCall(d, "PUT", `/jobs/${id}/infra-review`, higher)).json()) as Job).infra_review!.approval).toBeNull();
  });
});
