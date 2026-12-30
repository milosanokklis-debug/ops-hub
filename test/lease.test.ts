import { createExecutionContext, createScheduledController, env, waitOnExecutionContext } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { expireLeases } from "../src/lease";
import wranglerToml from "../wrangler.toml?raw";
import { countRows, deviceCall, makeDevice, personCall, type TestDevice } from "./helpers";

interface Job { id: string; state: string; attempts: number; lease_expires_at: string | null }
const MIN = 60_000;

let seq = 0;
async function createJob(): Promise<Job> {
  const n = `${++seq}-${crypto.randomUUID().slice(0, 8)}`;
  const r = await personCall("POST", "/jobs", { lane: "work", repo: "owner/lease", path: `p/${n}`, title: "t", prompt: "p", idempotency_key: `lease-${n}`, flow: "v1" });
  return (await r.json()) as Job;
}

/** A job straight in D1 with the given state, lease and attempts. */
async function seedJob(state: string, leaseMs: number | null, attempts = 0): Promise<string> {
  const j = await createJob();
  await env.DB.prepare("UPDATE jobs SET state = ?, lease_expires_at = ?, attempts = ?, claimed_by = 'dev-x' WHERE id = ?")
    .bind(state, leaseMs === null ? null : new Date(leaseMs).toISOString(), attempts, j.id).run();
  return j.id;
}

async function tick(atMs: number) {
  const handler = worker as ExportedHandler<Env>;
  expect(typeof handler.scheduled, "the Worker exports a scheduled handler").toBe("function");
  const ctx = createExecutionContext();
  await handler.scheduled!(createScheduledController({ scheduledTime: atMs, cron: "* * * * *" }), env, ctx);
  await waitOnExecutionContext(ctx);
}

const row = (id: string) =>
  env.DB.prepare("SELECT state, attempts, lease_expires_at, claimed_by FROM jobs WHERE id = ?").bind(id)
    .first<{ state: string; attempts: number; lease_expires_at: string | null; claimed_by: string | null }>();
const events = (id: string) => countRows("events", "subject_id = ?", id);

