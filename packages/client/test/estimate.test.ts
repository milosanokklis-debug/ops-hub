import { describe, expect, it } from "vitest";
import { deviceClient, generateDeviceKeys, personClient } from "../src/index.js";

function fakeFetch() {
  const seen: { method: string; path: string; body: unknown }[] = [];
  const f = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init);
    const u = new URL(req.url);
    const text = await req.text();
    seen.push({ method: req.method, path: u.pathname + u.search, body: text ? JSON.parse(text) : undefined });
    return Response.json([]);
  }) as typeof fetch;
  return { f, seen };
}

describe("v3.31 estimate and job history calls", () => {
  it("jobHistory uses GET /jobs/history on both bases; qualify sends the estimate", async () => {
    const keys = await generateDeviceKeys();
    const { f, seen } = fakeFetch();
    const d = deviceClient({ baseUrl: "https://hub.example", deviceId: "dev-1", privateKey: keys.privateKey, fetch: f });
    const p = personClient({ baseUrl: "https://hub.example", fetch: f });
    const estimate = { bucket: "M" as const, reason: "like a", basis_job_ids: ["a"], low_confidence: false };
    await d.jobHistory({ repo: "o/r", limit: 20 });
    await p.jobHistory();
    await d.qualify("J1", { handoff: "h", brief: "b", agent: "ops-builder", tier: "opus", mode: "light", reasoning: "r", estimate });
    expect(seen.map((s) => `${s.method} ${s.path}`)).toEqual(["GET /d/v1/jobs/history?repo=o%2Fr&limit=20", "GET /v1/jobs/history", "POST /d/v1/queue/J1/qualify"]);
    expect((seen[2].body as { estimate: unknown }).estimate).toEqual(estimate);
  });

  it("setProjectSections sends the project's estimate only when given", async () => {
    const { f, seen } = fakeFetch();
    const p = personClient({ baseUrl: "https://hub.example", fetch: f });
    const estimate = { bucket: "XL" as const, reason: "like a", basis_job_ids: [], low_confidence: true };
    const sections = [{ key: "a", title: "A", summary: "s", repo: "o/r" }];
    await p.setProjectSections("P1", sections, estimate);
    await p.setProjectSections("P1", sections);
    expect(seen.map((s) => s.body)).toEqual([{ sections, estimate }, { sections }]);
  });
});
