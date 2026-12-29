import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { makeDevice, type TestDevice } from "./helpers";
import { consoleCall, consoleTurn, resetConsoles } from "./console-helpers";
import { body, newProject, type Project } from "./project-helpers";

let w: TestDevice;
let p: TestDevice;
beforeEach(async () => {
  await resetConsoles();
  w = await makeDevice("work");
  p = await makeDevice("personal");
});

describe("console projects (v3.36)", () => {
  it("a personal console turn starts a PLAN project with its qualifying planning job, as console:personal", async () => {
    const t = await consoleTurn(p);
    const b = body({ lane: "personal", repos: ["a/b"] });
    const r = await consoleCall(p, "POST", "/console/projects", b, t);
    expect(r.status).toBe(201);
    const proj = (await r.json()) as Project & { created_by: string };
    expect(proj).toMatchObject({ lane: "personal", drive: "plan", created_by: "console:personal" });
    expect(proj.jobs).toMatchObject([{ project_role: "plan", state: "qualifying" }]);
  });

  it("a project a console makes managed keeps its goal and waits in PLAN drive for the owner's start", async () => {
    const t = await consoleTurn(w);
    const r = await consoleCall(w, "POST", "/console/projects", body({ mode: "managed", goal: " One place for all grades " }), t);
    expect(r.status).toBe(201);
    const { id } = (await r.json()) as Project;
    const stored = await env.DB.prepare("SELECT mode, goal, drive, state, created_by FROM projects WHERE id = ?").bind(id).first();
    expect(stored).toEqual({ mode: "managed", goal: "One place for all grades", drive: "plan", state: "planning", created_by: "console:work" });
    const blank = body({ mode: "managed", goal: " " });
    expect((await consoleCall(w, "POST", "/console/projects", blank, t)).status).toBe(422);
    expect(await env.DB.prepare("SELECT id FROM projects WHERE idempotency_key = ?").bind(blank.idempotency_key).first()).toBeNull();
  });

  it("a body for the other lane is 403 wrong_lane and writes no project", async () => {
    const t = await consoleTurn(w);
    const b = body({ lane: "personal" });
    const r = await consoleCall(w, "POST", "/console/projects", b, t);
    expect(r.status).toBe(403);
    expect(((await r.json()) as { error: string }).error).toBe("wrong_lane");
    expect(await env.DB.prepare("SELECT id FROM projects WHERE idempotency_key = ?").bind(b.idempotency_key).first()).toBeNull();
  });

  it("GET returns only the console's lane, and ?lane= of the other lane is 403", async () => {
    const mine = await newProject({ lane: "work" });
    const other = await newProject({ lane: "personal" });
    const t = await consoleTurn(w);
    const r = await consoleCall(w, "GET", "/console/projects", undefined, t);
    expect(r.status).toBe(200);
    const ids = ((await r.json()) as { id: string }[]).map((x) => x.id);
    expect(ids).toContain(mine.id);
    expect(ids).not.toContain(other.id);
    expect((await consoleCall(w, "GET", "/console/projects?lane=personal", undefined, t)).status).toBe(403);
  });

  it("a missing or wrong turn token is 401", async () => {
    await consoleTurn(w);
    expect((await consoleCall(w, "GET", "/console/projects")).status).toBe(401);
    expect((await consoleCall(w, "POST", "/console/projects", body(), "nope")).status).toBe(401);
  });
});
