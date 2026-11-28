import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { deviceCall, makeDevice, personCall } from "./helpers";

interface Job { id: string; repo: string; state: string; flow?: string; related_repos?: string[]; pr_urls?: string[]; repos?: string[] }

let seq = 0;
const body = (over: Record<string, unknown> = {}) => {
  const n = `${++seq}-${crypto.randomUUID().slice(0, 8)}`;
  return { lane: "work", repo: "owner/main", path: `p/${n}`, title: "T", prompt: "P", idempotency_key: `mr-${n}`, flow: "v3", ...over };
};
const create = (over: Record<string, unknown> = {}) => personCall("POST", "/jobs", body(over));

beforeEach(async () => {
  await env.DB.prepare("UPDATE jobs SET state = 'done', lease_expires_at = NULL, claimed_by = NULL WHERE state NOT IN ('done', 'dead', 'failed')").run();
});

describe("related_repos on create", () => {
  it("AC-1.2 a v3 job lists related_repos, repos with the primary first, and empty pr_urls", async () => {
    const r = await create({ related_repos: ["owner/api", "owner/web"] });
    expect(r.status).toBe(201);
    const j = (await r.json()) as Job;
    expect(j.related_repos).toEqual(["owner/api", "owner/web"]);
    expect(j.repos).toEqual(["owner/main", "owner/api", "owner/web"]);
    expect(j.pr_urls).toEqual([]);
    const listed = ((await (await personCall("GET", "/jobs")).json()) as Job[]).find((x) => x.id === j.id);
    expect(listed).toMatchObject({ related_repos: ["owner/api", "owner/web"], repos: ["owner/main", "owner/api", "owner/web"], pr_urls: [] });
  });

  it("AC-1.3 URLs are normalised and a repeated entry is dropped", async () => {
    const r = await create({ related_repos: ["https://github.com/owner/api.git", "owner/web", "owner/web"] });
    expect(r.status).toBe(201);
    expect(((await r.json()) as Job).related_repos).toEqual(["owner/api", "owner/web"]);
  });

  it.each([
    ["a bare name", ["api"]],
    ["the primary repo", ["owner/main"]],
    ["a non-array", "owner/api"],
    ["a non-string entry", [5]],
    ["more than 5", ["o/a", "o/b", "o/c", "o/d", "o/e", "o/f"]],
    ["a bad url", ["https://gitlab.com/o/r"]],
  ])("AC-1.3 related_repos with %s is 422", async (_n, value) => {
    const r = await create({ related_repos: value });
    expect(r.status).toBe(422);
    expect(JSON.stringify(await r.json())).toContain("related_repos");
  });

  it("AC-1.3 exactly 5 related repos is accepted", async () => {
    expect((await create({ related_repos: ["o/a", "o/b", "o/c", "o/d", "o/e"] })).status).toBe(201);
  });

  it("AC-1.4 a v3 job without related_repos shows an empty list and repos is just the primary", async () => {
    const j = (await (await create()).json()) as Job;
    expect(j.related_repos).toEqual([]);
    expect(j.repos).toEqual(["owner/main"]);
  });

  it("AC-1.4 a v1 job keeps the v1 shape and refuses related_repos", async () => {
    const j = (await (await create({ flow: "v1" })).json()) as Job;
    expect(j.related_repos).toBeUndefined();
    expect(j.pr_urls).toBeUndefined();
    expect(j.repos).toBeUndefined();
    expect((await create({ flow: "v1", related_repos: ["o/a"] })).status).toBe(422);
  });

  it("AC-1.2 a device may create a v3 draft with related_repos", async () => {
    const d = await makeDevice("work");
    const r = await deviceCall(d, "POST", "/jobs", body({ related_repos: ["owner/api"] }));
    expect(r.status).toBe(201);
    expect(((await r.json()) as Job).related_repos).toEqual(["owner/api"]);
  });
});

describe("claim lists every repo", () => {
  it("AC-1.5 the claim response carries repos for the primary and the related repos", async () => {
    const d = await makeDevice("work");
    const j = (await (await create({ related_repos: ["owner/api"] })).json()) as Job;
    await personCall("POST", `/jobs/${j.id}/submit`);
    const r = await deviceCall(d, "POST", "/queue/claim", { stage: "qualifying" });
    expect(r.status).toBe(200);
    const claimed = (await r.json()) as Job;
    expect(claimed.id).toBe(j.id);
    expect(claimed.repos).toEqual(["owner/main", "owner/api"]);
    expect(claimed.related_repos).toEqual(["owner/api"]);
  });
});
