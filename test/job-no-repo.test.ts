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
