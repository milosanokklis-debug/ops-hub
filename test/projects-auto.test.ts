import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { projectsLoop } from "../src/projects";
import { consoleCall, consoleTurn } from "./console-helpers";
import { deviceCall, makeDevice, personCall, type TestDevice } from "./helpers";
import { newProject, sec, type Project } from "./project-helpers";

// v3.120: a started project always runs in AUTO, and only a person starts one.
const db = env.DB;
let w: TestDevice;
beforeEach(async () => { w = await makeDevice("work"); });

const read = async (id: string) => (await (await personCall("GET", `/projects/${id}`)).json()) as Project;
const setState = (id: string, state: string) => personCall("POST", `/projects/${id}/state`, { state });
async function planned(extra: Record<string, unknown> = {}): Promise<string> {
  const { id } = await newProject(extra);
  expect((await personCall("PUT", `/projects/${id}/sections`, { sections: [sec("a")] })).status).toBe(200);
  return id;
}

describe("only a person starts a project", () => {
  it("a device cannot start a planning project whose drive was left in AUTO", async () => {
    const id = await planned();
    await db.prepare("UPDATE projects SET drive = 'auto' WHERE id = ?").bind(id).run();
    expect((await deviceCall(w, "POST", `/projects/${id}/state`, { state: "active" })).status).toBe(403);
    expect((await read(id)).state).toBe("planning");
  });

  it("a device's resume does not start a project the owner took back to planning in between", async () => {
    const id = await planned();
    expect((await setState(id, "active")).status).toBe(200);
    expect((await setState(id, "paused")).status).toBe(200);
    // The owner's planning and pause land between the device's read of the project and its write.
    const batch = db.batch.bind(db);
    const spy = vi.spyOn(db, "batch").mockImplementationOnce(async (s) => {
      await db.prepare("UPDATE projects SET drive = 'plan' WHERE id = ?").bind(id).run();
      return batch(s);
    });
    try {
      expect((await deviceCall(w, "POST", `/projects/${id}/state`, { state: "active" })).status).toBe(409);
    } finally {
      spy.mockRestore();
    }
    expect(await read(id)).toMatchObject({ state: "paused", drive: "plan" });
  });
});

describe("a job of a project that has not started waits for the owner", () => {
  /** An AUTO change job on a planning project, waiting for approval. */
  async function waiting(createdBy: string): Promise<string> {
    const id = await planned();
    const r = await personCall("POST", `/projects/${id}/jobs`, { title: "t", prompt: "p", repo: "o/main", idempotency_key: crypto.randomUUID() });
    expect(r.status).toBe(201);
    const job = ((await r.json()) as { id: string }).id;
    await db.prepare("UPDATE jobs SET state = 'awaiting_approval', handoff = '# h', agent = 'ops-builder', tier = 'opus', mode = 'light', created_by = ? WHERE id = ?").bind(createdBy, job).run();
    return job;
  }
  const job = (id: string) => db.prepare("SELECT state, drive FROM jobs WHERE id = ?").bind(id).first();

  it("a console event turn and a device with self-approve on are 403, the owner's turn approves", async () => {
    expect((await personCall("PUT", "/settings", { device_self_approve_work: true })).status).toBe(200);
    const id = await waiting(`device:${w.id}`);
    expect((await deviceCall(w, "POST", `/jobs/${id}/approve`, {})).status).toBe(403);
    expect((await consoleCall(w, "POST", `/console/jobs/${id}/approve`, {}, await consoleTurn(w, "event"))).status).toBe(403);
    expect(await job(id)).toEqual({ state: "awaiting_approval", drive: "auto" });
    expect((await consoleCall(w, "POST", `/console/jobs/${id}/approve`, {}, await consoleTurn(w, "owner"))).status).toBe(200);
    expect(await job(id)).toEqual({ state: "approved", drive: "auto" });
  });
});

describe("the jobs of a project", () => {
  it("each job of GET /projects/:id carries its drive, so a dead PLAN job, which the hub never retries, can be told", async () => {
    const id = await planned();
    expect((await setState(id, "active")).status).toBe(200);
    await projectsLoop(db, Date.now());
    const jobs = (await read(id)).jobs as unknown as { project_role: string; drive: string }[];
    expect(jobs.map((j) => [j.project_role, j.drive]).sort()).toEqual([["plan", "plan"], ["section", "auto"]]);
  });
});

describe("the end of a project", () => {
  it("a project left in PLAN after its end is not done directly and gets no second check", async () => {
    const id = await planned({ mode: "managed", goal: "g" });
    expect((await setState(id, "active")).status).toBe(200);
    const t0 = Date.now();
    await projectsLoop(db, t0);
    await db.prepare("UPDATE jobs SET state = 'done', handoff = '# h', closed_at = ? WHERE project_id = ? AND project_role = 'section'").bind(new Date(t0).toISOString(), id).run();
    await projectsLoop(db, t0 + 60_000);
    const checks = async () => (await db.prepare("SELECT c.job_id FROM job_checks c JOIN jobs j ON j.id = c.job_id WHERE j.project_id = ?").bind(id).all()).results;
    expect(await checks()).toHaveLength(1);
    await db.prepare("UPDATE job_checks SET state = 'settled', outcome = 'confirmed' WHERE job_id IN (SELECT id FROM jobs WHERE project_id = ?)").bind(id).run();
    await db.prepare("UPDATE projects SET drive = 'plan' WHERE id = ?").bind(id).run();
    await projectsLoop(db, t0 + 120_000);
    expect((await read(id)).state).toBe("active");
    expect(await checks()).toHaveLength(1);
  });
});
