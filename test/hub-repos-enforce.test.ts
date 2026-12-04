import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { countRows, deviceCall, makeDevice, personCall, type TestDevice } from "./helpers";
import { consoleCall, consoleTurn } from "./console-helpers";

const OK = "milosanokklis-debug/ops-hub";
const OK2 = "milosanokklis-debug/ops-controller";
const BAD = "someone/other";
const LANES = ["personal", "work", "hub"] as const;
const QUALIFY = { handoff: "# Handoff", brief: "Adds it.", agent: "ops-builder", tier: "sonnet", mode: "light", reasoning: "Small." };

let seq = 0;
const key = () => `hre-${++seq}-${crypto.randomUUID().slice(0, 8)}`;
const jobBody = (lane: string, over: Record<string, unknown> = {}) =>
  ({ lane, repo: OK, path: `p/${key()}`, title: "T", prompt: "P", idempotency_key: key(), flow: "v3", ...over });
const projectBody = (lane: string, repos: string[]) => ({ lane, title: "P", proposal: "Build", repos, idempotency_key: key() });

/** 403 not_hub_repo naming `repo`, for a hub lane; the status the other lanes return today otherwise. */
async function expectFor(lane: string, r: Response, otherwise: number, repo = BAD) {
  if (lane !== "hub") return expect(r.status, `${lane}: ${await r.clone().text()}`).toBe(otherwise);
  expect(r.status).toBe(403);
  const e = (await r.json()) as { error: string; detail: string };
  expect(e.error).toBe("not_hub_repo");
  expect(e.detail).toContain(repo);
}

beforeEach(() => env.DB.prepare("UPDATE jobs SET state = 'done', lease_expires_at = NULL, claimed_by = NULL WHERE state NOT IN ('done', 'dead', 'failed')").run());

