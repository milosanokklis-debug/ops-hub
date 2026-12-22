import { applyD1Migrations, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { processDeliveries } from "../src/github";
import { expireLeases } from "../src/lease";
import { deviceCall, makeDevice, personCall } from "./helpers";
import { newProject, sec } from "./project-helpers";

const closedAt = async (id: string) =>
  (await env.DB.prepare("SELECT closed_at FROM jobs WHERE id = ?").bind(id).first<{ closed_at: string | null }>())!.closed_at;
const eventAt = async (id: string, type: string) =>
  (await env.DB.prepare("SELECT MAX(at) AS at FROM events WHERE subject_id = ? AND type = ?").bind(id, type).first<{ at: string }>())!.at;

/** A v3 work job this device builds. */
async function building() {
  const d = await makeDevice("work");
  const { id } = (await (await personCall("POST", "/jobs", {
    lane: "work", repo: "o/closed", path: ".", title: "Close me", prompt: "p", idempotency_key: crypto.randomUUID(), flow: "v3",
  })).json()) as { id: string };
  await env.DB.prepare("UPDATE jobs SET state = 'building', claimed_by = ?, lease_expires_at = ? WHERE id = ?")
    .bind(d.id, new Date(Date.now() + 600_000).toISOString(), id).run();
  return { d, id };
}

async function merged(url: string): Promise<void> {
  const payload = { action: "closed", pull_request: { html_url: url, merged: true } };
  await env.DB.prepare("INSERT INTO webhook_deliveries (id, event, payload, received_at) VALUES (?, 'pull_request', ?, ?)")
    .bind(crypto.randomUUID(), JSON.stringify(payload), new Date().toISOString()).run();
  await processDeliveries(env, Date.now());
}

describe("jobs.closed_at migration", () => {
  const db = env.MIG_DB;
  const job = (id: string, state: string, note: string | null = null) =>
    db.prepare(
      `INSERT INTO jobs (id, lane, repo, path, title, prompt, idempotency_key, state, note, attempts, created_at, updated_at, flow)
       VALUES (?, 'work', 'o/r', '.', 't', 'p', ?, ?, ?, 0, '2026-11-24T10:00:00.000Z', '2026-11-30T10:00:00.000Z', 'v3')`,
    ).bind(id, `k-${id}`, state, note);
  const ev = (id: string, type: string, at: string) =>
    db.prepare("INSERT INTO events (at, actor, type, subject_id) VALUES (?, 'x', ?, ?)").bind(at, type, id);

  it("backfills done and cancelled jobs from their latest event and leaves the rest null", async () => {
    const own = env.TEST_MIGRATIONS.find((m) => m.name.endsWith("_job_closed_at.sql"));
    expect(own?.name).toBeDefined();
    await applyD1Migrations(db, env.TEST_MIGRATIONS.filter((m) => m.name < own!.name));
    await db.batch([
      job("ca-done", "done"), ev("ca-done", "job.done", "2026-11-24T11:00:00.000Z"), ev("ca-done", "job.done", "2026-11-24T12:00:00.000Z"),
      job("ca-cancelled", "failed", "cancelled: no"), ev("ca-cancelled", "job.cancelled", "2026-11-25T12:00:00.000Z"),
      job("ca-merged-late", "done"), ev("ca-merged-late", "job.cancelled", "2026-11-25T12:00:00.000Z"), ev("ca-merged-late", "job.done", "2026-11-26T12:00:00.000Z"),
      job("ca-noevent", "done"),
      job("ca-open", "approved"), ev("ca-open", "job.done", "2026-11-24T11:00:00.000Z"),
    ]);
    await applyD1Migrations(db, env.TEST_MIGRATIONS);
    const { results } = await db.prepare("SELECT id, closed_at FROM jobs WHERE id LIKE 'ca-%' ORDER BY id").all();
    expect(results).toEqual([
      { id: "ca-cancelled", closed_at: "2026-11-25T12:00:00.000Z" },
      { id: "ca-done", closed_at: "2026-11-24T12:00:00.000Z" },
      { id: "ca-merged-late", closed_at: "2026-11-26T12:00:00.000Z" },
      { id: "ca-noevent", closed_at: null },
      { id: "ca-open", closed_at: null },
    ]);
  });
});

describe("jobs_group_closed migration", () => {
  const db = env.MIG_DB;
  const job = (id: string, state: string, note: string | null = null, closedAt: string | null = null) =>
    db.prepare(
      `INSERT INTO jobs (id, lane, repo, path, title, prompt, idempotency_key, state, note, attempts, created_at, updated_at, flow, closed_at)
       VALUES (?, 'work', 'o/r', '.', 't', 'p', ?, ?, ?, 0, '2026-11-24T10:00:00.000Z', '2026-11-30T10:00:00.000Z', 'v3', ?)`,
    ).bind(id, `k-${id}`, state, note, closedAt);
  const ev = (id: string, type: string, at: string) =>
    db.prepare("INSERT INTO events (at, actor, type, subject_id) VALUES (?, 'x', ?, ?)").bind(at, type, id);

  it("dates dead and failed jobs from their latest failure and leaves every other job as it was", async () => {
    const own = env.TEST_MIGRATIONS.find((m) => m.name.endsWith("_job_group_closed.sql"));
    expect(own?.name).toBeDefined();
    await applyD1Migrations(db, env.TEST_MIGRATIONS);
    await db.batch([
      db.prepare("DROP INDEX jobs_group_closed"),
      db.prepare("DELETE FROM d1_migrations WHERE name = ?").bind(own!.name),
      job("gc-dead-expired", "dead"), ev("gc-dead-expired", "job.failed", "2026-11-24T11:00:00.000Z"), ev("gc-dead-expired", "job.lease_expired", "2026-11-24T12:00:00.000Z"),
      job("gc-dead-failed", "dead"), ev("gc-dead-failed", "job.lease_expired", "2026-11-24T11:00:00.000Z"), ev("gc-dead-failed", "job.failed", "2026-11-25T12:00:00.000Z"),
      job("gc-dead-noevent", "dead"),
      job("gc-failed", "failed", "broke"), ev("gc-failed", "job.failed", "2026-11-26T12:00:00.000Z"),
      job("gc-failed-nonote", "failed"), ev("gc-failed-nonote", "job.failed", "2026-11-26T13:00:00.000Z"),
      job("gc-cancelled", "failed", "cancelled: no"), ev("gc-cancelled", "job.failed", "2026-11-26T12:00:00.000Z"),
      job("gc-done", "done", null, "2026-11-27T12:00:00.000Z"), ev("gc-done", "job.failed", "2026-11-26T12:00:00.000Z"),
      job("gc-open", "approved"), ev("gc-open", "job.failed", "2026-11-26T12:00:00.000Z"),
    ]);
    await applyD1Migrations(db, env.TEST_MIGRATIONS);
    const { results } = await db.prepare("SELECT id, closed_at FROM jobs WHERE id LIKE 'gc-%' ORDER BY id").all();
    expect(results).toEqual([
      { id: "gc-cancelled", closed_at: null },
      { id: "gc-dead-expired", closed_at: "2026-11-24T12:00:00.000Z" },
      { id: "gc-dead-failed", closed_at: "2026-11-25T12:00:00.000Z" },
      { id: "gc-dead-noevent", closed_at: null },
      { id: "gc-done", closed_at: "2026-11-27T12:00:00.000Z" },
      { id: "gc-failed", closed_at: "2026-11-26T12:00:00.000Z" },
      { id: "gc-failed-nonote", closed_at: "2026-11-26T13:00:00.000Z" },
      { id: "gc-open", closed_at: null },
    ]);
  });
});

describe("closed_at on every write that closes a job", () => {
  const row = (id: string) => env.DB.prepare("SELECT state, closed_at FROM jobs WHERE id = ?").bind(id).first<{ state: string; closed_at: string | null }>();
  const lastAttempt = (id: string) => env.DB.prepare("UPDATE jobs SET attempts = 2 WHERE id = ?").bind(id).run();

  it("the last failed attempt sets it, and a retry clears it", async () => {
    const { d, id } = await building();
    await lastAttempt(id);
    expect((await deviceCall(d, "POST", `/queue/${id}/complete`, { result: "failed" })).status).toBe(200);
    expect(await row(id)).toEqual({ state: "dead", closed_at: await eventAt(id, "job.failed") });
    expect((await personCall("POST", `/jobs/${id}/retry`, {})).status).toBe(200);
    expect(await closedAt(id)).toBeNull();
  });

  it("a lease that expires on the last attempt sets it, on an earlier one not", async () => {
    const [last, early] = [await building(), await building()];
    await lastAttempt(last.id);
    await env.DB.prepare("UPDATE jobs SET lease_expires_at = '2026-01-01T00:00:00.000Z' WHERE id IN (?, ?)").bind(last.id, early.id).run();
    expect(await expireLeases(env.DB, Date.now())).toBe(true);
    expect(await row(last.id)).toEqual({ state: "dead", closed_at: await eventAt(last.id, "job.lease_expired") });
    expect(await row(early.id)).toEqual({ state: "approved", closed_at: null });
  });

  it("a lease that expires while the job waits on the owner never sets it", async () => {
    const { id } = await building();
    await lastAttempt(id);
    await env.DB.batch([
      env.DB.prepare("UPDATE jobs SET lease_expires_at = '2026-01-01T00:00:00.000Z' WHERE id = ?").bind(id),
      env.DB.prepare("INSERT INTO questions (id, job_id, text, asked_at, audience) VALUES (?, ?, 'q', '2026-01-01T00:00:00.000Z', 'owner')").bind(crypto.randomUUID(), id),
    ]);
    await expireLeases(env.DB, Date.now());
    expect(await row(id)).toEqual({ state: "approved", closed_at: null });
  });

  it("complete sets it, and later flags and progress do not move it", async () => {
    const { d, id } = await building();
    expect((await deviceCall(d, "POST", `/queue/${id}/progress`, { text: "working" })).status).toBe(200);
    expect(await closedAt(id)).toBeNull();
    expect((await deviceCall(d, "POST", `/queue/${id}/complete`, { result: "done" })).status).toBe(200);
    const at = await closedAt(id);
    expect(at).toBe(await eventAt(id, "job.done"));
    expect((await deviceCall(d, "POST", `/queue/${id}/progress`, { text: "after the merge" })).status).toBe(200);
    await deviceCall(d, "POST", `/jobs/${id}/flags`, { kind: "stalled", reason: "x" });
    expect(await closedAt(id)).toBe(at);
  });

  it("a failed run that goes back to the queue has none", async () => {
    const { d, id } = await building();
    expect((await deviceCall(d, "POST", `/queue/${id}/complete`, { result: "failed" })).status).toBe(200);
    expect(await closedAt(id)).toBeNull();
  });

  it("cancel sets it, and a second cancel does not move it", async () => {
    const { id } = await building();
    expect((await personCall("POST", `/jobs/${id}/cancel`, {})).status).toBe(200);
    const at = await closedAt(id);
    expect(at).toBe(await eventAt(id, "job.cancelled"));
    await personCall("POST", `/jobs/${id}/cancel`, {});
    expect(await closedAt(id)).toBe(at);
  });

  it("a merged PR sets it", async () => {
    const { id } = await building();
    const url = `https://github.com/o/closed/pull/${Date.now()}`;
    await env.DB.prepare("UPDATE jobs SET pr_url = ? WHERE id = ?").bind(url, id).run();
    await merged(url);
    const at = await closedAt(id);
    expect(at).not.toBeNull();
    expect(at).toBe(await eventAt(id, "job.done"));
  });

  it("a cancelled job whose PR merges later is done, closed at the merge", async () => {
    const { id } = await building();
    const url = `https://github.com/o/closed/pull/${crypto.randomUUID()}`;
    expect((await personCall("POST", `/jobs/${id}/cancel`, {})).status).toBe(200);
    await env.DB.prepare("UPDATE jobs SET pr_url = ?, closed_at = '2026-01-01T00:00:00.000Z' WHERE id = ?").bind(url, id).run();
    await merged(url);
    expect(await closedAt(id)).toBe(await eventAt(id, "job.done"));
  });

  it("starting a project sets it on the plan job", async () => {
    const p = await newProject();
    await personCall("PUT", `/projects/${p.id}/sections`, { sections: [sec("a")] });
    expect((await personCall("POST", `/projects/${p.id}/state`, { state: "active" })).status).toBe(200);
    const plan = p.jobs.find((j) => j.project_role === "plan")!;
    const at = await closedAt(plan.id);
    expect(at).not.toBeNull();
    expect(at).toBe(await eventAt(plan.id, "job.done"));
  });
});
