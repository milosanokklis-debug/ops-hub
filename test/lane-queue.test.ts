import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { consoleCall, consoleTurn } from "./console-helpers";
import { countRows, deviceCall, makeDevice, personCall, type TestDevice } from "./helpers";

const db = env.DB;
const HOUR = 3_600_000;
const T0 = Date.parse("2026-12-01T10:00:00.000Z");
const at = (h: number) => new Date(T0 + h * HOUR).toISOString();
let work: TestDevice;
let hub: TestDevice;

interface Queued { id: string; title: string; stage: string; position: number; priority: number; queue_priority: number; queue_restarted: number; waiting_since: string; board_id: string }
interface Queue { lane: string; total: number; jobs: Queued[] }
interface Seed { priority?: number; rise?: number; restarted?: number; created?: number; since?: number; claimed?: string; auditor?: string; flow?: string }
async function seed(id: string, lane: string, state: string, s: Seed = {}): Promise<void> {
  await db.prepare(
    `INSERT INTO jobs (id, lane, repo, path, title, prompt, idempotency_key, state, attempts, created_at, updated_at, flow, handoff, agent, tier, mode, priority, queue_rise, queue_restarted, waiting_since, claimed_by, lease_expires_at, auditor, standing_board)
     VALUES (?1, ?2, ?1, '.', 'T ' || ?1, 'p', ?1, ?3, 0, ?4, ?4, ?5, 'h', 'ops-builder', 'opus', 'light', ?6, ?7, ?8, ?9, ?10, ?11, ?12, 'general-' || ?2)`,
  ).bind(id, lane, state, at(s.created ?? 0), s.flow ?? "v3", s.priority ?? 2, s.rise ?? 0, s.restarted ?? 0, s.since === undefined ? null : at(s.since), s.claimed ?? null, s.claimed ? at(9999) : null, s.auditor ?? null).run();
}
const queue = async (lane: string) => {
  const r = await personCall("GET", `/lanes/${lane}/queue`);
  expect(r.status).toBe(200);
  return (await r.json()) as Queue;
};
const order = (q: Queue, stage: string) => q.jobs.filter((j) => j.stage === stage).map((j) => j.id);

beforeAll(async () => {
  work = await makeDevice("work");
  hub = await makeDevice("hub");
  await seed("p2-new", "work", "approved", { created: 9 });
  await seed("p2-old", "work", "approved", { created: 1 });
  await seed("p2-restarted", "work", "approved", { created: 8, restarted: 1, since: 20 });
  await seed("p3-risen", "work", "approved", { priority: 3, rise: 2, created: 2 });
  await seed("p1", "work", "approved", { priority: 1, created: 3 });
  await seed("p0", "work", "approved", { priority: 0, created: 10 });
  await seed("q-p3", "work", "qualifying", { priority: 3 });
  await seed("q-p1", "work", "qualifying", { priority: 1, created: 5 });
  await seed("q-held", "work", "qualifying", { priority: 0, claimed: "someone" });
  await seed("v1-ready", "work", "ready", { flow: "v1" });
  await seed("building", "work", "building", { claimed: "someone" });
  await seed("audit-late", "hub", "approved", { priority: 3, created: 2, auditor: "hub-audit" });
  await seed("audit-early", "hub", "approved", { priority: 3, created: 1, auditor: "hub-audit" });
  await seed("hub-build", "hub", "approved", { priority: 3, created: 3 });
});

