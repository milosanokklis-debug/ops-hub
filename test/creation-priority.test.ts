import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { scheduledLoop } from "../src/loops/scheduled";
import { projectsLoop } from "../src/projects";
import { consoleCall, consoleTurn, resetConsoles } from "./console-helpers";
import { deviceCall, makeDevice, personCall, type TestDevice } from "./helpers";
import { newProject, sec } from "./project-helpers";

const db = env.DB;
const HUB = "milosanokklis-debug/ops-hub";
const T = Date.parse("2026-12-08T14:00:00.000Z");
let work: TestDevice;
let hub: TestDevice;
let n = 0;

interface Stored { priority: number; standing_board: string | null; priority_by_owner: number; attempts: number; created_at: string; updated_at: string }
const COLS = "priority, standing_board, priority_by_owner, attempts, created_at, updated_at";
async function stored(where: string, ...binds: unknown[]) {
  const { results } = await db.prepare(`SELECT ${COLS} FROM jobs WHERE ${where}`).bind(...binds).all<Stored>();
  expect(results).toHaveLength(1);
  const [j] = results;
  expect(j.attempts).toBe(0);
  expect(j.created_at).toMatch(/^\d{4}-\d\d-\d\dT/);
  expect(j.updated_at).toBe(j.created_at);
  return [j.priority, j.standing_board, j.priority_by_owner];
}
async function made(res: Response | Promise<Response>) {
  const r = await res;
  expect(r.status, await r.clone().text()).toBe(201);
  const b = (await r.json()) as { id: string; job?: { id: string } };
  return b.job?.id ?? b.id;
}
const job = async (res: Promise<Response>) => stored("id = ?", await made(res));
const lane = (l: string, extra: Record<string, unknown> = {}) => ({ lane: l, repo: l === "hub" ? HUB : "o/r", path: ".", title: "T", prompt: "P", idempotency_key: `cp-${++n}`, ...extra });
const change = (extra: Record<string, unknown> = {}) => ({ title: "T", prompt: "P", idempotency_key: `cp-${++n}`, ...extra });
async function active() {
  const p = await newProject();
  await db.prepare("UPDATE projects SET state = 'active' WHERE id = ?").bind(p.id).run();
  return p;
}
async function projectConsole(pid: string): Promise<string> {
  await personCall("POST", `/projects/${pid}/console`, {});
  const terminal = await db.prepare("SELECT terminal FROM consoles WHERE project_id = ?").bind(pid).first<number>("terminal");
  await personCall("POST", `/consoles/work/messages?terminal=${terminal}`, { text: "go" });
  return ((await (await consoleCall(work, "POST", "/console/claim", { terminal })).json()) as { token: string }).token;
}
const schedule = { cadence: "daily", at_hhmm: "09:00", title: "D", prompt: "P" };
interface Schedule { id: string; priority: number }
async function runSchedule(sid: string) {
  await db.prepare("UPDATE project_schedules SET next_run_at = ? WHERE id = ?").bind(new Date(T).toISOString(), sid).run();
  await scheduledLoop(db, T);
  return stored("idempotency_key LIKE ?", `sched:${sid}:%`);
}

beforeAll(async () => {
  work = await makeDevice("work");
  hub = await makeDevice("hub");
});

