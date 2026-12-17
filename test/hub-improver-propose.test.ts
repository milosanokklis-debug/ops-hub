import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { auditorsLoop } from "../src/loops/auditors";
import { consoleCall, consoleTurn, resetConsoles } from "./console-helpers";
import { countRows, deviceCall, makeDevice, personCall, type TestDevice } from "./helpers";

const T = Date.parse("2026-12-01T10:00:00.000Z");
const db = env.DB;
const REPOS = ["milosanokklis-debug/ops-controller", "milosanokklis-debug/ops-hub"];

async function running(key: string): Promise<{ hub: TestDevice; id: string }> {
  await db.batch([
    db.prepare("DELETE FROM jobs WHERE auditor IS NOT NULL"),
    db.prepare("UPDATE improvement_agents SET enabled = 0, next_run_at = NULL, selftest_state = NULL"),
    db.prepare("UPDATE improvement_agents SET enabled = 1, next_run_at = ? WHERE key = ?").bind(new Date(T).toISOString(), key),
  ]);
  await auditorsLoop(db, T);
  const hub = await makeDevice("hub");
  const r = await deviceCall(hub, "POST", "/queue/claim", { stage: "audit" });
  expect(r.status).toBe(200);
  return { hub, id: ((await r.json()) as { id: string }).id };
}
const body = (id: string, extra: Record<string, unknown> = {}) =>
  ({ title: "Hub Improver: December recommendations", proposal: "## 1. Trim prompts\nWhat/Why: ...", repos: REPOS, idempotency_key: `hub-improver:${id}`, ...extra });
const propose = (d: TestDevice, id: string, extra: Record<string, unknown> = {}) => deviceCall(d, "POST", `/queue/${id}/project`, body(id, extra));

describe("hub-improver proposes one project (v3.65)", () => {
  beforeEach(() => resetConsoles());

  it("test_71c23f27_propose_project: creates one hub-lane PLAN project with its planning job, and the same call returns the same project", async () => {
    const { hub, id } = await running("hub-improver");
    const r = await propose(hub, id);
    expect(r.status).toBe(201);
    const p = (await r.json()) as { id: string; lane: string; state: string; drive: string; repos: string[]; proposal: string; idempotency_key: string; jobs: { project_role: string; state: string }[] };
    expect(p).toMatchObject({ lane: "hub", state: "planning", drive: "plan", repos: REPOS, idempotency_key: `hub-improver:${id}` });
    expect(p.proposal).toContain("Trim prompts");
    expect(p.jobs.map((j) => [j.project_role, j.state])).toEqual([["plan", "qualifying"]]);
    const again = await propose(hub, id, { title: "other" });
    expect(again.status).toBe(200);
    expect(((await again.json()) as { id: string }).id).toBe(p.id);
    expect(await countRows("projects", "idempotency_key = ?", `hub-improver:${id}`)).toBe(1);
  });

  it("test_71c23f27_propose_refusals: refuses other auditors, a builder job, another device, a finished job, a person and a console turn (403)", async () => {
    const other = await running("agent-improver");
    expect((await propose(other.hub, other.id)).status).toBe(403);
    const { hub, id } = await running("hub-improver");
    expect((await propose(await makeDevice("hub"), id)).status).toBe(403);
    expect((await personCall("POST", `/queue/${id}/project`, body(id))).status).toBe(403);
    const turn = await consoleTurn(hub);
    expect((await consoleCall(hub, "POST", `/queue/${id}/project`, body(id), turn)).status).toBe(403);
    await resetConsoles();
    await db.prepare("UPDATE jobs SET auditor = NULL, agent = 'ops-builder' WHERE id = ?").bind(id).run();
    expect((await propose(hub, id)).status).toBe(403);
    await db.prepare("UPDATE jobs SET auditor = 'hub-improver', agent = 'hub-improver', state = 'done' WHERE id = ?").bind(id).run();
    expect((await propose(hub, id)).status).toBe(403);
    expect(await countRows("projects", "idempotency_key IN (?, ?)", `hub-improver:${id}`, `hub-improver:${other.id}`)).toBe(0);
  });

  it("refuses a repo outside hub_repos, a lane, another idempotency key or a bad body, and stores nothing", async () => {
    const { hub, id } = await running("hub-improver");
    const r = await propose(hub, id, { repos: ["someone/not-a-hub-repo"] });
    expect(r.status).toBe(403);
    expect(await r.json()).toMatchObject({ error: "not_hub_repo" });
    for (const extra of [{ lane: "hub" }, { idempotency_key: "hub-improver:other" }, { title: "" }, { proposal: undefined }])
      expect((await propose(hub, id, extra)).status, JSON.stringify(extra)).toBeGreaterThanOrEqual(400);
    expect(await countRows("projects", "idempotency_key = ?", `hub-improver:${id}`)).toBe(0);
  });

  it("keeps the hub-improver: keys for the route: POST /projects refuses them (422)", async () => {
    const r = await personCall("POST", "/projects", { lane: "hub", title: "t", proposal: "p", idempotency_key: "hub-improver:J1" });
    expect(r.status).toBe(422);
    expect(await countRows("projects", "idempotency_key = 'hub-improver:J1'")).toBe(0);
  });
});
