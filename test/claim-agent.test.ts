import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { deviceCall, makeDevice } from "./helpers";

interface Job { id: string }

describe("v3.83 claim with agent", () => {
  let n = 0;
  async function approved(agent: string) {
    const id = crypto.randomUUID();
    const at = `2000-01-01T00:00:${String(++n).padStart(2, "0")}.000Z`;
    await env.DB.prepare(
      `INSERT INTO jobs (id, lane, repo, path, title, prompt, idempotency_key, state, attempts, created_at, updated_at, flow, agent, tier, mode, branch)
       VALUES (?, 'work', 'o/agent', '.', 't', 'p', ?, 'approved', 0, ?, ?, 'v3', ?, 'opus', 'light', ?)`,
    ).bind(id, `a-${id}`, at, at, agent, `b-${id}`).run();
    return id;
  }
  const claim = async (d: Awaited<ReturnType<typeof makeDevice>>, b: unknown) => {
    const r = await deviceCall(d, "POST", "/queue/claim", b);
    return r.status === 200 ? ((await r.json()) as Job).id : r.status;
  };

  it("step 1: agent picks the oldest approved job of that agent; unknown agent 422; without agent the oldest", async () => {
    const w = await makeDevice("work");
    const repoJob = await approved("ops-builder");
    const local = await approved("local-builder");
    expect(await claim(w, { stage: "approved", agent: "nobody" })).toBe(422);
    expect(await claim(w, { stage: "approved", agent: 7 })).toBe(422);
    expect(await claim(w, { stage: "approved", agent: "local-builder" })).toBe(local);
    expect(await claim(w, { stage: "approved", agent: "local-builder" })).toBe(204);
    expect(await claim(w, { stage: "approved" })).toBe(repoJob);
  });
});
