import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { deviceCall, makeDevice, personCall, type TestDevice } from "./helpers";
import { buildingJob, jobRow, prEvent, prRow, prUrl, review } from "./multi-pr-helpers";

const complete = (d: TestDevice, id: string, body: Record<string, unknown> = {}) => deviceCall(d, "POST", `/queue/${id}/complete`, { result: "done", ...body });
const settle = (d: TestDevice, id: string, body: Record<string, unknown>) => deviceCall(d, "POST", `/jobs/${id}/prs/settle`, body);

async function twoPrs(over: Record<string, unknown> = {}) {
  const d = await makeDevice("work");
  const id = await buildingJob(d, over);
  const [a, b] = [prUrl(), prUrl("o/side")];
  await review(d, id, a, b);
  return { d, id, a, b };
}

describe("complete refuses done while a PR of the job is unsettled", () => {
  it("409 prs_open names the open PR; the job and its holder stay", async () => {
    const { d, id, a, b } = await twoPrs();
    await prEvent(a, "closed", true);
    const r = await complete(d, id, { note: "merged" });
    expect(r.status).toBe(409);
    const out = (await r.json()) as { error: string; detail: string };
    expect(out.error).toBe("prs_open");
    expect(out.detail).toContain(b);
    expect(out.detail).not.toContain(a);
    expect(await jobRow(id)).toMatchObject({ state: "review", claimed_by: d.id, closed_at: null, note: "PRs open" });
  });

  it("a building job keeps its lease on the refusal", async () => {
    const d = await makeDevice("work");
    const id = await buildingJob(d);
    const [a, b] = [prUrl(), prUrl()];
    await deviceCall(d, "POST", `/queue/${id}/progress`, { text: "PRs", pr_urls: [a, b] });
    const { lease_expires_at } = await jobRow(id);
    expect((await complete(d, id, { merged_prs: [a] })).status).toBe(409);
    expect(await jobRow(id)).toMatchObject({ state: "building", claimed_by: d.id, lease_expires_at });
    expect(await prRow(a)).toMatchObject({ state: "open" });
  });

  it("merged_prs settles what the holder saw merged", async () => {
    const { d, id, a, b } = await twoPrs();
    expect((await complete(d, id, { merged_prs: [a, b] })).status).toBe(200);
    expect((await jobRow(id)).state).toBe("done");
    for (const u of [a, b]) expect(await prRow(u)).toMatchObject({ state: "merged", merged_at: expect.any(String) });
  });

  it("an unsettled PR first named in the complete itself refuses it too", async () => {
    const d = await makeDevice("work");
    const id = await buildingJob(d);
    const [a, b] = [prUrl(), prUrl()];
    expect((await complete(d, id, { pr_url: a, pr_urls: [a, b], merged_prs: [a] })).status).toBe(409);
    expect((await jobRow(id)).state).toBe("building");
  });

  it.each([
    ["a page of the PR", (a: string) => `${a}/files`],
    ["two urls in one text", (a: string, b: string) => `${a}, ${b}`],
    ["a branch named like a PR", () => "https://github.com/o/a/tree/x/pull/7"],
    ["a number too long for a PR", () => "https://github.com/o/a/pull/1234567890"],
  ])("a pr_url that is not the exact PR url is no PR of its own: %s", async (_, text) => {
    const { d, id, a, b } = await twoPrs();
    await deviceCall(d, "POST", `/queue/${id}/report`, { note: "PR", pr_url: text(a, b) });
    expect((await jobRow(id)).pr_url).toBe(text(a, b));
    expect((await complete(d, id, { merged_prs: [a] })).status).toBe(409);
    expect((await complete(d, id, { merged_prs: [a, b] })).status).toBe(200);
    expect((await jobRow(id)).state).toBe("done");
  });

  it("free text as the pr_url of the complete itself is no PR either", async () => {
    const { d, id, a, b } = await twoPrs();
    expect((await complete(d, id, { pr_url: `${a}, ${b}`, merged_prs: [a, b] })).status).toBe(200);
  });

  it("a device that does not hold the job gets lease_lost, not the PR list", async () => {
    const { id } = await twoPrs();
    const r = await complete(await makeDevice("work"), id);
    expect(r.status).toBe(409);
    expect(await r.json()).toMatchObject({ error: "lease_lost" });
  });

  it("failed, a single PR and no PR complete as before", async () => {
    const { d, id } = await twoPrs();
    expect((await complete(d, id, { result: "failed" })).status).toBe(200);
    const one = await buildingJob(d);
    await review(d, one, prUrl());
    expect((await complete(d, one)).status).toBe(200);
    expect((await jobRow(one)).state).toBe("done");
    const none = await buildingJob(d);
    expect((await complete(d, none)).status).toBe(200);
  });

  it("merged_prs must be GitHub PR urls", async () => {
    const { d, id } = await twoPrs();
    expect((await complete(d, id, { merged_prs: ["x"] })).status).toBe(422);
  });
});

describe("POST /jobs/:id/prs/settle", () => {
  it("a drop with a reason lets the job complete and writes an event", async () => {
    const { d, id, a, b } = await twoPrs();
    const r = await settle(d, id, { url: b, state: "dropped", reason: "superseded by the other PR" });
    expect(r.status).toBe(200);
    expect(await prRow(b)).toMatchObject({ dropped_at: expect.any(String), dropped_reason: "superseded by the other PR" });
    const ev = await env.DB.prepare("SELECT actor, data FROM events WHERE subject_id = ? AND type = 'pr.settled'").bind(id).all<{ actor: string; data: string }>();
    expect(ev.results.map((e) => [e.actor, JSON.parse(e.data)])).toEqual([[`device:${d.id}`, { url: b, settled: "dropped", reason: "superseded by the other PR" }]]);
    expect((await complete(d, id, { merged_prs: [a] })).status).toBe(200);
  });

  it("a drop needs a reason, a known state and a PR of the job", async () => {
    const { d, id, b } = await twoPrs();
    expect((await settle(d, id, { url: b, state: "dropped" })).status).toBe(422);
    expect((await settle(d, id, { url: b, state: "open", reason: "x" })).status).toBe(422);
    expect((await settle(d, id, { url: prUrl(), state: "merged" })).status).toBe(404);
    expect(await prRow(b)).toMatchObject({ state: "open", dropped_at: null });
  });

  it("merged is recorded and a merged PR is never dropped", async () => {
    const { d, id, a } = await twoPrs();
    expect((await settle(d, id, { url: a, state: "merged" })).status).toBe(200);
    expect(await prRow(a)).toMatchObject({ state: "merged", merged_at: expect.any(String) });
    expect((await settle(d, id, { url: a, state: "dropped", reason: "x" })).status).toBe(200);
    expect(await prRow(a)).toMatchObject({ state: "merged", dropped_at: null });
  });

  it("is for a device of the lane or a person", async () => {
    const { id, a, b } = await twoPrs();
    expect((await settle(await makeDevice("personal"), id, { url: a, state: "merged" })).status).toBe(403);
    expect((await settle(await makeDevice("work"), id, { url: a, state: "merged" })).status).toBe(200);
    expect((await personCall("POST", `/jobs/${id}/prs/settle`, { url: b, state: "dropped", reason: "not needed" })).status).toBe(200);
  });

  it("a dropped PR that is reopened on GitHub is unsettled again", async () => {
    const { d, id, a, b } = await twoPrs();
    await prEvent(b, "closed");
    await settle(d, id, { url: b, state: "dropped", reason: "not needed" });
    await prEvent(b, "reopened");
    expect((await complete(d, id, { merged_prs: [a] })).status).toBe(409);
  });
});
