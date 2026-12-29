import { env } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import { deviceCall, makeDevice, personCall, type TestDevice } from "./helpers";

type Stage = "ready" | "qualifying" | "approved" | "audit";
let n = 0;

interface Extra { lane?: string; rise?: number; restarted?: number }

async function waiting(stage: Stage, priority: number, second: number, repo = `o/r${++n}`, extra: Extra = {}): Promise<string> {
  const id = `${stage}-p${priority}-${++n}`;
  const at = `2000-01-01T00:00:${String(second).padStart(2, "0")}.000Z`;
  const v1 = stage === "ready";
  await env.DB.prepare(
    `INSERT INTO jobs (id, lane, repo, path, title, prompt, idempotency_key, state, attempts, created_at, updated_at, flow, agent, tier, mode, branch, auditor, priority, queue_rise, queue_restarted, standing_board)
     VALUES (?1, ?9, ?2, '.', 't', 'p', ?1, ?3, 0, ?4, ?4, ?5, ?6, 'opus', 'light', ?1, ?7, ?8, ?10, ?11, 'general-' || ?9)`,
  ).bind(id, repo, stage === "audit" ? "approved" : stage, at, v1 ? "v1" : "v3", stage === "audit" ? "hub-audit" : "ops-builder", stage === "audit" ? "hub-audit" : null, priority,
    extra.lane ?? "hub", extra.rise ?? 0, extra.restarted ?? 0).run();
  return id;
}

async function claim(d: TestDevice, stage: Stage, extra: Record<string, unknown> = {}): Promise<string | number> {
  const r = await deviceCall(d, "POST", "/queue/claim", { ...(stage === "ready" ? {} : { stage }), ...extra });
  return r.status === 200 ? ((await r.json()) as { id: string }).id : r.status;
}

describe("claim order: queue level, restarted first, then age", () => {
  it.each<Stage>(["ready", "qualifying", "approved", "audit"])("%s: a waiting P0 job goes before an older P2 job, equal priorities oldest first", async (stage) => {
    const hub = await makeDevice("hub");
    const newerP2 = await waiting(stage, 2, 20);
    const oldP2 = await waiting(stage, 2, 10);
    const p3 = await waiting(stage, 3, 1);
    const p0 = await waiting(stage, 0, 30);
    const got = [];
    for (let i = 0; i < 5; i++) got.push(await claim(hub, stage));
    expect(got).toEqual([p0, oldP2, newerP2, p3, 204]);
  });

  it.each<Stage>(["ready", "qualifying", "approved", "audit"])("%s: a P3 that rose two levels goes before a new P2 and after a P0", async (stage) => {
    const hub = await makeDevice("hub");
    const p2 = await waiting(stage, 2, 20);
    const risen = await waiting(stage, 3, 10, undefined, { rise: 2 });
    const p0 = await waiting(stage, 0, 30);
    expect([await claim(hub, stage), await claim(hub, stage), await claim(hub, stage)]).toEqual([p0, risen, p2]);
  });

  it("no rise takes a job to level 0, and a set P0 stays level 0", async () => {
    const hub = await makeDevice("hub");
    const p1 = await waiting("approved", 1, 1, undefined, { rise: 9 });
    const p3 = await waiting("approved", 3, 2, undefined, { rise: 9 });
    const p0 = await waiting("approved", 0, 3);
    expect([await claim(hub, "approved"), await claim(hub, "approved"), await claim(hub, "approved")]).toEqual([p0, p1, p3]);
  });

  it.each<Stage>(["ready", "qualifying", "approved", "audit"])("%s: a restarted job goes before an older never-started one of its level, not before a higher level", async (stage) => {
    const hub = await makeDevice("hub");
    const older = await waiting(stage, 2, 1);
    const restarted = await waiting(stage, 2, 9, undefined, { restarted: 1 });
    const p1 = await waiting(stage, 1, 20);
    expect([await claim(hub, stage), await claim(hub, stage), await claim(hub, stage)]).toEqual([p1, restarted, older]);
  });

  it("another lane's more urgent jobs change nothing", async () => {
    const hub = await makeDevice("hub");
    const work = await waiting("approved", 0, 1, undefined, { lane: "work", restarted: 1 });
    const mine = await waiting("approved", 3, 9);
    expect([await claim(hub, "approved"), await claim(hub, "approved")]).toEqual([mine, 204]);
    expect(await claim(await makeDevice("work"), "approved")).toBe(work);
  });

  it("a new priority starts the wait again: the rise is gone", async () => {
    const hub = await makeDevice("hub");
    const risen = await waiting("approved", 3, 1, undefined, { rise: 2 });
    const p2 = await waiting("approved", 2, 9);
    expect((await personCall("POST", `/jobs/${risen}/priority`, { priority: 2 })).status).toBe(200);
    const row = await env.DB.prepare("SELECT queue_rise, waiting_since FROM jobs WHERE id = ?").bind(risen).first<{ queue_rise: number; waiting_since: string }>();
    expect(row!.queue_rise).toBe(0);
    expect(Date.parse(row!.waiting_since)).toBeGreaterThan(Date.now() - 60_000);
    expect([await claim(hub, "approved"), await claim(hub, "approved")]).toEqual([risen, p2]);
  });

  it("an excluded repo's P0 job does not block a P2 job on another repo", async () => {
    const hub = await makeDevice("hub");
    const p0 = await waiting("approved", 0, 5, "o/full");
    const p2 = await waiting("approved", 2, 6, "o/free");
    expect(await claim(hub, "approved", { exclude_repos: ["o/FULL"] })).toBe(p2);
    expect(await claim(hub, "approved", { exclude_repos: ["o/FULL"] })).toBe(204);
    expect(await claim(hub, "approved")).toBe(p0);
  });

  it("the approved claim walks jobs_waiting in order, without a sort", async () => {
    const hub = await makeDevice("hub");
    const spy = vi.spyOn(env.DB, "prepare");
    let sql: string | undefined;
    try {
      await claim(hub, "approved");
      sql = spy.mock.calls.map(([s]) => s).find((s) => s.startsWith("UPDATE jobs SET state"));
    } finally {
      spy.mockRestore();
    }
    const params = Math.max(...[...sql!.matchAll(/\?(\d+)/g)].map((m) => Number(m[1])));
    const { results } = await env.DB.prepare(`EXPLAIN QUERY PLAN ${sql}`).bind(...Array(params).fill(null)).all<{ detail: string }>();
    const plan = results.map((r) => r.detail).join("\n");
    expect(plan).toMatch(/SEARCH j USING (COVERING )?INDEX jobs_waiting \(lane=\? AND state=\?\)/);
    expect(plan).not.toContain("TEMP B-TREE");
  });
});