describe("lease timer", () => {
  it("AC-7.1 a claimed job never renewed is ready again after 11 minutes, unchanged after 9", async () => {
    await env.DB.prepare("UPDATE jobs SET state = 'done' WHERE state = 'ready'").run();
    const d = await makeDevice("work");
    const job = await createJob();
    const t = Date.now();
    const c = await deviceCall(d, "POST", "/queue/claim");
    expect(((await c.json()) as Job).id).toBe(job.id);
    const before = await events(job.id);

    await tick(t + 9 * MIN);
    expect(await row(job.id)).toMatchObject({ state: "claimed", attempts: 0 });
    expect(await events(job.id)).toBe(before);

    await tick(t + 11 * MIN);
    expect(await row(job.id)).toEqual({ state: "ready", attempts: 1, lease_expires_at: null, claimed_by: null });
    expect(await events(job.id)).toBe(before + 1);
    const ev = await env.DB.prepare("SELECT actor, type FROM events WHERE subject_id = ? ORDER BY id DESC LIMIT 1").bind(job.id).first();
    expect(ev).toEqual({ actor: "hub", type: "job.lease_expired" });

    // The expired holder has lost the lease.
    expect((await deviceCall(d, "POST", `/queue/${job.id}/renew`)).status).toBe(409);
  });

  it("AC-7.2 expired claimed, questions and running jobs return to ready; review and done are untouched", async () => {
    const t = Date.now();
    const past = t - MIN;
    const ids = { claimed: await seedJob("claimed", past), questions: await seedJob("questions", past), running: await seedJob("running", past) };
    const review = await seedJob("review", past);
    const done = await seedJob("done", past);
    const live = await seedJob("running", t + 5 * MIN);
    await tick(t);
    for (const [state, id] of Object.entries(ids)) {
      expect(await row(id), state).toMatchObject({ state: "ready", attempts: 1, lease_expires_at: null });
      expect(await events(id)).toBe(2);
    }
    expect(await row(review)).toMatchObject({ state: "review", attempts: 0 });
    expect(await row(done)).toMatchObject({ state: "done", attempts: 0 });
    expect(await row(live)).toMatchObject({ state: "running", attempts: 0 });
    for (const id of [review, done, live]) expect(await events(id)).toBe(1);
  });

  it("AC-7.2 an expiry closes the job's open questions, so the next holder can report and answers do not hang", async () => {
    await env.DB.prepare("UPDATE jobs SET state = 'done' WHERE state = 'ready'").run();
    const d = await makeDevice("work");
    const job = await createJob();
    const t = Date.now();
    await deviceCall(d, "POST", "/queue/claim");
    const asked = (await (await deviceCall(d, "POST", `/queue/${job.id}/ask`, { text: "Which branch?" })).json()) as Job & { questions: { id: string }[] };
    const qid = asked.questions[0].id;
    // Earlier tests leave jobs that this tick would also re-queue; only this job may come back to ready.
    await env.DB.prepare("UPDATE jobs SET state = 'done' WHERE id != ? AND state IN ('ready', 'claimed', 'questions', 'running')").bind(job.id).run();
    await tick(t + 11 * MIN);
    const q = await env.DB.prepare("SELECT answer, answered_at FROM questions WHERE id = ?").bind(qid).first<{ answer: string | null; answered_at: string | null }>();
    expect(q?.answer).toBeTruthy();
    expect(q?.answered_at).toBeTruthy();
    expect(await events(qid)).toBe(2);
    expect((await personCall("POST", `/questions/${qid}/answer`, { answer: "late" })).status).toBe(422);
    const again = (await (await deviceCall(d, "POST", "/queue/claim")).json()) as Job;
    expect(again.id).toBe(job.id);
    const r = (await (await deviceCall(d, "POST", `/queue/${job.id}/report`, { note: "PR open", state: "review" })).json()) as Job;
    expect(r.state).toBe("review");
  });

  it("AC-7.3 an expiry that brings attempts to 3 sends the job to dead", async () => {
    const t = Date.now();
    const id = await seedJob("running", t - MIN, 2);
    await tick(t);
    expect(await row(id)).toMatchObject({ state: "dead", attempts: 3, lease_expires_at: null });
    expect(await events(id)).toBe(2);
  });

  it("AC-7.4 wrangler.toml runs the timer every minute", () => {
    const triggers = wranglerToml.slice(wranglerToml.indexOf("[triggers]"));
    expect(triggers).toMatch(/^\[triggers\]\s*\ncrons\s*=\s*\[\s*"\* \* \* \* \*"\s*\]/);
  });
});

