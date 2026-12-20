import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { deviceCall, makeDevice } from "./helpers";

interface Job { id: string }

describe("v3.84 claim with exclude_repos", () => {
  let n = 0;
  async function approved(repo: string, related: string[] = []) {
    const id = crypto.randomUUID();
    const at = `2000-01-01T00:00:${String(++n).padStart(2, "0")}.000Z`;
    await env.DB.prepare(
      `INSERT INTO jobs (id, lane, repo, path, title, prompt, idempotency_key, state, attempts, created_at, updated_at, flow, agent, tier, mode, branch, related_repos)
       VALUES (?, 'work', ?, '.', 't', 'p', ?, 'approved', 0, ?, ?, 'v3', 'ops-builder', 'opus', 'light', ?, ?)`,
    ).bind(id, repo, `x-${id}`, at, at, `b-${id}`, JSON.stringify(related)).run();
    return id;
  }
  const claim = async (d: Awaited<ReturnType<typeof makeDevice>>, b: unknown) => {
    const r = await deviceCall(d, "POST", "/queue/claim", b);
    return r.status === 200 ? ((await r.json()) as Job).id : r.status;
  };

  it("skips jobs whose repo or related repo is excluded (any case); bad values 422; without it the oldest", async () => {
    const w = await makeDevice("work");
    const busy = await approved("o/busy");
    const relatedBusy = await approved("o/free", ["O/Busy"]);
    const free = await approved("o/free");
    const last = await approved("o/other");
    expect(await claim(w, { stage: "approved", exclude_repos: "o/busy" })).toBe(422);
    expect(await claim(w, { stage: "approved", exclude_repos: [7] })).toBe(422);
    expect(await claim(w, { stage: "approved", exclude_repos: ["not a repo"] })).toBe(422);
    expect(await claim(w, { stage: "approved", exclude_repos: Array.from({ length: 21 }, (_, i) => `o/r${i}`) })).toBe(422);
    expect(await claim(w, { stage: "approved", exclude_repos: ["O/BUSY"] })).toBe(free);
    expect(await claim(w, { stage: "approved", exclude_repos: ["o/busy", "o/other"] })).toBe(204);
    expect(await claim(w, { stage: "approved", exclude_repos: [] })).toBe(busy);
    expect(await claim(w, { stage: "approved" })).toBe(relatedBusy);
    expect(await claim(w, { stage: "approved" })).toBe(last);
  });
});
