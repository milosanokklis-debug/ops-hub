import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { deviceCall, makeDevice, personCall, type TestDevice } from "./helpers";
import { consoleCall, consoleTurn } from "./console-helpers";

// v3.25: on a PLAN job only the owner (a person, or the console in an owner turn) answers, approves or allows a merge.
interface Job { id: string; state: string; drive: string; merge_allowed_at: string | null; merge_allowed_by: string | null; questions: { id: string; answer: string | null }[]; progress: { actor: string; text: string }[] }

let n = 0;
async function job(state: string, drive: "plan" | "auto", createdBy = "person:owner@example.edu"): Promise<string> {
  const id = `pg-${++n}-${crypto.randomUUID().slice(0, 8)}`;
  const at = new Date().toISOString();
  await env.DB.prepare(
    `INSERT INTO jobs (id, lane, repo, path, title, prompt, idempotency_key, state, attempts, created_at, updated_at, flow, created_by, agent, tier, mode, drive)
     VALUES (?, 'work', 'owner/pg', ?, 'Plan gate', 'p', ?, ?, 0, ?, ?, 'v3', ?, 'ops-builder', 'sonnet', 'light', ?)`,
  ).bind(id, `src/${id}`, id, state, at, at, createdBy, drive).run();
  return id;
}
async function question(jobId: string, audience: "owner" | "steven" = "owner"): Promise<string> {
  const id = `q-${jobId}-${audience}`;
  await env.DB.prepare("INSERT INTO questions (id, job_id, text, asked_at, audience) VALUES (?, ?, 'Which?', ?, ?)").bind(id, jobId, new Date().toISOString(), audience).run();
  return id;
}
const stateOf = async (id: string) => (await env.DB.prepare("SELECT state FROM jobs WHERE id = ?").bind(id).first<{ state: string }>())!.state;
const errorOf = async (r: Response) => ((await r.json()) as { error: string }).error;
const settings = (s: Record<string, boolean>) => personCall("PUT", "/settings", s);

let w: TestDevice;
beforeEach(async () => {
  await env.DB.prepare("DELETE FROM kv WHERE key = 'settings'").run();
  w = await makeDevice("work");
});

describe("v3.25 PLAN gates", () => {
  it("AC-2.1 a lane device answering an owner question of a PLAN job is 403 and nothing changes; AUTO is 200", async () => {
    const p = await job("needs_answers", "plan");
    const qp = await question(p);
    const r = await deviceCall(w, "POST", `/questions/${qp}/answer`, { answer: "D1" });
    expect(r.status).toBe(403);
    expect(await errorOf(r)).toBe("forbidden");
    expect(await stateOf(p)).toBe("needs_answers");
    const a = await job("needs_answers", "auto");
    const qa = await question(a);
    expect((await deviceCall(w, "POST", `/questions/${qa}/answer`, { answer: "D1" })).status).toBe(200);
    expect(await stateOf(a)).toBe("qualifying");
  });

  it("AC-2.1 the v3.13 answer switch does not open a PLAN job either", async () => {
    expect((await settings({ device_answer_work: true })).status).toBe(200);
    const p = await job("building", "plan");
    const q = await question(p);
    expect((await deviceCall(w, "POST", `/questions/${q}/answer`, { answer: "x" })).status).toBe(403);
  });

  it("AC-2.1 a device answers a steven question of a PLAN Builder as before", async () => {
    const p = await job("building", "plan");
    const q = await question(p, "steven");
    expect((await deviceCall(w, "POST", `/questions/${q}/answer`, { answer: "x" })).status).toBe(200);
  });

  it("AC-2.1 device self-approval through the v3.13 switch is 403 on a PLAN job", async () => {
    expect((await settings({ device_self_approve_work: true })).status).toBe(200);
    const p = await job("awaiting_approval", "plan", `device:${w.id}`);
    const r = await deviceCall(w, "POST", `/jobs/${p}/approve`, {});
    expect(r.status).toBe(403);
    expect(await stateOf(p)).toBe("awaiting_approval");
    const a = await job("awaiting_approval", "auto", `device:${w.id}`);
    expect((await deviceCall(w, "POST", `/jobs/${a}/approve`, {})).status).toBe(200);
  });

  it("AC-2.1 the console approves a PLAN job only in an owner turn", async () => {
    const p = await job("awaiting_approval", "plan");
    const ev = await consoleTurn(w, "event");
    const r = await consoleCall(w, "POST", `/console/jobs/${p}/approve`, {}, ev);
    expect(r.status).toBe(403);
    expect(await stateOf(p)).toBe("awaiting_approval");
    const a = await job("awaiting_approval", "auto");
    expect((await consoleCall(w, "POST", `/console/jobs/${a}/approve`, {}, ev)).status).toBe(200);
    const own = await consoleTurn(w, "owner");
    expect((await consoleCall(w, "POST", `/console/jobs/${p}/approve`, {}, own)).status).toBe(200);
    expect(await stateOf(p)).toBe("approved");
  });

  it("AC-2.1 the console answers for a PLAN job only in an owner turn", async () => {
    const p = await job("needs_answers", "plan");
    const q = await question(p);
    const ev = await consoleTurn(w, "event");
    expect((await consoleCall(w, "POST", `/console/jobs/${p}/questions/${q}/answer`, { answer: "x" }, ev)).status).toBe(403);
    expect(await stateOf(p)).toBe("needs_answers");
    const own = await consoleTurn(w, "owner");
    expect((await consoleCall(w, "POST", `/console/jobs/${p}/questions/${q}/answer`, { answer: "x" }, own)).status).toBe(200);
  });
});

