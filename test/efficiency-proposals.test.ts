import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { countRows, deviceCall, makeDevice, personCall, type TestDevice } from "./helpers";

interface Evidence { job_id: string; at: string; text: string; excess_minutes: number; excess_usd: number }
interface Proposal { id: string; cause: string; board_id: string; title: string; state: string; created_at: string; evidence: Evidence[]; saving: { minutes: number; usd: number } }
interface Filed { id: string; cause: string; board_id: string; state: string; created: boolean; added: boolean }

let personal: TestDevice, hub: TestDevice;
beforeAll(async () => {
  personal = await makeDevice("personal");
  hub = await makeDevice("hub");
});

async function job(lane = "personal", board: string | null = null, state = "done"): Promise<string> {
  const id = crypto.randomUUID();
  await env.DB.prepare(
    `INSERT INTO jobs (id, lane, repo, path, title, prompt, idempotency_key, state, attempts, created_at, updated_at, flow, standing_board)
     VALUES (?1, ?2, 'o/eff', '.', 't', 'p', ?1, ?3, 0, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', 'v3', ?4)`,
  ).bind(id, lane, state, board).run();
  return id;
}
const cause = () => `slow:o/eff:ops-builder:build-${crypto.randomUUID().slice(0, 8)}`;
const body = (c: string, job_id: string, over: Record<string, unknown> = {}) =>
  ({ cause: c, board_id: "agent-improvement", title: "Builds of o/eff are slow", job_id, evidence: `job ${job_id} took 200 min, others 60`, excess_minutes: 140, excess_usd: 2.5, ...over });
const post = (d: TestDevice, b: unknown) => deviceCall(d, "POST", "/efficiency-proposals", b);
async function file(c: string, job_id: string, status: number, over: Record<string, unknown> = {}): Promise<Filed> {
  const r = await post(personal, body(c, job_id, over));
  expect(r.status, await r.clone().text()).toBe(status);
  return (await r.json()) as Filed;
}
async function open(c: string): Promise<Proposal[]> {
  const r = await deviceCall(hub, "GET", "/efficiency-proposals?state=open");
  expect(r.status).toBe(200);
  return ((await r.json()) as Proposal[]).filter((p) => p.cause === c);
}
const decide = (id: string, b: unknown, d = hub) => deviceCall(d, "POST", `/efficiency-proposals/${id}/decide`, b);
const dismiss = { decision: "dismiss", reason: "known and accepted" };

describe("efficiency proposals (v3.114): one per cause", () => {
  it("a slow job makes one proposal, a second job with the cause adds evidence, the same job adds nothing", async () => {
    const c = cause();
    const [a, b] = [await job(), await job()];
    const first = await file(c, a, 201);
    expect(first).toEqual({ id: first.id, cause: c, board_id: "agent-improvement", state: "open", created: true, added: true });
    expect(await open(c)).toEqual([{
      id: first.id, cause: c, board_id: "agent-improvement", title: "Builds of o/eff are slow", state: "open", created_at: expect.any(String),
      evidence: [{ job_id: a, at: expect.any(String), text: `job ${a} took 200 min, others 60`, excess_minutes: 140, excess_usd: 2.5 }],
      saving: { minutes: 140, usd: 2.5 },
    }]);

    expect(await file(c, b, 200, { excess_minutes: 60, excess_usd: 1 })).toMatchObject({ id: first.id, created: false, added: true });
    expect(await file(c, a, 200, { excess_minutes: 999 })).toMatchObject({ id: first.id, created: false, added: false });
    const [p, ...more] = await open(c);
    expect(more).toEqual([]);
    expect(p.evidence.map((e) => e.job_id)).toEqual([a, b]);
    expect(p.saving).toEqual({ minutes: 200, usd: 3.5 });
  });

  it("another cause gives a second proposal", async () => {
    const [c, d] = [cause(), cause()];
    const id = await job();
    expect((await file(c, id, 201)).id).not.toBe((await file(d, id, 201)).id);
  });

  it("posts at the same time still give one proposal", async () => {
    const c = cause();
    const jobs = await Promise.all([1, 2, 3, 4].map(() => job()));
    const got = await Promise.all(jobs.map((id) => post(personal, body(c, id))));
    expect(got.map((r) => r.status).sort()).toEqual([200, 200, 200, 201]);
    expect((await open(c))[0].evidence).toHaveLength(4);
    expect(await countRows("efficiency_proposals", "cause = ?", c)).toBe(1);
  });
});

