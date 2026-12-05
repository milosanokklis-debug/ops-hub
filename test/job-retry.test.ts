import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { makeDevice, personCall, type TestDevice } from "./helpers";
import { consoleCall, consoleTurn } from "./console-helpers";

interface Job { id: string; state: string; attempts: number; progress: { text: string; actor: string }[] }

let n = 0;
async function job(lane: "personal" | "work", state: string, o: { note?: string; flow?: string; events?: string[] } = {}): Promise<string> {
  const id = `rt-${lane}-${++n}-${crypto.randomUUID().slice(0, 8)}`;
  const at = "2026-12-01T10:00:00.000Z";
  await env.DB.prepare(
    `INSERT INTO jobs (id, lane, repo, path, title, prompt, idempotency_key, state, attempts, created_at, updated_at, flow, agent, tier, mode, note, auto_retries, claimed_by, lease_expires_at)
     VALUES (?, ?, 'owner/rt', '.', 'Retry', 'p', ?, ?, 3, ?, ?, ?, 'ops-builder', 'sonnet', 'light', ?, 2, 'dev-x', ?)`,
  ).bind(id, lane, id, state, at, at, o.flow ?? "v3", o.note ?? "boom", at).run();
  for (const type of o.events ?? []) await env.DB.prepare("INSERT INTO events (at, actor, type, subject_id) VALUES (?, 'person:o', ?, ?)").bind(at, type, id).run();
  return id;
}
const row = (id: string) => env.DB.prepare("SELECT state, attempts, auto_retries, claimed_by, lease_expires_at FROM jobs WHERE id = ?").bind(id).first<Record<string, unknown>>();
const retried = async (id: string) => (await env.DB.prepare("SELECT actor FROM events WHERE type = 'job.retried' AND subject_id = ?").bind(id).all()).results.length;

let w: TestDevice;
let t: string;
beforeEach(async () => {
  w = await makeDevice("work");
  t = await consoleTurn(w, "event");
});
const retry = (id: string, body: unknown = {}) => consoleCall(w, "POST", `/console/jobs/${id}/retry`, body, t);

describe("POST /console/jobs/:id/retry (v3.48)", () => {
  it("AC-2.1 a dead approved job of the lane goes back to approved with a fresh run and an audit line", async () => {
    const id = await job("work", "dead", { events: ["job.approved"] });
    const r = await retry(id, { note: "pc fixed" });
    expect(r.status).toBe(200);
    const j = (await r.json()) as Job;
    expect(j).toMatchObject({ state: "approved", attempts: 0 });
    expect(await row(id)).toMatchObject({ state: "approved", attempts: 0, auto_retries: 0, claimed_by: null, lease_expires_at: null });
    expect(await retried(id)).toBe(1);
    expect(j.progress.some((p) => p.actor === "console:work" && p.text === "retried by console:work: pc fixed")).toBe(true);
  });

  it("AC-2.2 a dead job with no approval, or rejected after its approval, goes back to qualifying", async () => {
    const a = await job("work", "dead");
    expect((await retry(a)).status).toBe(200);
    expect((await row(a))?.state).toBe("qualifying");
    const b = await job("work", "dead", { events: ["job.approved", "job.rejected"] });
    expect((await retry(b)).status).toBe(200);
    expect((await row(b))?.state).toBe("qualifying");
    const c = await job("work", "dead", { events: ["job.rejected", "job.approved"] });
    expect((await retry(c)).status).toBe(200);
    expect((await row(c))?.state).toBe("approved");
  });

  it("AC-2.3 a failed job is retried; a v1 job goes back to ready", async () => {
    const f = await job("work", "failed", { note: "tests red", events: ["job.approved"] });
    expect((await retry(f)).status).toBe(200);
    expect((await row(f))?.state).toBe("approved");
    const v1 = await job("work", "dead", { flow: "v1" });
    expect((await retry(v1)).status).toBe(200);
    expect((await row(v1))?.state).toBe("ready");
  });

  it("AC-2.4 a cancelled or building job is 409 bad_state and unchanged", async () => {
    for (const id of [await job("work", "failed", { note: "cancelled: obsolete" }), await job("work", "building")]) {
      const r = await retry(id);
      expect(r.status).toBe(409);
      expect(((await r.json()) as { error: string }).error).toBe("bad_state");
      expect(await retried(id)).toBe(0);
    }
  });

  it("AC-2.5 another lane's job is 403 wrong_lane and unchanged", async () => {
    const id = await job("personal", "dead");
    const r = await retry(id);
    expect(r.status).toBe(403);
    expect(((await r.json()) as { error: string }).error).toBe("wrong_lane");
    expect((await row(id))?.state).toBe("dead");
  });

  it("AC-2.6 a section job's retry resets the section's logged state", async () => {
    const id = await job("work", "dead");
    const pid = `rt-p-${id}`;
    await env.DB.prepare("INSERT INTO projects (id, lane, title, proposal, state, repos, idempotency_key, created_by, created_at, updated_at) VALUES (?, 'work', 'P', 'p', 'active', '["owner/rt"]', ?, 'person:o', '2026-12-01', '2026-12-01')").bind(pid, pid).run();
    await env.DB.prepare("INSERT INTO project_sections (id, project_id, key, position, title, summary, repo, job_id, logged_state, created_at, updated_at) VALUES (?, ?, 's1', 0, 'S', 's', 'owner/rt', ?, 'failed', '2026-12-01', '2026-12-01')")
      .bind(`sec-${id}`, pid, id).run();
    await env.DB.prepare("UPDATE jobs SET project_id = ?, section_key = 's1', project_role = 'section' WHERE id = ?").bind(pid, id).run();
    expect((await retry(id)).status).toBe(200);
    expect((await env.DB.prepare("SELECT logged_state FROM project_sections WHERE id = ?").bind(`sec-${id}`).first())?.logged_state).toBeNull();
  });
});

describe("POST /jobs/:id/retry (v3.48)", () => {
  it("AC-2.7 the owner retries a dead job from the board", async () => {
    const id = await job("personal", "dead", { events: ["job.approved"] });
    const r = await personCall("POST", `/jobs/${id}/retry`, {});
    expect(r.status).toBe(200);
    expect(((await r.json()) as Job).progress.some((p) => p.text === "retried by person:owner@example.edu")).toBe(true);
    expect((await row(id))?.state).toBe("approved");
  });
});
