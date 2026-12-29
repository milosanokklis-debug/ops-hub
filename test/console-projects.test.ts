import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import worker from "../src/index";
import { countRows, deviceCall, deviceReq, makeDevice, personCall, type TestDevice } from "./helpers";
import { changedBefore, consoleCall, consoleTurn, resetConsoles } from "./console-helpers";
import { body, newProject, sec, type Project } from "./project-helpers";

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

interface Job { id: string; state: string; drive: string; project_id: string; project_role: string; board_id: string; created_by: string; repo: string }

const refusal = async (r: Response) => [r.status, ((await r.json()) as { error: string }).error];
const jobBody = (extra: Record<string, unknown> = {}) => ({ title: "Fix it", prompt: "do", idempotency_key: crypto.randomUUID(), ...extra });
const set = (id: string, to: string) => env.DB.prepare(`UPDATE projects SET ${to} WHERE id = ?`).bind(id).run();
const jobsOf = (id: string) => countRows("jobs", "project_id = ? AND project_role = 'change'", id);

describe("a lane console creates a job in a project (v3.112)", () => {
  const add = (id: string, token: string, extra: Record<string, unknown> = {}, d = w) => consoleCall(d, "POST", `/console/projects/${id}/jobs`, jobBody(extra), token);

  it("an owner turn creates it in a classic and in a managed project, shown on that board", async () => {
    const t = await consoleTurn(w);
    for (const extra of [{}, { mode: "managed", goal: "G" }]) {
      const proj = await newProject(extra);
      for (const drive of ["plan", "auto"]) {
        const r = await add(proj.id, t, { drive });
        expect(r.status).toBe(201);
        const job = (await r.json()) as Job;
        expect(job).toMatchObject({ state: "qualifying", drive, project_id: proj.id, project_role: "change", board_id: proj.id, created_by: "console:work" });
        const board = (await (await personCall("GET", `/boards/${proj.id}`)).json()) as { jobs: Record<string, { id: string }[]> };
        expect(board.jobs.qualifying.map((j) => j.id)).toContain(job.id);
      }
    }
  });

  it("the same idempotency key makes one job", async () => {
    const t = await consoleTurn(w);
    const proj = await newProject();
    const same = { idempotency_key: "once" };
    const [a, b] = [await add(proj.id, t, same), await add(proj.id, t, same)];
    expect([a.status, b.status]).toEqual([201, 200]);
    expect(((await b.json()) as Job).id).toBe(((await a.json()) as Job).id);
    expect(await jobsOf(proj.id)).toBe(1);
  });

  it("refuses an event turn, another lane, a project console, an unknown project and one that is done, archived or a workspace", async () => {
    const proj = await newProject();
    expect(await refusal(await add(proj.id, await consoleTurn(w, "event")))).toEqual([403, "forbidden"]);
    const t = await consoleTurn(w);
    expect(await refusal(await add((await newProject({ lane: "personal" })).id, t))).toEqual([403, "wrong_lane"]);
    expect(await refusal(await add("nope", t))).toEqual([404, "not_found"]);
    const space = await newProject({ kind: "workspace", repos: [] });
    const [done, archived] = [await newProject(), await newProject()];
    await set(done.id, "state = 'done'");
    await set(archived.id, "state = 'archived'");
    for (const [id, reason] of [[done.id, "done"], [archived.id, "archived"], [space.id, "workspace"]]) {
      const r = await add(id, t);
      expect(r.status, reason).toBe(409);
      expect(await r.json()).toMatchObject({ error: "bad_state", detail: expect.stringContaining(reason) });
    }

    await resetConsoles();
    const { terminal } = (await (await personCall("POST", `/projects/${proj.id}/console`, {})).json()) as { terminal: number };
    await personCall("POST", `/consoles/work/messages?terminal=${terminal}`, { text: "go" });
    const own = ((await (await consoleCall(w, "POST", "/console/claim", { terminal })).json()) as { token: string }).token;
    expect(await refusal(await add(proj.id, own))).toEqual([403, "wrong_project"]);
    for (const p of [proj, done, archived, space]) expect(await jobsOf(p.id)).toBe(0);
  });

  it("a project that approves itself takes a PLAN job only, sent or inherited", async () => {
    const t = await consoleTurn(w);
    const [auto, started, limited] = [await newProject(), await newProject({ mode: "managed", goal: "G" }), await newProject({ mode: "managed", goal: "G" })];
    await set(auto.id, "state = 'active', drive = 'auto'");
    await set(started.id, "state = 'active'");
    await set(limited.id, `limits = '{"version":1,"rules":{},"notes":[]}'`);
    for (const [id, extra] of [[auto.id, {}], [auto.id, { drive: "auto" }], [started.id, { drive: "auto" }], [limited.id, { drive: "auto" }]] as const) {
      const r = await add(id, t, extra);
      expect(r.status).toBe(403);
      expect(await r.json()).toMatchObject({ error: "forbidden", detail: expect.stringMatching(/drive plan.*approve it outside the project/) });
      expect(await jobsOf(id)).toBe(0);
    }
    for (const [id, extra] of [[auto.id, { drive: "plan" }], [started.id, {}], [limited.id, { drive: "plan" }]] as const) {
      const r = await add(id, t, extra);
      expect(r.status).toBe(201);
      expect(await r.json()).toMatchObject({ drive: "plan", project_id: id });
    }
  });

  it("writes nothing when the project ends or starts to approve itself between the read and the write", async () => {
    const t = await consoleTurn(w);
    for (const to of ["state = 'done'", "drive = 'auto'"]) {
      const proj = await newProject();
      const req = await deviceReq(w, "POST", `/console/projects/${proj.id}/jobs`, jobBody({ drive: "auto" }));
      req.headers.set("X-Console-Token", t);
      const ctx = createExecutionContext();
      const r = await worker.fetch(req, { ...env, DB: changedBefore(/^INSERT INTO jobs/, () => set(proj.id, to)) }, ctx);
      await waitOnExecutionContext(ctx);
      expect(await refusal(r), to).toEqual([409, "bad_state"]);
      expect(await jobsOf(proj.id)).toBe(0);
    }
  });

  it("the hub lane keeps its repo list", async () => {
    const h = await makeDevice("hub");
    const proj = await newProject({ lane: "hub", repos: ["milosanokklis-debug/ops-hub"] });
    const t = await consoleTurn(h);
    expect(await refusal(await add(proj.id, t, { repo: "someone/else" }, h))).toEqual([403, "not_hub_repo"]);
    expect(await refusal(await add(proj.id, t, { related_repos: ["someone/else"] }, h))).toEqual([403, "not_hub_repo"]);
    expect((await add(proj.id, t, {}, h)).status).toBe(201);
  });

  it("a person and a device add jobs as before, also AUTO ones in an AUTO project and to a done project", async () => {
    const [auto, done] = [await newProject(), await newProject()];
    await set(auto.id, "state = 'active', drive = 'auto'");
    await set(done.id, "state = 'done'");
    for (const id of [auto.id, done.id]) {
      expect((await personCall("POST", `/projects/${id}/jobs`, jobBody())).status).toBe(201);
      expect((await deviceCall(w, "POST", `/projects/${id}/jobs`, jobBody())).status).toBe(201);
    }
  });
});