describe("v3.25 allow-merge", () => {
  it("AC-2.2 a person allows a PLAN job's merge: fields set, event and audit", async () => {
    const p = await job("review", "plan");
    const r = await personCall("POST", `/jobs/${p}/allow-merge`, { note: "ship it" });
    expect(r.status).toBe(200);
    const j = (await r.json()) as Job;
    expect(j.merge_allowed_by).toBe("person:owner@example.edu");
    expect(j.merge_allowed_at).not.toBeNull();
    expect(j.progress.some((e) => e.text === "merge allowed by person:owner@example.edu: ship it")).toBe(true);
    expect(await env.DB.prepare("SELECT 1 FROM events WHERE type = 'job.merge_allowed' AND subject_id = ?").bind(p).first()).not.toBeNull();
  });

  it("AC-2.2 AUTO, already allowed, or done is 409 bad_state", async () => {
    const a = await job("review", "auto");
    const r = await personCall("POST", `/jobs/${a}/allow-merge`, {});
    expect(r.status).toBe(409);
    expect(await errorOf(r)).toBe("bad_state");
    const p = await job("review", "plan");
    expect((await personCall("POST", `/jobs/${p}/allow-merge`, {})).status).toBe(200);
    expect((await personCall("POST", `/jobs/${p}/allow-merge`, {})).status).toBe(409);
    const d = await job("done", "plan");
    expect((await personCall("POST", `/jobs/${d}/allow-merge`, {})).status).toBe(409);
  });

  it("AC-2.2 the console allows a merge only in an owner turn; a lane device cannot at all", async () => {
    const p = await job("review", "plan");
    const ev = await consoleTurn(w, "event");
    const r = await consoleCall(w, "POST", `/console/jobs/${p}/allow-merge`, {}, ev);
    expect(r.status).toBe(403);
    expect((await env.DB.prepare("SELECT merge_allowed_at FROM jobs WHERE id = ?").bind(p).first<{ merge_allowed_at: string | null }>())!.merge_allowed_at).toBeNull();
    expect((await deviceCall(w, "POST", `/jobs/${p}/allow-merge`, {})).status).toBe(404);
    const own = await consoleTurn(w, "owner");
    const ok = await consoleCall(w, "POST", `/console/jobs/${p}/allow-merge`, {}, own);
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as Job).merge_allowed_by).toBe("console:work");
  });
});
