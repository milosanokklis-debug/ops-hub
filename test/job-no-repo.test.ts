import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { deviceCall, makeDevice, personCall } from "./helpers";
import { consoleCall, consoleTurn } from "./console-helpers";

interface Job { id: string; repo: string | null; repos?: string[]; related_repos?: string[]; state: string }

let seq = 0;
const key = () => `nr-${++seq}-${crypto.randomUUID().slice(0, 8)}`;
const body = (over: Record<string, unknown> = {}) => {
  const b: Record<string, unknown> = { lane: "personal", repo: "owner/main", path: ".", title: "T", prompt: "P", idempotency_key: key(), flow: "v3", ...over };
  for (const k of Object.keys(b)) if (b[k] === undefined) delete b[k];
  return b;
};

beforeEach(() => env.DB.prepare("UPDATE jobs SET state = 'done', lease_expires_at = NULL, claimed_by = NULL WHERE state NOT IN ('done', 'dead', 'failed')").run());

describe("a v3 job without a repo (v3.51)", () => {
  it("a device creates one on /jobs and /console/jobs; reads show repo null and no repos", async () => {
    const d = await makeDevice("personal");
    const t = await consoleTurn(d);
    for (const r of [await deviceCall(d, "POST", "/jobs", body({ repo: undefined })), await consoleCall(d, "POST", "/console/jobs", body({ repo: undefined }), t)]) {
      expect(r.status, await r.clone().text()).toBe(201);
      const j = (await r.json()) as Job;
      expect(j).toMatchObject({ repo: null, repos: [], related_repos: [] });
      const got = (await (await personCall("GET", `/jobs/${j.id}`)).json()) as Job;
      expect(got).toMatchObject({ repo: null, repos: [] });
      const list = (await (await personCall("GET", "/jobs?fields=summary&state=draft&limit=1000")).json()) as { jobs: Job[] };
      expect(list.jobs.find((x) => x.id === j.id)?.repo).toBeNull();
    }
  });

  it("related_repos without a repo is 422", async () => {
    const r = await personCall("POST", "/jobs", body({ repo: undefined, related_repos: ["owner/api"] }));
    expect(r.status).toBe(422);
    expect(await r.text()).toContain("related_repos needs a repo");
  });

  it("a v1 job still needs a repo", async () => {
    expect((await personCall("POST", "/jobs", body({ repo: undefined, flow: "v1" }))).status).toBe(422);
  });

  it("a job with a repo reads as before", async () => {
    const j = (await (await personCall("POST", "/jobs", body({ related_repos: ["owner/api"] }))).json()) as Job;
    expect(j).toMatchObject({ repo: "owner/main", repos: ["owner/main", "owner/api"], related_repos: ["owner/api"] });
  });
});

const QUALIFY = { handoff: "# Handoff", brief: "Adds it.", agent: "ops-builder", tier: "sonnet", mode: "light", reasoning: "Small." };
const HUB_OK = "milosanokklis-debug/ops-hub";
const HUB_OK2 = "milosanokklis-debug/ops-controller";

/** A job of `lane` claimed for qualifying by a fresh device of that lane. */
async function qualifying(lane: "personal" | "hub", over: Record<string, unknown> = {}) {
  const d = await makeDevice(lane);
  const j = (await (await personCall("POST", "/jobs", body({ lane, ...over }))).json()) as Job;
  expect((await personCall("POST", `/jobs/${j.id}/submit`)).status).toBe(200);
  expect((await deviceCall(d, "POST", "/queue/claim", { stage: "qualifying" })).status).toBe(200);
  return { d, id: j.id };
}

describe("qualify sets the main repo of a job without one (v3.51)", () => {
  it("records repo and related_repos", async () => {
    const { d, id } = await qualifying("personal", { repo: undefined });
    const r = await deviceCall(d, "POST", `/queue/${id}/qualify`, { ...QUALIFY, repo: "https://github.com/me/site", related_repos: ["me/api"] });
    expect(r.status, await r.clone().text()).toBe(200);
    expect((await r.json()) as Job).toMatchObject({ repo: "me/site", related_repos: ["me/api"], repos: ["me/site", "me/api"], state: "awaiting_approval" });
  });

  it("related_repos must not repeat the picked repo", async () => {
    const { d, id } = await qualifying("personal", { repo: undefined });
    expect((await deviceCall(d, "POST", `/queue/${id}/qualify`, { ...QUALIFY, repo: "me/site", related_repos: ["Me/Site"] })).status).toBe(422);
  });

  it("on the hub lane a repo outside hub_repos is 403 not_hub_repo and nothing is stored", async () => {
    const { d, id } = await qualifying("hub", { repo: undefined });
    for (const over of [{ repo: "someone/other" }, { repo: HUB_OK, related_repos: ["someone/other"] }]) {
      const r = await deviceCall(d, "POST", `/queue/${id}/qualify`, { ...QUALIFY, ...over });
      expect(r.status).toBe(403);
      expect(((await r.json()) as { error: string }).error).toBe("not_hub_repo");
    }
    expect(await env.DB.prepare("SELECT repo, state FROM jobs WHERE id = ?").bind(id).first()).toEqual({ repo: "", state: "qualifying" });
    expect((await deviceCall(d, "POST", `/queue/${id}/qualify`, { ...QUALIFY, repo: HUB_OK, related_repos: [HUB_OK2] })).status).toBe(200);
  });

  it("a job with a repo keeps it: another repo is 409, the same one passes", async () => {
    const { d, id } = await qualifying("personal");
    const r = await deviceCall(d, "POST", `/queue/${id}/qualify`, { ...QUALIFY, repo: "owner/other" });
    expect(r.status).toBe(409);
    expect(await r.text()).toContain("the job's main repo is set");
    const ok = await deviceCall(d, "POST", `/queue/${id}/qualify`, { ...QUALIFY, repo: "OWNER/Main" });
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as Job).repo).toBe("owner/main");
  });
});