describe("hub_repos enforcement (v3.38)", () => {
  it.each(LANES)("job create (%s): repo and related_repos outside hub_repos; nothing is stored on hub", async (lane) => {
    for (const over of [{ repo: BAD }, { related_repos: [BAD] }, { related_repos: [OK2, BAD] }]) {
      const b = jobBody(lane, over);
      await expectFor(lane, await personCall("POST", "/jobs", b), 201);
      expect(await countRows("jobs", "idempotency_key = ?", b.idempotency_key)).toBe(lane === "hub" ? 0 : 1);
    }
  });

  it("job create on hub: allowed repos in mixed case pass, also from a hub device", async () => {
    const r = await personCall("POST", "/jobs", jobBody("hub", { repo: "MilosAnokklis-Debug/OPS-Hub", related_repos: ["https://github.com/milosanokklis-debug/Ops-Controller.git"] }));
    expect(r.status).toBe(201);
    const d = await makeDevice("hub");
    expect((await deviceCall(d, "POST", "/jobs", jobBody("hub"))).status).toBe(201);
    await expectFor("hub", await deviceCall(d, "POST", "/jobs", jobBody("hub", { repo: BAD })), 0);
  });

  it.each(LANES)("console job and project create (%s)", async (lane) => {
    const d = await makeDevice(lane);
    const t = await consoleTurn(d);
    for (const over of [{ repo: BAD }, { related_repos: [BAD] }]) {
      const b = jobBody(lane, over);
      await expectFor(lane, await consoleCall(d, "POST", "/console/jobs", b, t), 201);
      expect(await countRows("jobs", "idempotency_key = ?", b.idempotency_key)).toBe(lane === "hub" ? 0 : 1);
    }
    const pb = projectBody(lane, [OK, BAD]);
    await expectFor(lane, await consoleCall(d, "POST", "/console/projects", pb, t), 201);
    expect(await countRows("projects", "idempotency_key = ?", pb.idempotency_key)).toBe(lane === "hub" ? 0 : 1);
  });

  it.each(LANES)("project create, sections and project job (%s)", async (lane) => {
    for (const repos of [[BAD], [OK, BAD]]) {
      const pb = projectBody(lane, repos);
      await expectFor(lane, await personCall("POST", "/projects", pb), 201);
      expect(await countRows("projects", "idempotency_key = ?", pb.idempotency_key)).toBe(lane === "hub" ? 0 : 1);
    }
    const p = await personCall("POST", "/projects", projectBody(lane, [OK.toUpperCase(), OK2]));
    expect(p.status).toBe(201);
    const { id } = (await p.json()) as { id: string };
    const sec = (key: string, over: Record<string, unknown> = {}) => ({ key, title: "T", summary: "S", repo: OK, ...over });
    for (const sections of [[sec("a"), sec("b", { repo: BAD })], [sec("a", { related_repos: [OK2, BAD] })]]) {
      await expectFor(lane, await personCall("PUT", `/projects/${id}/sections`, { sections }), 200);
      if (lane === "hub") expect(await countRows("project_sections", "project_id = ?", id)).toBe(0);
    }
    expect((await personCall("PUT", `/projects/${id}/sections`, { sections: [sec("a", { repo: OK2.toUpperCase() })] })).status).toBe(200);
    for (const over of [{ repo: BAD }, { related_repos: [BAD] }]) {
      const k = key();
      await expectFor(lane, await personCall("POST", `/projects/${id}/jobs`, { title: "J", prompt: "P", idempotency_key: k, ...over }), 201);
      expect(await countRows("jobs", "idempotency_key = ?", `project:${id}:job:${k}`)).toBe(lane === "hub" ? 0 : 1);
    }
  });

  it.each(LANES)("qualify related_repos (%s)", async (lane) => {
    const d: TestDevice = await makeDevice(lane);
    const r = await personCall("POST", "/jobs", jobBody(lane));
    const { id } = (await r.json()) as { id: string };
    expect((await personCall("POST", `/jobs/${id}/submit`)).status).toBe(200);
    expect((await deviceCall(d, "POST", "/queue/claim", { stage: "qualifying" })).status).toBe(200);
    await expectFor(lane, await deviceCall(d, "POST", `/queue/${id}/qualify`, { ...QUALIFY, related_repos: [OK2, BAD] }), 200);
    const row = await env.DB.prepare("SELECT state, related_repos FROM jobs WHERE id = ?").bind(id).first();
    if (lane === "hub") {
      expect(row).toEqual({ state: "qualifying", related_repos: null });
      expect((await deviceCall(d, "POST", `/queue/${id}/qualify`, { ...QUALIFY, related_repos: [OK2.toUpperCase()] })).status).toBe(200);
    }
  });

  it.each(LANES)("proposal create with detail.repo or detail.related_repos (%s)", async (lane) => {
    for (const detail of [{ repo: BAD }, { related_repos: [OK, BAD] }]) {
      const title = key();
      await expectFor(lane, await personCall("POST", "/proposals", { kind: "other", title, lane, detail }), 201);
      expect(await countRows("proposals", "title = ?", title)).toBe(lane === "hub" ? 0 : 1);
    }
    expect((await personCall("POST", "/proposals", { kind: "other", title: key(), lane, detail: { repo: OK.toUpperCase(), related_repos: [OK2] } })).status).toBe(201);
    expect((await personCall("POST", "/proposals", { kind: "add", title: key(), lane })).status).toBe(201);
    const d = await makeDevice(lane);
    await expectFor(lane, await deviceCall(d, "POST", "/proposals", { kind: "other", title: key(), detail: { repo: BAD } }), 201);
  });

  it("a narrowed hub_repos applies at once", async () => {
    expect((await personCall("PATCH", "/settings/hub-repos", { repos: [OK2] })).status).toBe(200);
    await expectFor("hub", await personCall("POST", "/jobs", jobBody("hub")), 0, OK);
    expect((await personCall("POST", "/jobs", jobBody("hub", { repo: OK2 }))).status).toBe(201);
    await personCall("PATCH", "/settings/hub-repos", { repos: [OK, OK2, "milosanokklis-debug/ops-pc-agents", "milosanokklis-debug/personal-planner"] });
  });
});