describe("GET /lanes/:lane/queue", () => {
  it("lists the lane's waiting jobs with stage, position, set priority, level, wait and mark; no held, running or other lane's job", async () => {
    const q = await queue("work");
    expect([q.lane, q.total, q.jobs.length]).toEqual(["work", 9, 9]);
    expect(q.jobs.find((j) => j.id === "p3-risen")).toEqual({
      id: "p3-risen", title: "T p3-risen", repo: "p3-risen", board_id: "general-work", state: "approved", stage: "approved", position: 2,
      priority: 3, queue_priority: 1, queue_restarted: 0, waiting_since: at(2),
    });
    expect(q.jobs.find((j) => j.id === "p2-restarted")).toMatchObject({ position: 4, queue_priority: 2, queue_restarted: 1, waiting_since: at(20) });
    expect(order(q, "ready")).toEqual(["v1-ready"]);
    expect((await queue("personal"))).toEqual({ lane: "personal", total: 0, jobs: [] });
  });

  it("an audit waits in its own stage", async () => {
    const q = await queue("hub");
    expect([order(q, "audit"), order(q, "approved")]).toEqual([["audit-early", "audit-late"], ["hub-build"]]);
    expect(q.jobs.map((j) => j.position).sort()).toEqual([1, 1, 2]);
  });

  it("a device and a console turn read their own lane only; an unknown lane is 404", async () => {
    expect((await deviceCall(work, "GET", "/lanes/work/queue")).status).toBe(200);
    expect((await deviceCall(work, "GET", "/lanes/hub/queue")).status).toBe(403);
    expect((await consoleCall(hub, "GET", "/lanes/work/queue", undefined, await consoleTurn(hub))).status).toBe(403);
    expect((await personCall("GET", "/lanes/nope/queue")).status).toBe(404);
    expect((await personCall("GET", "/lanes/work/queue?x=1")).status).toBe(422);
  });

  it("the board lists its open jobs of a state in the same order, with the same fields", async () => {
    const b = (await (await personCall("GET", "/boards/general-work")).json()) as { jobs: Record<string, Queued[]> };
    expect(b.jobs.approved.map((j) => j.id)).toEqual(order(await queue("work"), "approved"));
    expect(b.jobs.approved[1]).toMatchObject({ id: "p3-risen", priority: 3, queue_priority: 1, queue_restarted: 0, waiting_since: at(2) });
    expect(b.jobs.building[0].waiting_since).toBeNull();
  });

  it("a job and the job list carry the fields; a v1 job keeps its shape", async () => {
    const one = async (id: string) => (await (await personCall("GET", `/jobs/${id}`)).json()) as Record<string, unknown>;
    expect(await one("p3-risen")).toMatchObject({ queue_priority: 1, queue_restarted: 0, waiting_since: at(2) });
    expect((await one("q-held")).waiting_since).toBeNull();
    expect(await one("v1-ready")).not.toHaveProperty("queue_priority");
    const list = (await (await personCall("GET", "/jobs?fields=summary")).json()) as Queued[];
    expect(list.find((j) => j.id === "p2-restarted")).toMatchObject({ queue_priority: 2, queue_restarted: 1, waiting_since: at(20) });
  });

  it("the listed order is the order of repeated claims, per stage", async () => {
    for (const [d, stage] of [[work, "approved"], [work, "qualifying"], [hub, "audit"], [hub, "approved"]] as const) {
      const listed = order(await queue(d.lane), stage);
      expect(listed.length).toBeGreaterThan(0);
      const claimed: string[] = [];
      for (;;) {
        const r = await deviceCall(d, "POST", "/queue/claim", { stage });
        if (r.status === 204) break;
        claimed.push(((await r.json()) as { id: string }).id);
      }
      expect(claimed, `${d.lane} ${stage}`).toEqual(listed);
    }
  });

  it("at most 100 jobs, the most urgent, and the total", async () => {
    await db.batch(Array.from({ length: 130 }, (_, i) => db.prepare(
      `INSERT INTO jobs (id, lane, repo, path, title, prompt, idempotency_key, state, created_at, updated_at, flow, priority, standing_board)
       VALUES (?1, 'personal', 'o/r', '.', 't', 'p', ?1, ?2, ?3, ?3, 'v3', ?4, 'general-personal')`).bind(`many-${i}`, i % 2 ? "approved" : "qualifying", at(i), i < 120 ? 3 : 1)));
    expect(await countRows("jobs", "lane = 'personal'")).toBe(130);
    const q = await queue("personal");
    expect([q.total, q.jobs.length]).toEqual([130, 100]);
    expect(q.jobs.slice(0, 10).map((j) => j.priority)).toEqual(Array(10).fill(1));
    expect(q.jobs.filter((j) => j.stage === "approved").map((j) => j.position)).toEqual(Array.from({ length: 50 }, (_, i) => i + 1));
  });
});
