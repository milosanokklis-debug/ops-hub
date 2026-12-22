import { expect, it } from "vitest";
import { deviceClient, generateDeviceKeys, personClient } from "../src/index.js";
import type { ClosedJob, JobPage } from "../src/types.js";

const PAGE: JobPage<ClosedJob> = {
  jobs: [{
    id: "j1", lane: "hub", repo: "o/r", related_repos: [], title: "Add it", state: "done", pr_url: null, pr_urls: [], project_id: null, project_role: null,
    auditor: null, agent: "ops-builder", created_at: "2026-05-01T00:00:00.000Z", closed_at: "2026-05-02T00:00:00.000Z",
  }],
  next_cursor: "c1",
};

it("closedJobs sends a signed GET with its filter and returns the page", async () => {
  const seen: Request[] = [];
  const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    seen.push(new Request(input, init));
    return Response.json(PAGE);
  }) as typeof globalThis.fetch;
  const { privateKey } = await generateDeviceKeys();
  const device = deviceClient({ baseUrl: "https://hub.example", deviceId: "d1", privateKey, fetch });
  expect(await device.closedJobs({ lane: "hub", limit: 200 })).toEqual(PAGE);
  await personClient({ baseUrl: "https://hub.example", fetch }).closedJobs({ lane: "hub", since: "2026-05-01T00:00:00Z", cancelled: "1", cursor: "c1" });
  expect(seen.map((r) => `${r.method} ${r.url.slice("https://hub.example".length)}`)).toEqual([
    "GET /d/v1/jobs/closed?lane=hub&limit=200",
    "GET /v1/jobs/closed?lane=hub&since=2026-05-01T00%3A00%3A00Z&cancelled=1&cursor=c1",
  ]);
  expect(seen[0].headers.get("X-Signature")).toBeTruthy();
});
