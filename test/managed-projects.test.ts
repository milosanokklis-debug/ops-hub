import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { auditorsLoop } from "../src/loops/auditors";
import { projectsLoop } from "../src/projects";
import { accessToken, countRows, deviceCall, makeDevice, personCall, type TestDevice } from "./helpers";
import { body, newProject, sec, type Project } from "./project-helpers";

type Managed = Project & { mode: string; goal: string | null };
let work: TestDevice;
beforeAll(async () => {
  work = await makeDevice("work");
});

const managed = async (extra: Record<string, unknown> = {}) => (await newProject({ mode: "managed", ...extra })) as Managed;
const get = async (id: string) => (await (await personCall("GET", `/projects/${id}`)).json()) as Managed;
const patch = (id: string, b: unknown) => personCall("PATCH", `/projects/${id}`, b);
const devicePatch = (id: string, b: unknown) => deviceCall(work, "PATCH", `/projects/${id}`, b);
const start = (id: string) => personCall("POST", `/projects/${id}/state`, { state: "active" });
const plan = async (id: string) => expect((await personCall("PUT", `/projects/${id}/sections`, { sections: [sec("a")] })).status).toBe(200);
const refusal = async (r: Response) => ({ status: r.status, ...((await r.json()) as { error: string; detail: string }) });

