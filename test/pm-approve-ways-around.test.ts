import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { deviceCall, makeDevice, personCall, type TestDevice } from "./helpers";
import { newProject, sec } from "./project-helpers";

const db = env.DB;
let work: TestDevice;
beforeAll(async () => {
  work = await makeDevice("work");
  await personCall("PUT", "/settings", { device_self_approve_work: false });
});

let n = 0;
/** A job on general-work that waits for the owner's approval. */
async function waiting(state = "awaiting_approval"): Promise<string> {
  const id = `pw-${++n}`;
  await db.prepare(
    `INSERT INTO jobs (id, lane, repo, path, title, prompt, idempotency_key, state, created_at, updated_at, flow, handoff, agent, tier, mode, drive, standing_board, created_by)
     VALUES (?1, 'work', 'o/main', '.', 't', 'p', ?1, ?2, '2026-12-10T10:00:00.000Z', '2026-12-10T10:00:00.000Z', 'v3', '# handoff', 'ops-builder', 'opus', 'light', 'auto', 'general-work', ?3)`,
  ).bind(id, state, `device:${work.id}`).run();
  return id;
}
async function planned(): Promise<string> {
  const p = await newProject({ mode: "managed", goal: "Ship it" });
  expect((await personCall("PUT", `/projects/${p.id}/sections`, { sections: [sec("a")] })).status).toBe(200);
  return p.id;
}
const start = (d: TestDevice, id: string) => deviceCall(d, "POST", `/projects/${id}/state`, { state: "active" });
const move = (id: string, board: string) => deviceCall(work, "POST", `/jobs/${id}/board`, { board_id: board });
const stateOf = (id: string) => db.prepare("SELECT state FROM jobs WHERE id = ?").bind(id).first<string>("state");

describe("no way around the owner's approval through a managed project (v3.109)", () => {
  it("a device gains no approval right through Start: it cannot start a managed project, only a person does", async () => {
    const id = await planned();
    expect((await start(work, id)).status).toBe(403);
    const job = await waiting();
    await db.prepare("UPDATE jobs SET project_id = ?, project_role = 'change', standing_board = NULL WHERE id = ?").bind(id, job).run();
    const approve = async () => (await deviceCall(work, "POST", `/jobs/${job}/approve`, { note: "fits" })).status;
    expect(await approve()).toBe(403);
    expect(await stateOf(job)).toBe("awaiting_approval");
    expect((await personCall("POST", `/projects/${id}/state`, { state: "active" })).status).toBe(200);
    expect(await approve()).toBe(200);
  });

  it("a device does not move a job the owner has not approved into a managed project that was started, whatever its drive", async () => {
    const id = await planned();
    await personCall("POST", `/projects/${id}/state`, { state: "active" });
    for (const project of ["active", "paused"]) {
      await db.prepare("UPDATE projects SET state = ?, drive = 'plan' WHERE id = ?").bind(project, id).run();
      for (const state of ["draft", "qualifying", "needs_answers", "awaiting_approval"]) {
        const job = await waiting(state);
        expect((await move(job, id)).status, `${state} into ${project}`).toBe(403);
        expect(await stateOf(job)).toBe(state);
      }
    }
    expect((await move(await waiting("building"), id)).status).toBe(200);
  });

  it("nor into a managed project in planning that has the owner's limits, which it cannot start either", async () => {
    const id = await planned();
    expect((await personCall("PATCH", `/projects/${id}`, { limits: { rules: { approve: "allow" } } })).status).toBe(200);
    const job = await waiting();
    expect((await move(job, id)).status).toBe(403);
    expect((await start(work, id)).status).toBe(403);
    expect((await deviceCall(work, "POST", `/jobs/${job}/approve`, { note: "fits" })).status).toBe(403);
    expect(await stateOf(job)).toBe("awaiting_approval");
  });
});
