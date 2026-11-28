import { createExecutionContext, createScheduledController, env, waitOnExecutionContext } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import worker from "../src/index";
import wranglerToml from "../wrangler.toml?raw";
import { countRows, deviceCall, makeDevice, personCall } from "./helpers";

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