describe("project mode and goal (v3.103)", () => {
  it("a project is classic without a goal by default; mode and goal are stored, trimmed and read back", async () => {
    const old = (await newProject()) as Managed;
    expect([old.mode, old.goal]).toEqual(["classic", null]);
    const p = await managed({ goal: "  Ship it  " });
    expect([p.mode, p.goal]).toEqual(["managed", "Ship it"]);
    const list = (await (await deviceCall(work, "GET", "/projects")).json()) as Managed[];
    const row = (id: string) => list.find((x) => x.id === id)!;
    expect([row(p.id).mode, row(p.id).goal]).toEqual(["managed", "Ship it"]);
    expect([row(old.id).mode, row(old.id).goal]).toEqual(["classic", null]);
  });

  it("refuses a bad mode or goal, and a managed workspace, with 422", async () => {
    for (const b of [{ mode: "other" }, { mode: null }, { goal: "  " }, { goal: "" }, { goal: 1 }, { goal: "x".repeat(4001) }, { kind: "workspace", repos: [], mode: "managed" }]) {
      expect((await personCall("POST", "/projects", body(b))).status, JSON.stringify(b).slice(0, 60)).toBe(422);
    }
    const p = await managed();
    for (const b of [{}, { goal: " " }, { goal: null }, { mode: "other" }, { state: "active" }]) expect((await patch(p.id, b)).status, JSON.stringify(b)).toBe(422);
    expect((await personCall("POST", "/projects", body({ goal: "x".repeat(4000) }))).status).toBe(201);
  });

  it("a managed project with a section but no goal does not start, it starts once a goal is set", async () => {
    const p = await managed();
    await plan(p.id);
    const no = await refusal(await start(p.id));
    expect([no.status, no.error]).toEqual([409, "bad_state"]);
    expect(no.detail).toContain("goal");
    expect((await get(p.id)).state).toBe("planning");
    expect((await devicePatch(p.id, { goal: "Ship it" })).status).toBe(200);
    expect((await start(p.id)).status).toBe(200);
    expect((await get(p.id)).state).toBe("active");
  });

  it("a goal does not replace the section a start needs", async () => {
    const no = await refusal(await start((await managed({ goal: "g" })).id));
    expect(no.status).toBe(409);
    expect(no.detail).toContain("section");
  });

  it("a device sets the goal only while planning, and never the mode or the label", async () => {
    const p = await managed({ goal: "first" });
    expect((await devicePatch(p.id, { goal: "second" })).status).toBe(200);
    for (const b of [{ mode: "classic" }, { label: "x" }, { goal: "third", mode: "classic" }, { goal: "third", label: "x" }]) {
      expect((await refusal(await devicePatch(p.id, b))).status, JSON.stringify(b)).toBe(403);
    }
    expect((await deviceCall(await makeDevice("personal"), "PATCH", `/projects/${p.id}`, { goal: "other lane" })).status).toBe(403);
    await plan(p.id);
    expect((await start(p.id)).status).toBe(200);
    expect((await refusal(await devicePatch(p.id, { goal: "third" }))).status).toBe(403);
    expect(await get(p.id)).toMatchObject({ mode: "managed", goal: "second" });
    expect((await patch(p.id, { goal: "third" })).status).toBe(200);
    expect((await get(p.id)).goal).toBe("third");
  });

  it("only the owner changes the goal, the limits or writes a message once a managed project started: a service token is 403", async () => {
    const other = await accessToken({ sub: "", common_name: "other.access" });
    const as = (method: string, path: string, b: unknown) => personCall(method, path, b, other);
    const p = await managed({ goal: "first" });
    expect((await as("PATCH", `/projects/${p.id}`, { goal: "while planning" })).status).toBe(200);
    await plan(p.id);
    expect((await start(p.id)).status).toBe(200);
    for (const state of ["active", "paused", "done"]) {
      await env.DB.prepare("UPDATE projects SET state = ? WHERE id = ?").bind(state, p.id).run();
      for (const b of [{ goal: "theirs" }, { goal: "theirs", label: "x" }, { limits: { rules: { money: "allow" } } }]) {
        expect(await refusal(await as("PATCH", `/projects/${p.id}`, b)), `${state} ${JSON.stringify(b)}`).toMatchObject({ status: 403, error: "forbidden" });
      }
      expect(await refusal(await as("POST", `/boards/${p.id}/messages`, { text: "do it" }))).toMatchObject({ status: 403, error: "forbidden" });
    }
    expect(await get(p.id)).toMatchObject({ goal: "while planning", limits: null, label: null });
    expect(await countRows("board_entries", "board_id = ?", p.id)).toBe(0);

    expect((await as("PATCH", `/projects/${p.id}`, { label: "x" })).status).toBe(200);
    expect((await patch(p.id, { goal: "mine", limits: { rules: { money: "allow" } } })).status).toBe(200);
    expect((await personCall("POST", `/boards/${p.id}/messages`, { text: "do it" })).status).toBe(201);
    expect((await get(p.id)).goal).toBe("mine");
  });

  it("only the owner moves a started managed project back to planning, where its goal is open again", async () => {
    const other = await accessToken({ sub: "", common_name: "other.access" });
    const p = await managed({ goal: "first" });
    await plan(p.id);
    expect((await start(p.id)).status).toBe(200);
    const back = (id: string, token?: string) => personCall("POST", `/projects/${id}/state`, { state: "planning" }, token);
    expect(await refusal(await back(p.id, other))).toMatchObject({ status: 403, error: "forbidden" });
    expect((await personCall("POST", `/projects/${p.id}/state`, { state: "paused" }, other)).status).toBe(200);
    expect(await refusal(await back(p.id, other))).toMatchObject({ status: 403, error: "forbidden" });
    expect((await get(p.id)).state).toBe("paused");
    expect((await back(p.id)).status).toBe(200);
    const classic = await newProject();
    await plan(classic.id);
    expect((await start(classic.id)).status).toBe(200);
    expect((await back(classic.id, other)).status).toBe(200);
  });

  it("a service token still sets the goal of a started classic project", async () => {
    const p = await newProject();
    await plan(p.id);
    expect((await start(p.id)).status).toBe(200);
    expect((await personCall("PATCH", `/projects/${p.id}`, { goal: "g" }, await accessToken({ sub: "", common_name: "other.access" }))).status).toBe(200);
  });

  it("a person changes the mode only while planning, and never makes a workspace managed", async () => {
    const p = await managed();
    expect((await patch(p.id, { mode: "classic" })).status).toBe(200);
    await plan(p.id);
    expect((await start(p.id)).status).toBe(200);
    expect(await refusal(await patch(p.id, { mode: "managed", goal: "g" }))).toMatchObject({ status: 409, error: "bad_state" });
    expect(await get(p.id)).toMatchObject({ mode: "classic", goal: null });
    const ws = await newProject({ kind: "workspace", repos: [] });
    await personCall("POST", `/projects/${ws.id}/state`, { state: "planning" });
    expect((await patch(ws.id, { mode: "managed" })).status).toBe(422);
  });

  it("logs each change once; one request may change all three", async () => {
    const p = await managed();
    const before = await countRows("project_changes", "project_id = ?", p.id);
    const r = (await (await patch(p.id, { label: "Big", goal: "Ship it", mode: "classic" })).json()) as Managed & { label: string };
    expect([r.label, r.goal, r.mode]).toEqual(["big", "Ship it", "classic"]);
    const texts = r.changes.slice(before).map((c) => c.text);
    expect(texts).toEqual(["label none -> big", "goal set: Ship it", "mode managed -> classic"]);
  });

  it("a classic project without a goal starts, runs its section, asks for the final check and finishes", async () => {
    const p = await newProject();
    await plan(p.id);
    expect((await start(p.id)).status).toBe(200);
    const t = Date.now();
    await projectsLoop(env.DB, t);
    const running = await get(p.id);
    expect(running.sections[0].state).toBe("active");
    await env.DB.prepare("UPDATE jobs SET state = 'done' WHERE id = ?").bind(running.sections[0].job!.id).run();
    await projectsLoop(env.DB, t + 60_000);
    expect(await get(p.id)).toMatchObject({ state: "active", verify_requested_at: expect.any(String) });
    expect((await personCall("POST", `/projects/${p.id}/finish`, { proof: "ok" })).status).toBe(200);
    expect((await get(p.id)).state).toBe("done");
  });

  it("the hub-improver's proposal still makes a classic project and cannot name a mode", async () => {
    const at = Date.parse("2026-12-01T10:00:00.000Z");
    await env.DB.prepare("UPDATE improvement_agents SET enabled = key = 'hub-improver', next_run_at = ?").bind(new Date(at).toISOString()).run();
    await auditorsLoop(env.DB, at);
    const hub = await makeDevice("hub");
    const { id } = (await (await deviceCall(hub, "POST", "/queue/claim", { stage: "audit" })).json()) as { id: string };
    const b = { title: "T", proposal: "P", repos: ["milosanokklis-debug/ops-hub"], idempotency_key: `hub-improver:${id}` };
    expect((await deviceCall(hub, "POST", `/queue/${id}/project`, { ...b, mode: "managed" })).status).toBe(422);
    const r = await deviceCall(hub, "POST", `/queue/${id}/project`, b);
    expect(r.status).toBe(201);
    expect(await r.json()).toMatchObject({ mode: "classic", goal: null, state: "planning" });
  });
});
