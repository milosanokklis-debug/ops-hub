import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { deviceCall, makeDevice, personCall } from "./helpers";

interface Job { id: string; related_repos?: string[] }
let seq = 0;
const body = (over: Record<string, unknown> = {}) => {
  const n = `${++seq}-${crypto.randomUUID().slice(0, 8)}`;
  return { lane: "work", repo: "owner/main", path: `p/${n}`, title: "T", prompt: "P", idempotency_key: `mx-${n}`, flow: "v3", ...over };
};

beforeEach(async () => {
  await env.DB.prepare("UPDATE jobs SET state = 'done', lease_expires_at = NULL, claimed_by = NULL WHERE state NOT IN ('done', 'dead', 'failed')").run();
});

describe("multi-repo edge cases", () => {
  it("AC-2.1 a list sent on qualify replaces the one set at create", async () => {
    const d = await makeDevice("work");
    const j = (await (await personCall("POST", "/jobs", body({ related_repos: ["o/a"] }))).json()) as Job;
    await personCall("POST", `/jobs/${j.id}/submit`);
    await deviceCall(d, "POST", "/queue/claim", { stage: "qualifying" });
    const r = await deviceCall(d, "POST", `/queue/${j.id}/qualify`, { handoff: "h", brief: "b", agent: "ops-builder", tier: "sonnet", mode: "light", reasoning: "r", related_repos: ["o/b"] });
    expect(((await r.json()) as Job).related_repos).toEqual(["o/b"]);
  });

  it("AC-1.3 the primary repo is rejected whatever its case", async () => {
    expect((await personCall("POST", "/jobs", body({ related_repos: ["Owner/Main"] }))).status).toBe(422);
  });

  it("AC-2.2 pr_urls sent alone to report leaves pr_url unchanged", async () => {
    const d = await makeDevice("work");
    const j = (await (await personCall("POST", "/jobs", body())).json()) as Job;
    await personCall("POST", `/jobs/${j.id}/submit`);
    await deviceCall(d, "POST", "/queue/claim", { stage: "qualifying" });
    await deviceCall(d, "POST", `/queue/${j.id}/qualify`, { handoff: "h", brief: "b", agent: "ops-builder", tier: "sonnet", mode: "light", reasoning: "r" });
    await personCall("POST", `/jobs/${j.id}/approve`, {});
    await deviceCall(d, "POST", "/queue/claim", { stage: "approved" });
    await deviceCall(d, "POST", `/queue/${j.id}/report`, { note: "a", pr_url: "https://github.com/owner/main/pull/1" });
    const out = (await (await deviceCall(d, "POST", `/queue/${j.id}/report`, { note: "b", pr_urls: ["https://github.com/o/a/pull/2"] })).json()) as { pr_url: string; pr_urls: string[] };
    expect(out).toMatchObject({ pr_url: "https://github.com/owner/main/pull/1", pr_urls: ["https://github.com/o/a/pull/2"] });
  });
});
