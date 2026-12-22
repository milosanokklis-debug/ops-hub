import { expect, it } from "vitest";
import { deviceClient, generateDeviceKeys, personClient } from "../src/index.js";
import type { UnfinishedPr } from "../src/types.js";

const PR = "https://github.com/o/r/pull/1";
const ROW: UnfinishedPr = {
  url: PR, job_id: "j1", job_title: "Add it", repo: "o/r", lane: "hub", opened_at: "2026-12-21T00:00:00.000Z", state: "open", job_done_at: "2026-12-22T00:00:00.000Z",
};

it("reopenJob, settlePr, unfinishedPrs and complete with merged_prs send the v3.98 calls", async () => {
  const seen: { call: string; body: unknown }[] = [];
  const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const r = new Request(input, init);
    const text = await r.text();
    seen.push({ call: `${r.method} ${r.url.slice("https://hub.example".length)}`, body: text ? JSON.parse(text) : null });
    return Response.json(r.method === "GET" ? [ROW] : { id: "j1" });
  }) as typeof globalThis.fetch;
  const { privateKey } = await generateDeviceKeys();
  const device = deviceClient({ baseUrl: "https://hub.example", deviceId: "d1", privateKey, fetch });
  expect(await device.unfinishedPrs()).toEqual([ROW]);
  await device.reopenJob("j1", { reason: "PR open after done", open_prs: [PR] });
  await device.settlePr("j1", { url: PR, state: "merged" });
  await device.complete("j1", { result: "done", merged_prs: [PR] });
  await personClient({ baseUrl: "https://hub.example", fetch }).settlePr("j1", { url: PR, state: "dropped", reason: "not needed" });
  expect(seen).toEqual([
    { call: "GET /d/v1/prs?unfinished=1", body: null },
    { call: "POST /d/v1/jobs/j1/reopen", body: { reason: "PR open after done", open_prs: [PR] } },
    { call: "POST /d/v1/jobs/j1/prs/settle", body: { url: PR, state: "merged" } },
    { call: "POST /d/v1/queue/j1/complete", body: { result: "done", merged_prs: [PR] } },
    { call: "POST /v1/jobs/j1/prs/settle", body: { url: PR, state: "dropped", reason: "not needed" } },
  ]);
});
