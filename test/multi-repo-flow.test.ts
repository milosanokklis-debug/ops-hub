import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { deviceCall, makeDevice, personCall, type TestDevice } from "./helpers";

interface Job { id: string; state: string; pr_url: string | null; related_repos?: string[]; pr_urls?: string[]; repos?: string[] }

let seq = 0;
const body = (over: Record<string, unknown> = {}) => {
  const n = `${++seq}-${crypto.randomUUID().slice(0, 8)}`;
  return { lane: "work", repo: "owner/main", path: `p/${n}`, title: "T", prompt: "P", idempotency_key: `mf-${n}`, flow: "v3", ...over };
};
const QUALIFY = { handoff: "# Handoff", brief: "Adds it.", agent: "ops-builder", tier: "sonnet", mode: "light", reasoning: "Small." };
const post = (d: TestDevice, id: string, op: string, b?: unknown) => deviceCall(d, "POST", `/queue/${id}/${op}`, b);
const PR1 = "https://github.com/owner/main/pull/1";
const PR2 = "https://github.com/owner/api/pull/2";

beforeEach(async () => {
  await env.DB.prepare("UPDATE jobs SET state = 'done', lease_expires_at = NULL, claimed_by = NULL WHERE state NOT IN ('done', 'dead', 'failed')").run();
});

async function qualifying(d: TestDevice, over: Record<string, unknown> = {}): Promise<Job> {
  const j = (await (await personCall("POST", "/jobs", body(over))).json()) as Job;
  await personCall("POST", `/jobs/${j.id}/submit`);
  expect((await deviceCall(d, "POST", "/queue/claim", { stage: "qualifying" })).status).toBe(200);
  return j;
}

async function building(d: TestDevice): Promise<Job> {
  const j = await qualifying(d);
  expect((await post(d, j.id, "qualify", QUALIFY)).status).toBe(200);
  await personCall("POST", `/jobs/${j.id}/approve`, {});
  const r = await deviceCall(d, "POST", "/queue/claim", { stage: "approved" });
  expect(r.status).toBe(200);
  return (await r.json()) as Job;
}

describe("qualifier sets related_repos", () => {
  it("AC-2.1 qualify with related_repos stores and lists them", async () => {
    const d = await makeDevice("work");
    const j = await qualifying(d);
    const r = await post(d, j.id, "qualify", { ...QUALIFY, related_repos: ["owner/api", "https://github.com/owner/web.git"] });
    expect(r.status).toBe(200);
    const out = (await r.json()) as Job;
    expect(out.state).toBe("awaiting_approval");
    expect(out.related_repos).toEqual(["owner/api", "owner/web"]);
    expect(out.repos).toEqual(["owner/main", "owner/api", "owner/web"]);
  });

  it("AC-2.1 qualify without related_repos keeps those set at create", async () => {
    const d = await makeDevice("work");
    const j = await qualifying(d, { related_repos: ["owner/api"] });
    const out = (await (await post(d, j.id, "qualify", QUALIFY)).json()) as Job;
    expect(out.related_repos).toEqual(["owner/api"]);
  });

  it("AC-2.1 an invalid list is 422 and the job stays qualifying", async () => {
    const d = await makeDevice("work");
    const j = await qualifying(d);
    expect((await post(d, j.id, "qualify", { ...QUALIFY, related_repos: ["bare"] })).status).toBe(422);
    expect((await post(d, j.id, "qualify", { ...QUALIFY, related_repos: ["owner/main"] })).status).toBe(422);
    const row = await env.DB.prepare("SELECT state, related_repos FROM jobs WHERE id = ?").bind(j.id).first<{ state: string; related_repos: string | null }>();
    expect(row).toEqual({ state: "qualifying", related_repos: null });
  });
});

describe("pr_urls", () => {
  it("AC-2.2 progress stores pr_urls (deduped) and leaves pr_url alone", async () => {
    const d = await makeDevice("work");
    const j = await building(d);
    const r = await post(d, j.id, "progress", { text: "PRs open", pr_urls: [PR1, PR2, PR1] });
    expect(r.status).toBe(200);
    const out = (await r.json()) as Job;
    expect(out.pr_urls).toEqual([PR1, PR2]);
    expect(out.pr_url).toBeNull();
  });

  it("AC-2.2 report stores pr_urls and pr_url together", async () => {
    const d = await makeDevice("work");
    const j = await building(d);
    const out = (await (await post(d, j.id, "report", { note: "in review", state: "review", pr_url: PR1, pr_urls: [PR1, PR2] })).json()) as Job;
    expect(out).toMatchObject({ state: "review", pr_url: PR1, pr_urls: [PR1, PR2] });
  });

  it("AC-2.2 a report without pr_urls keeps the stored list", async () => {
    const d = await makeDevice("work");
    const j = await building(d);
    await post(d, j.id, "progress", { text: "x", pr_urls: [PR1] });
    const out = (await (await post(d, j.id, "report", { note: "still going" })).json()) as Job;
    expect(out.pr_urls).toEqual([PR1]);
  });

  it("AC-2.2 complete stores pr_urls and is listed by GET /jobs", async () => {
    const d = await makeDevice("work");
    const j = await building(d);
    await post(d, j.id, "report", { note: "r", state: "review" });
    const out = (await (await post(d, j.id, "complete", { result: "done", pr_url: PR1, pr_urls: [PR1, PR2], merged_prs: [PR1, PR2] })).json()) as Job;
    expect(out).toMatchObject({ state: "done", pr_url: PR1, pr_urls: [PR1, PR2] });
    const listed = ((await (await personCall("GET", "/jobs")).json()) as Job[]).find((x) => x.id === j.id);
    expect(listed?.pr_urls).toEqual([PR1, PR2]);
  });

  it.each([
    ["a non-pull url", ["https://github.com/owner/main/issues/1"]],
    ["another host", ["https://gitlab.com/o/r/pull/1"]],
    ["a non-array", PR1],
    ["more than 10", Array.from({ length: 11 }, (_, i) => `https://github.com/o/r/pull/${i + 1}`)],
  ])("AC-2.3 pr_urls with %s is 422 and nothing changes", async (_n, value) => {
    const d = await makeDevice("work");
    const j = await building(d);
    expect((await post(d, j.id, "progress", { text: "x", pr_urls: value })).status).toBe(422);
    expect((await post(d, j.id, "report", { note: "x", pr_urls: value })).status).toBe(422);
    expect((await post(d, j.id, "complete", { result: "done", pr_urls: value })).status).toBe(422);
    const row = await env.DB.prepare("SELECT state, pr_urls FROM jobs WHERE id = ?").bind(j.id).first<{ state: string; pr_urls: string | null }>();
    expect(row).toEqual({ state: "building", pr_urls: null });
  });

  it("AC-2.3 a v1 job refuses pr_urls", async () => {
    const d = await makeDevice("work");
    await personCall("POST", "/jobs", body({ flow: "v1" }));
    const claimed = (await (await deviceCall(d, "POST", "/queue/claim")).json()) as Job;
    expect((await post(d, claimed.id, "report", { note: "x", pr_urls: [PR1] })).status).toBe(422);
    expect((await post(d, claimed.id, "complete", { result: "done", pr_urls: [PR1] })).status).toBe(422);
  });
});
