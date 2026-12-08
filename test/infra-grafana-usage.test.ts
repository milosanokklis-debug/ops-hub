import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { deviceCall, makeDevice, personCall, type TestDevice } from "./helpers";

const g = (series: number, logs: number, traces: number) => ({ grafana_active_series: series, grafana_logs_gb_month: logs, grafana_traces_gb_month: traces });

let n = 0;
async function job(lane: string, state: string, estimate: object | null, review: object | null = null, note: string | null = null): Promise<string> {
  const id = `gu-${++n}-${crypto.randomUUID().slice(0, 8)}`;
  const at = new Date().toISOString();
  await env.DB.prepare(
    `INSERT INTO jobs (id, lane, repo, path, title, prompt, idempotency_key, state, note, attempts, created_at, updated_at, flow, infra_estimate, infra_review)
     VALUES (?, ?, 'owner/gu', ?, 't', 'p', ?, ?, ?, 0, ?, ?, 'v3', ?, ?)`,
  ).bind(id, lane, `src/${id}`, id, state, note, at, at, estimate && JSON.stringify(estimate), review && JSON.stringify({ final: review })).run();
  return id;
}

let d: TestDevice;
beforeEach(async () => {
  await env.DB.prepare("UPDATE jobs SET infra_estimate = NULL, infra_review = NULL").run();
  d = await makeDevice("work");
});

describe("GET /infra/grafana-usage (v3.60)", () => {
  it("AC-2 sums the live work-lane jobs (the review's numbers when present, else the estimate's); exclude drops one", async () => {
    const reviewed = await job("work", "review", g(1000, 5, 1), g(1500, 6, 2));
    const estimated = await job("work", "qualifying", g(200, 1, 0.5));
    await job("hub", "building", g(9000, 40, 40));
    await job("work", "failed", g(9000, 40, 40), null, "cancelled: no");
    await job("work", "done", null);
    const r = await deviceCall(d, "GET", "/infra/grafana-usage");
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ active_series: 1700, logs_gb_month: 7, traces_gb_month: 2.5, jobs: 2 });
    const x = await personCall("GET", `/infra/grafana-usage?exclude=${reviewed}`);
    expect(x.status).toBe(200);
    expect(await x.json()).toEqual({ active_series: 200, logs_gb_month: 1, traces_gb_month: 0.5, jobs: 1 });
    expect(await (await deviceCall(d, "GET", `/infra/grafana-usage?exclude=${estimated}`)).json()).toEqual({ active_series: 1500, logs_gb_month: 6, traces_gb_month: 2, jobs: 1 });
  });

  it("AC-2 no work-lane estimate gives zeros", async () => {
    expect(await (await deviceCall(d, "GET", "/infra/grafana-usage")).json()).toEqual({ active_series: 0, logs_gb_month: 0, traces_gb_month: 0, jobs: 0 });
  });
});
