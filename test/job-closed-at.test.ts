import { applyD1Migrations, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { processDeliveries } from "../src/github";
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

describe("closed_at on every write that closes a job", () => {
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
