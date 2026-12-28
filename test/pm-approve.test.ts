import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { deviceCall, makeDevice, personCall, type TestDevice } from "./helpers";
import { tick } from "./loop-helpers";
import { newProject } from "./project-helpers";

const db = env.DB;
let work: TestDevice;
let hub: TestDevice;
beforeAll(async () => {
  work = await makeDevice("work");
  hub = await makeDevice("hub");
  await personCall("PUT", "/settings", { device_self_approve_work: false, device_self_approve_hub: false });
});

interface Seed { mode?: string; state?: string; drive?: string; approve?: "ask" | "allow"; jobDrive?: string; createdBy?: string }
let n = 0;
/** A job waiting for approval in a project of the work lane. */
async function waiting(s: Seed = {}): Promise<{ project: string; job: string }> {
  const p = await newProject({ mode: s.mode ?? "managed", goal: "Ship it" });
  await db.prepare("DELETE FROM jobs WHERE project_id = ?").bind(p.id).run();
  await db.prepare("UPDATE projects SET state = ?, drive = ?, limits = ? WHERE id = ?")
    .bind(s.state ?? "active", s.drive ?? "auto", s.approve ? JSON.stringify({ version: 1, rules: { approve: s.approve }, notes: [] }) : null, p.id).run();
  return { project: p.id, job: await jobRow({ project: p.id, drive: s.jobDrive, createdBy: s.createdBy }) };
}
async function jobRow(s: { project?: string; board?: string; lane?: string; drive?: string; createdBy?: string }): Promise<string> {
  const id = `pa-${++n}`;
  await db.prepare(
    `INSERT INTO jobs (id, lane, repo, path, title, prompt, idempotency_key, state, created_at, updated_at, flow, handoff, agent, tier, mode, drive, project_id, project_role, standing_board, created_by)
     VALUES (?1, ?2, 'o/main', '.', 't', 'p', ?1, 'awaiting_approval', '2026-12-10T10:00:00.000Z', '2026-12-10T10:00:00.000Z', 'v3', '# handoff', 'ops-builder', 'opus', 'light', ?3, ?4, ?5, ?6, ?7)`,
  ).bind(id, s.lane ?? "work", s.drive ?? "auto", s.project ?? null, s.project ? "change" : null, s.board ?? null, s.createdBy ?? "service:hub").run();
  return id;
}
const stateOf = (id: string) => db.prepare("SELECT state FROM jobs WHERE id = ?").bind(id).first<string>("state");
const approve = async (d: TestDevice, id: string) => (await deviceCall(d, "POST", `/jobs/${id}/approve`, { note: "fits the goal" })).status;

describe("a lane device approves jobs of a managed project (v3.109)", () => {
  it("in an active managed project, by default and with approve: allow", async () => {
    for (const s of [{}, { approve: "allow" }, { drive: "plan", approve: "allow" }] as Seed[]) {
      const { job } = await waiting(s);
      expect(await approve(work, job), JSON.stringify(s)).toBe(200);
      expect(await stateOf(job)).toBe("approved");
    }
    const { job } = await waiting();
    await approve(work, job);
    expect(await db.prepare("SELECT text FROM job_progress WHERE job_id = ?").bind(job).first("text")).toBe(`approved by device:${work.id} (managed project): fits the goal`);
  });

  it("403 for a PLAN job, a classic project, one that is not active, approve: ask and another lane", async () => {
    for (const s of [{ jobDrive: "plan" }, { mode: "classic" }, { state: "paused" }, { approve: "ask" }] as Seed[]) {
      const { job } = await waiting(s);
      expect(await approve(work, job), JSON.stringify(s)).toBe(403);
      expect(await stateOf(job)).toBe("awaiting_approval");
    }
    expect(await approve(hub, (await waiting()).job)).toBe(403);
  });

  it("403 on a standing board with self-approve off", async () => {
    expect(await approve(work, await jobRow({ board: "general-work", createdBy: `device:${work.id}` }))).toBe(403);
  });

  it("approve: ask also holds a device whose lane has self-approve on, for a job it created", async () => {
    await personCall("PUT", "/settings", { device_self_approve_work: true });
    const mine = `device:${work.id}`;
    expect(await approve(work, (await waiting({ approve: "ask", createdBy: mine })).job)).toBe(403);
    expect(await approve(work, await jobRow({ board: "general-work", createdBy: mine }))).toBe(200);
    expect(await approve(work, (await waiting({ mode: "classic", createdBy: mine })).job)).toBe(200);
    await personCall("PUT", "/settings", { device_self_approve_work: false });
  });

  it("a device still does not reject a managed project's job", async () => {
    const { job } = await waiting();
    expect((await deviceCall(work, "POST", `/jobs/${job}/reject`, { note: "no" })).status).toBe(403);
  });
});

describe("the minute loop and the approve limit (v3.109)", () => {
  it("approves nothing in a managed AUTO project with approve: ask, and still approves the others", async () => {
    const asks = await waiting({ approve: "ask" });
    const allows = await waiting();
    const classic = await waiting({ mode: "classic" });
    await tick(Date.parse("2026-12-10T12:00:00.000Z"));
    expect([await stateOf(asks.job), await stateOf(allows.job), await stateOf(classic.job)]).toEqual(["awaiting_approval", "approved", "approved"]);
  });
});

describe("a manager's jobs on a standing board (v3.109)", () => {
  const start = (d: TestDevice, lane: string, key: string, priority: number) =>
    deviceCall(d, "POST", "/jobs", { lane, path: ".", title: `Fix ${key}`, prompt: "fix it", idempotency_key: key, priority });

  it("the 4th pm: job of a board in 24 hours is 429 manager_limit; another board, another key and a replay are not", async () => {
    for (const i of [1, 2, 3]) expect((await start(hub, "hub", `pm:hub-fixes:${i}`, 1)).status).toBe(201);
    const fourth = await start(hub, "hub", "pm:hub-fixes:4", 1);
    expect([fourth.status, ((await fourth.json()) as { error: string }).error]).toEqual([429, "manager_limit"]);
    expect(await db.prepare("SELECT 1 FROM jobs WHERE idempotency_key = 'pm:hub-fixes:4'").first()).toBeNull();
    expect((await start(hub, "hub", "pm:hub-fixes:2", 1)).status).toBe(200);
    expect((await start(hub, "hub", "by-hand", 1)).status).toBe(201);
    expect((await start(hub, "hub", "pm:general-hub:1", 2)).status).toBe(201);

    await db.prepare("UPDATE jobs SET created_at = ? WHERE idempotency_key = 'pm:hub-fixes:1'").bind(new Date(Date.now() - 25 * 3_600_000).toISOString()).run();
    expect((await start(hub, "hub", "pm:hub-fixes:4", 1)).status).toBe(201);
  });
});
