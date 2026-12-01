import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { deviceCall, makeDevice, personCall, type TestDevice } from "./helpers";

// v3.23: a lane device (Devops) asks BigBossSteven, or the owner (HELPMEE), on a v3 job in any state but the Qualifier's.
interface Job {
  id: string; state: string; claimed_by: string | null; lease_expires_at: string | null;
  questions: { id: string; audience: string; answer: string | null }[];
  flags: { kind: string; cleared_at: string | null }[];
}

let seq = 0;
const body = (lane: string) => {
  const n = `${++seq}-${crypto.randomUUID().slice(0, 8)}`;
  return { lane, repo: "owner/sa", path: `src/${n}`, title: "Build it", prompt: "Add the feature", idempotency_key: `sa-${n}`, flow: "v3" };
};
const post = (d: TestDevice, path: string, b?: unknown) => deviceCall(d, "POST", path, b);
const active = (j: Job, kind: string) => j.flags.filter((f) => f.kind === kind && f.cleared_at === null);
const LEASE = new Date(Date.now() + 5 * 60_000).toISOString();

/** A v3 job put straight into `state`, held by `holder` (or nobody) with `lease`. */
async function jobIn(lane: string, state: string, holder: TestDevice | null = null, lease: string | null = null): Promise<Job> {
  const j = (await (await personCall("POST", "/jobs", body(lane))).json()) as Job;
  await env.DB.prepare("UPDATE jobs SET state = ?, claimed_by = ?, lease_expires_at = ? WHERE id = ?")
    .bind(state, holder?.id ?? null, lease, j.id).run();
  return j;
}
async function read(id: string): Promise<Job> {
  const j = (await (await personCall("GET", `/jobs/${id}`)).json()) as Job;
  const row = await env.DB.prepare("SELECT claimed_by, lease_expires_at FROM jobs WHERE id = ?").bind(id).first<{ claimed_by: string | null; lease_expires_at: string | null }>();
  return { ...j, ...row };
}

beforeEach(async () => {
  await env.DB.prepare("UPDATE jobs SET state = 'done', lease_expires_at = NULL, claimed_by = NULL WHERE state NOT IN ('done', 'dead', 'failed')").run();
});

describe("v3.23 a lane device asks on a job in any state", () => {
  it("approved, review with no lease, done, and building held by another device: a steven question and the question flag, nothing else moves", async () => {
    const holder = await makeDevice("personal");
    const devops = await makeDevice("personal");
    const cases: [string, TestDevice | null, string | null][] = [
      ["approved", null, null], ["review", null, null], ["done", null, null], ["building", holder, LEASE],
    ];
    for (const [state, h, lease] of cases) {
      const j = await jobIn("personal", state, h, lease);
      const before = await read(j.id);
      const r = await post(devops, `/queue/${j.id}/ask`, { text: "Pin the version or float it?", audience: "steven" });
      expect(r.status, state).toBe(200);
      const after = await read(j.id);
      expect(after.questions.map((q) => q.audience), state).toEqual(["steven"]);
      expect(active(after, "question"), state).toHaveLength(1);
      expect([after.state, after.claimed_by, after.lease_expires_at], state).toEqual([before.state, before.claimed_by, before.lease_expires_at]);
    }
  });

  it("an owner question sets helpmee, and the owner's answer clears it on a done job", async () => {
    const devops = await makeDevice("personal");
    const j = await jobIn("personal", "done");
    expect((await post(devops, `/queue/${j.id}/ask`, { text: "The deploy key expired.", audience: "owner" })).status).toBe(200);
    const asked = await read(j.id);
    expect(active(asked, "helpmee")).toHaveLength(1);
    expect((await personCall("POST", `/questions/${asked.questions[0].id}/answer`, { answer: "Renewed." })).status).toBe(200);
    const after = await read(j.id);
    expect(active(after, "helpmee")).toHaveLength(0);
    expect(after.state).toBe("done");
  });

  it("draft, qualifying and needs_answers jobs refuse a steven question", async () => {
    const holder = await makeDevice("personal");
    const other = await makeDevice("personal");
    for (const [state, h] of [["draft", null], ["qualifying", holder], ["needs_answers", null]] as const) {
      const j = await jobIn("personal", state, h, h ? LEASE : null);
      for (const d of [holder, other]) {
        const r = await post(d, `/queue/${j.id}/ask`, { text: "Which?", audience: "steven" });
        expect(r.status, `${state}`).toBeGreaterThanOrEqual(400);
      }
      expect((await read(j.id)).questions, state).toEqual([]);
    }
  });

  it("another lane's device is 403", async () => {
    const j = await jobIn("personal", "done");
    const r = await post(await makeDevice("work"), `/queue/${j.id}/ask`, { text: "Which?", audience: "steven" });
    expect(r.status).toBe(403);
    expect((await read(j.id)).questions).toEqual([]);
  });

  it("the holder's building ask still refreshes its lease", async () => {
    const holder = await makeDevice("personal");
    const old = new Date(Date.now() + 60_000).toISOString();
    const j = await jobIn("personal", "building", holder, old);
    const r = await post(holder, `/queue/${j.id}/ask`, { text: "Which?" });
    expect(r.status).toBe(200);
    const after = await read(j.id);
    expect(after.claimed_by).toBe(holder.id);
    expect(after.lease_expires_at! > old).toBe(true);
    expect(active(after, "question")).toHaveLength(1);
  });
});
