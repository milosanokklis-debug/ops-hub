import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { deviceCall, makeDevice } from "./helpers";

interface Job { id: string }

describe("v3.86 claim with exclude_repos", () => {
  let n = 0;
  async function approved(repo: string, related: string[] = [], state = "approved") {
    const id = crypto.randomUUID();
    const at = `2000-01-01T00:00:${String(++n).padStart(2, "0")}.000Z`;
    await env.DB.prepare(
      `INSERT INTO jobs (id, lane, repo, path, title, prompt, idempotency_key, state, attempts, created_at, updated_at, flow, agent, tier, mode, branch, related_repos)
       VALUES (?, 'work', ?, '.', 't', 'p', ?, ?, 0, ?, ?, 'v3', 'ops-builder', 'opus', 'light', ?, ?)`,
    ).bind(id, repo, `x-${id}`, state, at, at, `b-${id}`, JSON.stringify(related)).run();
    return id;
  }
  const claim = async (d: Awaited<ReturnType<typeof makeDevice>>, b: unknown) => {
    const r = await deviceCall(d, "POST", "/queue/claim", b);
    return r.status === 200 ? ((await r.json()) as Job).id : r.status;
  };

  it("skips approved jobs whose repo or related repo is excluded (any case); bad values 422; without it the oldest", async () => {
    const w = await makeDevice("work");
    const full = await approved("o/Full");
    const related = await approved("o/free", ["o/full"]);
    const free = await approved("o/other");
    expect(await claim(w, { stage: "approved", exclude_repos: "o/full" })).toBe(422);
    expect(await claim(w, { stage: "approved", exclude_repos: ["not a repo"] })).toBe(422);
    expect(await claim(w, { stage: "approved", exclude_repos: Array.from({ length: 61 }, (_, i) => `o/r${i}`) })).toBe(422);
    expect(await claim(w, { stage: "approved", exclude_repos: ["o/FULL"] })).toBe(free);
    expect(await claim(w, { stage: "approved", exclude_repos: ["o/full"] })).toBe(204);
    expect(await claim(w, { stage: "approved", exclude_repos: [] })).toBe(full);
    expect(await claim(w, { stage: "approved" })).toBe(related);
  });

  it("takes up to 60 repos (10 builds of 6 repos)", async () => {
    const w = await makeDevice("work");
    const job = await approved("o/sixty");
    expect(await claim(w, { stage: "approved", exclude_repos: Array.from({ length: 60 }, (_, i) => `o/r${i}`) })).toBe(job);
  });

  it("a job with malformed related_repos does not fail the claim", async () => {
    const w = await makeDevice("work");
    const bad = await approved("o/bad");
    await env.DB.prepare("UPDATE jobs SET related_repos = 'not json' WHERE id = ?").bind(bad).run();
    expect(await claim(w, { stage: "approved", exclude_repos: ["o/x"] })).toBe(bad);
  });

  it("never hands out a job another device holds", async () => {
    const w = await makeDevice("work");
    await approved("o/held", [], "building");
    expect(await claim(w, { stage: "approved", exclude_repos: ["o/x"] })).toBe(204);
  });
});