describe("a lane console reads one project (v3.112)", () => {
  it("in any turn: sections with their state, jobs and the last 50 changes; another lane 403, unknown 404", async () => {
    const proj = await newProject();
    expect((await personCall("PUT", `/projects/${proj.id}/sections`, { sections: [sec("a"), sec("b", ["a"])] })).status).toBe(200);
    await env.DB.batch(Array.from({ length: 60 }, (_, i) =>
      env.DB.prepare("INSERT INTO project_changes (project_id, kind, text, actor, created_at) VALUES (?, 'note', ?, 'x', '2026-12-10T10:00:00.000Z')").bind(proj.id, `n${i}`)));
    for (const kind of ["owner", "event"] as const) {
      const t = await consoleTurn(w, kind);
      const r = await consoleCall(w, "GET", `/console/projects/${proj.id}`, undefined, t);
      expect(r.status).toBe(200);
      const got = (await r.json()) as Project;
      const site = (await (await personCall("GET", `/projects/${proj.id}`)).json()) as Project;
      expect(got).toEqual({ ...site, changes: site.changes.slice(-50) });
      expect(got.sections.map((s) => [s.key, s.state])).toEqual([["a", "ready"], ["b", "blocked"]]);
      expect(got.jobs).toHaveLength(1);
      expect(got.changes).toHaveLength(50);
    }
    const t = await consoleTurn(w);
    expect(await refusal(await consoleCall(w, "GET", `/console/projects/${(await newProject({ lane: "personal" })).id}`, undefined, t))).toEqual([403, "wrong_lane"]);
    expect((await consoleCall(w, "GET", "/console/projects/nope", undefined, t)).status).toBe(404);
  });
});