describe("each way to create a job stores the priority it was given", () => {
  it("a lane job from the owner is the owner's; on the hub lane the priority picks the standing board", async () => {
    expect(await job(personCall("POST", "/jobs", lane("work", { priority: 3 })))).toEqual([3, "general-work", 1]);
    for (const [priority, board] of [[0, "hub-fixes"], [1, "hub-fixes"], [2, "general-hub"], [3, "agent-improvement"]])
      expect(await job(personCall("POST", "/jobs", lane("hub", { priority })))).toEqual([priority, board, 1]);
    expect(await job(personCall("POST", "/jobs", lane("work")))).toEqual([2, "general-work", 0]);
  });

  it("a lane console, a hub console and a device: the given priority, not the owner's", async () => {
    expect(await job(deviceCall(work, "POST", "/jobs", lane("work", { priority: 1 })))).toEqual([1, "general-work", 0]);
    expect(await job(consoleCall(work, "POST", "/console/jobs", lane("work", { priority: 3 }), await consoleTurn(work)))).toEqual([3, "general-work", 0]);
    expect(await job(consoleCall(hub, "POST", "/console/jobs", lane("hub", { priority: 1 }), await consoleTurn(hub)))).toEqual([1, "hub-fixes", 0]);
  });

  it("the Concierge, on any lane", async () => {
    await resetConsoles();
    await personCall("POST", "/consoles/concierge/messages", { text: "go" });
    const { token } = (await (await consoleCall(hub, "POST", "/console/claim", { console: "concierge" })).json()) as { token: string };
    expect(await job(consoleCall(hub, "POST", "/concierge/lanes/work/jobs", lane("work", { priority: 3 }), token))).toEqual([3, "general-work", 0]);
  });

  it("a project job from the owner, a project console and a project manager", async () => {
    const p = await active();
    expect(await job(personCall("POST", `/projects/${p.id}/jobs`, change({ priority: 3 })))).toEqual([3, null, 1]);
    expect(await job(deviceCall(work, "POST", `/projects/${p.id}/jobs`, change({ priority: 1, idempotency_key: `pm:cp-${++n}` })))).toEqual([1, null, 0]);
    const ws = await newProject({ kind: "workspace", repos: [] });
    const { repo: _r, ...body } = lane("work", { priority: 0 });
    expect(await job(consoleCall(work, "POST", "/console/jobs", body, await projectConsole(ws.id)))).toEqual([0, null, 0]);
  });

  it("a kit fault is P0", async () => {
    const source_job_id = await made(deviceCall(work, "POST", "/jobs", lane("work")));
    expect(await job(deviceCall(work, "POST", "/kit-faults", { repo: HUB, fingerprint: `cp-${++n}`, title: "T", evidence: "e", fix_wanted: "f", source_job_id }))).toEqual([0, "hub-fixes", 0]);
  });

  it("an audit is P3 and a finding's fix P1", async () => {
    expect(await job(personCall("POST", "/admin/auditors/agent-audit/test", { target: "t" }))).toEqual([3, "agent-improvement", 0]);
    const proof = [{ kind: "cmd", command: "x", exit: 1, excerpt: "e" }];
    const f = (await (await personCall("POST", "/admin/findings", { auditor: "agent-audit", target: "t", kind: "k", fingerprint: `cp-${++n}`, summary: "s", proof })).json()) as { id: string };
    const fix = { repo: HUB, title: "T", prompt: "P", handoff: "# H", agent: "ops-builder", tier: "sonnet" };
    expect(await job(personCall("POST", `/admin/findings/${f.id}/fix`, fix))).toEqual([1, "hub-fixes", 0]);
  });
});