describe("efficiency proposals: the decision", () => {
  it("a dismissal keeps the cause quiet for 30 days, then the next job makes a new proposal", async () => {
    const c = cause();
    const { id } = await file(c, await job(), 201);
    const r = await decide(id, dismiss);
    expect(await r.json()).toMatchObject({ id, state: "dismissed", decision_note: "known and accepted", decided_by: `device:${hub.id}`, fix_job_id: null });
    expect(await open(c)).toEqual([]);
    expect(await file(c, await job(), 200)).toMatchObject({ id, state: "dismissed", added: true });
    const ago = (days: number) => env.DB.prepare("UPDATE efficiency_proposals SET decided_at = ? WHERE id = ?").bind(new Date(Date.now() - days * 86_400_000).toISOString(), id).run();
    await ago(29);
    await file(c, await job(), 200);
    await ago(31);
    expect((await file(c, await job(), 201)).id).not.toBe(id);
  });

  it("an accepted proposal takes evidence until its fix job closes", async () => {
    const c = cause();
    const { id } = await file(c, await job(), 201);
    const fix = await job("hub", "agent-improvement", "building");
    expect(await (await decide(id, { decision: "accept", fix_job_id: fix, reason: "worth it" })).json()).toMatchObject({ state: "accepted", fix_job_id: fix });
    expect(await file(c, await job(), 200)).toMatchObject({ id, state: "accepted" });
    await env.DB.prepare("UPDATE jobs SET state = 'done' WHERE id = ?").bind(fix).run();
    const next = await file(c, await job(), 201);
    expect(next.id).not.toBe(id);
    await env.DB.prepare("UPDATE jobs SET state = 'building' WHERE id = ?").bind(fix).run(); // reopened: both live
    expect((await file(c, await job(), 200)).id).toBe(next.id);
  });

  it("is made once: a second one is 409, an unknown proposal 404", async () => {
    const { id } = await file(cause(), await job(), 201);
    const both = await Promise.all([decide(id, dismiss), decide(id, dismiss)]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    expect((await decide("nope", dismiss)).status).toBe(404);
  });

  it("needs a reason, and to accept a fix job of the proposal's own board", async () => {
    const { id } = await file(cause(), await job(), 201);
    const fix_job_id = await job("hub", "hub-fixes", "building");
    const closed = await job("hub", "agent-improvement", "failed");
    for (const b of [{ decision: "dismiss" }, { decision: "dismiss", reason: "  " }, { decision: "accept", reason: "r" }, { decision: "later", reason: "r" },
      { ...dismiss, fix_job_id }, { decision: "accept", reason: "r", fix_job_id }, { decision: "accept", reason: "r", fix_job_id: "nope" }, { decision: "accept", reason: "r", fix_job_id: closed }])
      expect((await decide(id, b)).status, JSON.stringify(b)).toBe(422);
  });
});

describe("efficiency proposals: who may do what", () => {
  it("only a hub-lane device reads and decides", async () => {
    const { id } = await file(cause(), await job(), 201);
    for (const d of [personal, await makeDevice("work")]) {
      expect((await deviceCall(d, "GET", "/efficiency-proposals?state=open")).status).toBe(403);
      expect((await decide(id, dismiss, d)).status).toBe(403);
    }
    expect((await personCall("GET", "/efficiency-proposals?state=open")).status).toBe(404);
    expect(await countRows("efficiency_proposals", "id = ? AND state = 'open'", id)).toBe(1);
  });

  it("a device files only for a job of its own lane, and the answer shows nothing of other lanes' evidence", async () => {
    const c = cause();
    expect((await post(personal, body(c, await job("work")))).status).toBe(403);
    expect((await post(personal, body(c, "nope"))).status).toBe(403);
    await file(c, await job(), 201);
    const other = await makeDevice("work");
    const r = await post(other, body(c, await job("work")));
    expect(Object.keys((await r.json()) as object).sort()).toEqual(["added", "board_id", "cause", "created", "id", "state"]);
  });

  it("refuses a body it does not know", async () => {
    const id = await job();
    for (const over of [{ board_id: "general-hub" }, { excess_minutes: -1 }, { excess_usd: "2" }, { cause: "" }, { cause: "slow: two words" }, { title: "" }, { evidence: "" }, { extra: 1 }])
      expect((await post(personal, body(cause(), id, over))).status, JSON.stringify(over)).toBe(422);
    expect((await deviceCall(hub, "GET", "/efficiency-proposals")).status).toBe(422);
    expect((await deviceCall(hub, "GET", "/efficiency-proposals?state=accepted")).status).toBe(422);
  });
});