describe("approval needs a main repo (v3.51)", () => {
  it("a job qualified without a repo is 409 no_repo and stays awaiting_approval; a later qualify with a repo lets it pass", async () => {
    const { d, id } = await qualifying("personal", { repo: undefined });
    expect((await deviceCall(d, "POST", `/queue/${id}/qualify`, QUALIFY)).status).toBe(200);
    const r = await personCall("POST", `/jobs/${id}/approve`, {});
    expect(r.status).toBe(409);
    const e = (await r.json()) as { error: string; detail: string };
    expect(e).toEqual({ error: "no_repo", detail: "the job has no main repo; qualify it again with a repo" });
    expect(((await (await personCall("GET", `/jobs/${id}`)).json()) as Job).state).toBe("awaiting_approval");
    expect((await personCall("POST", `/jobs/${id}/reject`, { note: "pick a repo" })).status).toBe(200);
    expect((await deviceCall(d, "POST", "/queue/claim", { stage: "qualifying" })).status).toBe(200);
    expect((await deviceCall(d, "POST", `/queue/${id}/qualify`, { ...QUALIFY, repo: "me/site" })).status).toBe(200);
    const ok = await personCall("POST", `/jobs/${id}/approve`, {});
    expect(ok.status).toBe(200);
    expect((await ok.json()) as Job).toMatchObject({ state: "approved", repo: "me/site" });
  });
});

describe("readers of a job without a repo (v3.51)", () => {
  it("a qualifier run of it records repo null, not an empty name", async () => {
    const { d, id } = await qualifying("personal", { repo: undefined });
    const r = await deviceCall(d, "POST", "/runs", { run_key: `nr-${id}`, role: "qualifier", job_id: id, started_at: new Date(Date.now() - 60_000).toISOString() });
    expect(r.status).toBe(200);
    expect(((await r.json()) as { repo: string | null }).repo).toBeNull();
  });
});

describe("v3.58 end to end: a hub job without a repo gets one from the Qualifier", () => {
  it("draft -> qualifying -> no repo is 409 no_repo; outside hub_repos is 403; a hub repo makes it approvable and claimable", async () => {
    const { d, id } = await qualifying("hub", { repo: undefined });
    expect(await env.DB.prepare("SELECT repo, state FROM jobs WHERE id = ?").bind(id).first()).toEqual({ repo: "", state: "qualifying" });
    expect((await deviceCall(d, "POST", `/queue/${id}/qualify`, QUALIFY)).status).toBe(200);
    const noRepo = await personCall("POST", `/jobs/${id}/approve`, {});
    expect(noRepo.status).toBe(409);
    expect(((await noRepo.json()) as { error: string }).error).toBe("no_repo");
    expect((await personCall("POST", `/jobs/${id}/reject`, { note: "pick a repo" })).status).toBe(200);
    expect((await deviceCall(d, "POST", "/queue/claim", { stage: "qualifying" })).status).toBe(200);
    const outside = await deviceCall(d, "POST", `/queue/${id}/qualify`, { ...QUALIFY, repo: "someone/else" });
    expect(outside.status).toBe(403);
    expect(((await outside.json()) as { error: string }).error).toBe("not_hub_repo");
    expect((await deviceCall(d, "POST", `/queue/${id}/qualify`, { ...QUALIFY, repo: HUB_OK })).status).toBe(200);
    const ok = await personCall("POST", `/jobs/${id}/approve`, {});
    expect(ok.status).toBe(200);
    expect((await ok.json()) as Job).toMatchObject({ state: "approved", repo: HUB_OK });
    const claimed = await deviceCall(d, "POST", "/queue/claim", { stage: "approved" });
    expect(claimed.status).toBe(200);
    expect(((await claimed.json()) as Job).id).toBe(id);
  });
});