describe("plan sections carry a priority", () => {
  const put = (pid: string, sections: unknown[]) => personCall("PUT", `/projects/${pid}/sections`, { sections });
  const priorities = async (res: Response) => ((await res.json()) as { sections: { key: string; priority: number }[] }).sections.map((s) => s.priority);

  it("the section's job gets it; without one it is 2, and a later PUT without one keeps it", async () => {
    const p = await active();
    expect(await priorities(await put(p.id, [sec("a", [], { priority: 1 }), sec("b", ["a"])]))).toEqual([1, 2]);
    expect(await priorities(await put(p.id, [sec("a"), sec("b", ["a"], { priority: 3 })]))).toEqual([1, 3]);
    await projectsLoop(db, T);
    expect(await stored("project_id = ? AND section_key = 'a'", p.id)).toEqual([1, null, 1]);
  });

  it("an agent sets a section's but never changes the owner's", async () => {
    const p = await active();
    const byAgent = (sections: unknown[]) => deviceCall(work, "PUT", `/projects/${p.id}/sections`, { sections });
    expect(await priorities(await byAgent([sec("a", [], { priority: 3 }), sec("b", ["a"])]))).toEqual([3, 2]);
    expect(await priorities(await byAgent([sec("a", [], { priority: 1 }), sec("b", ["a"])]))).toEqual([1, 2]);
    await put(p.id, [sec("a"), sec("b", ["a"], { priority: 3 })]);
    expect((await byAgent([sec("a"), sec("b", ["a"], { priority: 1 })])).status).toBe(403);
    expect(await priorities(await byAgent([sec("a", [], { priority: 2 }), sec("b", ["a"], { priority: 3 })]))).toEqual([2, 3]);
    expect(await priorities(await byAgent([sec("a"), sec("b", ["a"])]))).toEqual([2, 3]);
    await projectsLoop(db, T);
    expect(await stored("project_id = ? AND section_key = 'a'", p.id)).toEqual([2, null, 0]);
  });

  it("AC3: an agent cannot drop a section the owner gave a priority, so it cannot add it back with its own", async () => {
    const p = await active();
    const byAgent = (sections: unknown[]) => deviceCall(work, "PUT", `/projects/${p.id}/sections`, { sections });
    await put(p.id, [sec("a", [], { priority: 3 }), sec("b")]);
    expect((await byAgent([sec("b")])).status).toBe(403);
    expect(await priorities(await byAgent([sec("a")]))).toEqual([3]);
    expect(await priorities(await put(p.id, [sec("b")]))).toEqual([2]);
  });

  describe("AC3: a retried section starts with the owner's latest priority", () => {
    const retried = async (choose: (pid: string, id: string) => Promise<Response>[]) => {
      const p = await active();
      const jobs = async () => (await db.prepare("SELECT id, priority, priority_by_owner FROM jobs WHERE project_id = ? AND section_key = 'a' ORDER BY rowid").bind(p.id).all<{ id: string; priority: number; priority_by_owner: number }>()).results;
      await put(p.id, [sec("a", [], { priority: 3 })]);
      await projectsLoop(db, T);
      const [{ id }] = await jobs();
      for (const res of choose(p.id, id)) expect((await res).status).toBe(200);
      await db.prepare("UPDATE jobs SET state = 'failed' WHERE id = ?").bind(id).run();
      expect((await personCall("POST", `/projects/${p.id}/sections/a/retry`, {})).status).toBe(200);
      await projectsLoop(db, T);
      const j = (await jobs())[1];
      return [j.priority, j.priority_by_owner];
    };

    it("set on its failed job", async () => {
      expect(await retried((_pid, id) => [personCall("POST", `/jobs/${id}/priority`, { priority: 0 })])).toEqual([0, 1]);
    });

    it("set on the section after its job started", async () => {
      expect(await retried((pid) => [put(pid, [sec("a", [], { priority: 1 })])])).toEqual([1, 1]);
    });
  });

  it("a bad one is 422 and changes nothing", async () => {
    const p = await active();
    await put(p.id, [sec("a", [], { priority: 1 })]);
    for (const priority of [4, -1, "1", null]) expect((await put(p.id, [sec("a", [], { priority })])).status, String(priority)).toBe(422);
    expect(await priorities(await personCall("GET", `/projects/${p.id}`))).toEqual([1]);
  });
});

describe("repeating jobs carry a priority", () => {
  const add = async (pid: string, extra: Record<string, unknown> = {}) => (await (await personCall("POST", `/projects/${pid}/schedules`, { ...schedule, ...extra })).json()) as Schedule;

  it("each run's job gets the schedule's; without one it is 2", async () => {
    const p = await active();
    const [low, plain] = [await add(p.id, { priority: 3 }), await add(p.id)];
    expect([low.priority, plain.priority]).toEqual([3, 2]);
    expect(await runSchedule(low.id)).toEqual([3, null, 1]);
    expect(await runSchedule(plain.id)).toEqual([2, null, 0]);
  });

  it("PATCH changes it and leaves it when absent; a bad one is 422", async () => {
    const p = await active();
    const s = await add(p.id, { priority: 3 });
    const patch = (b: unknown) => personCall("PATCH", `/projects/${p.id}/schedules/${s.id}`, b);
    expect(((await (await patch({ title: "New" })).json()) as Schedule).priority).toBe(3);
    expect(((await (await patch({ priority: 1 })).json()) as Schedule).priority).toBe(1);
    for (const priority of [4, -1, "1", null]) expect((await patch({ priority })).status, String(priority)).toBe(422);
    expect(await runSchedule(s.id)).toEqual([1, null, 1]);
  });

  it("an agent sets one on its own schedule but never changes the owner's", async () => {
    const p = await active();
    const mine = (await (await deviceCall(work, "POST", `/projects/${p.id}/schedules`, { ...schedule, priority: 3 })).json()) as Schedule;
    const patch = (sid: string, b: unknown) => deviceCall(work, "PATCH", `/projects/${p.id}/schedules/${sid}`, b);
    expect((await patch(mine.id, { priority: 1 })).status).toBe(200);
    expect(await runSchedule(mine.id)).toEqual([1, null, 0]);
    const owners = await add(p.id, { priority: 3 });
    expect((await patch(owners.id, { priority: 1 })).status).toBe(403);
    expect((await patch(owners.id, { title: "New", priority: 3 })).status).toBe(200);
  });
});