describe("v3.26 a building job waiting on the owner keeps its attempts on lease expiry", () => {
  const QUALIFY = { handoff: "# Handoff\n\nDo the thing.", brief: "Adds the thing.", agent: "ui-layout", tier: "opus", mode: "light", reasoning: "A new page." };
  const post = (d: TestDevice, id: string, op: string, b?: unknown) => deviceCall(d, "POST", `/queue/${id}/${op}`, b);

  /** A v3 job building on d with attempts 2, an expired lease and one open question for the audience. */
  async function waiting(d: TestDevice, audience: "owner" | "steven", text = "ART DIRECTION (round 1): A | B | C"): Promise<{ id: string; qid: string }> {
    await env.DB.prepare("UPDATE jobs SET state = 'done', lease_expires_at = NULL, claimed_by = NULL WHERE state NOT IN ('done', 'dead', 'failed')").run();
    const n = `${++seq}-${crypto.randomUUID().slice(0, 8)}`;
    const j = (await (await personCall("POST", "/jobs", { lane: "work", repo: "owner/wait", path: `p/${n}`, title: "t", prompt: "p", idempotency_key: `wait-${n}`, flow: "v3" })).json()) as Job;
    expect((await personCall("POST", `/jobs/${j.id}/submit`)).status).toBe(200);
    expect((await deviceCall(d, "POST", "/queue/claim", { stage: "qualifying" })).status).toBe(200);
    expect((await post(d, j.id, "qualify", QUALIFY)).status).toBe(200);
    expect((await personCall("POST", `/jobs/${j.id}/approve`, {})).status).toBe(200);
    const c = (await (await deviceCall(d, "POST", "/queue/claim", { stage: "approved" })).json()) as Job;
    expect([c.id, c.state]).toEqual([j.id, "building"]);
    const asked = (await (await post(d, j.id, "ask", { text, audience })).json()) as Job & { questions: { id: string }[] };
    await env.DB.prepare("UPDATE jobs SET attempts = 2, lease_expires_at = ? WHERE id = ?").bind(new Date(Date.now() - 1000).toISOString(), j.id).run();
    return { id: j.id, qid: asked.questions[0].id };
  }
  const open = (qid: string) => env.DB.prepare("SELECT answer FROM questions WHERE id = ?").bind(qid).first<{ answer: string | null }>();

  it("AC-7.5 an open owner question: back to approved, attempts kept, question open; a claim resumes it", async () => {
    const d = await makeDevice("work");
    const { id, qid } = await waiting(d, "owner");
    await expireLeases(env.DB, Date.now());
    expect(await row(id)).toMatchObject({ state: "approved", attempts: 2, lease_expires_at: null, claimed_by: null });
    expect(await open(qid)).toEqual({ answer: null });
    const c = (await (await deviceCall(d, "POST", "/queue/claim", { stage: "approved" })).json()) as Job;
    expect([c.id, c.state, c.attempts]).toEqual([id, "building", 2]);
    expect(await open(qid)).toEqual({ answer: null });
  });

  it("v3.122 a question that waits for the project manager keeps the attempts too", async () => {
    const d = await makeDevice("work");
    const { id, qid } = await waiting(d, "steven", "FOR THE PM (question)\nWhich plan?");
    await expireLeases(env.DB, Date.now());
    expect(await row(id)).toMatchObject({ state: "approved", attempts: 2, lease_expires_at: null });
    expect(await open(qid)).toEqual({ answer: null });
  });

  it("AC-7.5 only a steven question: attempts + 1 and dead at 3, as before", async () => {
    const d = await makeDevice("work");
    const { id } = await waiting(d, "steven");
    await expireLeases(env.DB, Date.now());
    expect(await row(id)).toMatchObject({ state: "dead", attempts: 3 });
  });
});

describe("the lease loop skips its batch when nothing expired", () => {
  const spyDb = () => {
    const batch = vi.fn((s: D1PreparedStatement[]) => env.DB.batch(s));
    return { db: { prepare: (q: string) => env.DB.prepare(q), batch } as unknown as D1Database, batch };
  };
  const allEvents = () => countRows("events", "1");

  it("AC-2.1 no expired lease: no batch is sent and no event is written", async () => {
    const now = Date.now();
    await expireLeases(env.DB, now);
    const id = await seedJob("claimed", now + 5 * MIN);
    const before = await allEvents();
    const { db, batch } = spyDb();
    await expireLeases(db, now);
    expect(batch).not.toHaveBeenCalled();
    expect(await allEvents()).toBe(before);
    expect(await row(id)).toMatchObject({ state: "claimed", attempts: 0 });
  });

  it("AC-2.1 one expired lease: one batch, the job moves as before", async () => {
    const now = Date.now();
    const id = await seedJob("claimed", now - MIN);
    const before = await events(id);
    const { db, batch } = spyDb();
    await expireLeases(db, now);
    expect(batch).toHaveBeenCalledTimes(1);
    expect(await row(id)).toEqual({ state: "ready", attempts: 1, lease_expires_at: null, claimed_by: null });
    expect(await events(id)).toBe(before + 1);
  });
});
