import { env } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import { deviceCall, makeDevice, type TestDevice } from "./helpers";

type Stage = "ready" | "qualifying" | "approved" | "audit";
let n = 0;

async function waiting(stage: Stage, priority: number, second: number, repo = `o/r${++n}`): Promise<string> {
  const id = `${stage}-p${priority}-${++n}`;
  const at = `2000-01-01T00:00:${String(second).padStart(2, "0")}.000Z`;
  const v1 = stage === "ready";
  await env.DB.prepare(
    `INSERT INTO jobs (id, lane, repo, path, title, prompt, idempotency_key, state, attempts, created_at, updated_at, flow, agent, tier, mode, branch, auditor, priority)
     VALUES (?1, 'hub', ?2, '.', 't', 'p', ?1, ?3, 0, ?4, ?4, ?5, ?6, 'opus', 'light', ?1, ?7, ?8)`,
  ).bind(id, repo, stage === "audit" ? "approved" : stage, at, v1 ? "v1" : "v3", stage === "audit" ? "hub-audit" : "ops-builder", stage === "audit" ? "hub-audit" : null, priority).run();
  return id;
}

async function claim(d: TestDevice, stage: Stage, extra: Record<string, unknown> = {}): Promise<string | number> {
  const r = await deviceCall(d, "POST", "/queue/claim", { ...(stage === "ready" ? {} : { stage }), ...extra });
  return r.status === 200 ? ((await r.json()) as { id: string }).id : r.status;
}

describe("claim order: priority, then age (v3.103)", () => {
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
