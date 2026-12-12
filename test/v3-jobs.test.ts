import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { expireLeases } from "../src/lease";
import { deviceCall, makeDevice, personCall, type TestDevice } from "./helpers";

interface Question { id: string; text: string; answer: string | null; audience: string; answered_by: string | null }
interface Job {
  id: string; lane: string; repo: string; path: string; state: string; flow?: string; lease_expires_at: string | null; attempts: number;
  pr_url: string | null; handoff: string | null; brief: string | null; agent: string | null; tier: string | null; mode: string | null; reasoning: string | null;
  decision_note: string | null; questions: Question[];
}

let seq = 0;
function body(over: Record<string, unknown> = {}) {
  const n = `${++seq}-${crypto.randomUUID().slice(0, 8)}`;
  return { lane: "work", repo: "owner/v3", path: `src/${n}`, title: "Build it", prompt: "Add the feature", idempotency_key: `v3-${n}`, flow: "v1", ...over };
}

async function createV3(over: Record<string, unknown> = {}): Promise<Job> {
  const r = await personCall("POST", "/jobs", body({ flow: "v3", ...over }));
  expect(r.status).toBe(201);
  return (await r.json()) as Job;
}

/** Takes every open job out of the queue, so a claim only sees what the test creates. */
async function drain() {
  await env.DB.prepare("UPDATE jobs SET state = 'done', lease_expires_at = NULL, claimed_by = NULL WHERE state NOT IN ('done', 'dead', 'failed')").run();
}

const post = (d: TestDevice, id: string, op: string, b?: unknown) => deviceCall(d, "POST", `/queue/${id}/${op}`, b);
const claimStage = (d: TestDevice, stage?: string) => deviceCall(d, "POST", "/queue/claim", stage === undefined ? undefined : { stage });
const types = async (id: string) =>
  (await env.DB.prepare("SELECT type FROM events WHERE subject_id = ? ORDER BY id").bind(id).all<{ type: string }>()).results.map((r) => r.type);
const jobRow = (id: string) => env.DB.prepare("SELECT state, lease_expires_at, claimed_by, attempts FROM jobs WHERE id = ?").bind(id).first<{ state: string; lease_expires_at: string | null; claimed_by: string | null; attempts: number }>();
const pastLease = (id: string) => env.DB.prepare("UPDATE jobs SET lease_expires_at = ? WHERE id = ?").bind(new Date(Date.now() - 1000).toISOString(), id).run();
const QUALIFY = { handoff: "# Handoff\n\nDo the thing.", brief: "Adds the thing.", agent: "ops-builder", tier: "sonnet", mode: "light", reasoning: "Small change in one module." };

/** A v3 job moved to qualifying and held by device d. */
async function heldQualifying(d: TestDevice, over: Record<string, unknown> = {}): Promise<Job> {
  const j = await createV3(over);
  expect((await personCall("POST", `/jobs/${j.id}/submit`)).status).toBe(200);
  const r = await claimStage(d, "qualifying");
  expect(r.status).toBe(200);
  return (await r.json()) as Job;
}

/** A v3 job approved and claimed into building by device d. */
async function building(d: TestDevice, over: Record<string, unknown> = {}): Promise<Job> {
  const j = await heldQualifying(d, over);
  expect((await post(d, j.id, "qualify", QUALIFY)).status).toBe(200);
  expect((await personCall("POST", `/jobs/${j.id}/approve`, {})).status).toBe(200);
  const r = await claimStage(d, "approved");
  expect(r.status).toBe(200);
  return (await r.json()) as Job;
}

beforeEach(drain);

describe("v3 job lifecycle", () => {
  it("AC-3.1 flow v3 creates a draft job; no flow creates a v1 ready job", async () => {
    const j = await createV3();
    expect(j.state).toBe("draft");
    expect(j.flow).toBe("v3");
    expect(await types(j.id)).toEqual(["job.created"]);
    const r = await personCall("POST", "/jobs", body());
    expect(r.status).toBe(201);
    const v1 = (await r.json()) as Job;
    expect(v1.state).toBe("ready");
    expect(v1.flow).toBeUndefined();
    expect((await personCall("POST", "/jobs", body({ flow: "v2" }))).status).toBe(422);
  });

  it("AC-3.1 a device creates a v3 draft in its own lane only, never a v1 job", async () => {
    const d = await makeDevice("work");
    const r = await deviceCall(d, "POST", "/jobs", body({ flow: "v3" }));
    expect(r.status).toBe(201);
    expect(((await r.json()) as Job).state).toBe("draft");
    expect((await deviceCall(d, "POST", "/jobs", body({ flow: "v3", lane: "personal" }))).status).toBe(403);
    // A v1 job stays person-only: 404 under /d/v1, as in v1.
    expect((await deviceCall(d, "POST", "/jobs", body())).status).toBe(404);
  });

  it("AC-3.2 submit moves draft to qualifying (person or lane device); other states are 409", async () => {
    const j = await createV3();
    const r = await personCall("POST", `/jobs/${j.id}/submit`);
    expect(r.status).toBe(200);
    expect(((await r.json()) as Job).state).toBe("qualifying");
    expect(await types(j.id)).toEqual(["job.created", "job.submitted"]);
    const again = await personCall("POST", `/jobs/${j.id}/submit`);
    expect(again.status).toBe(409);
    expect(((await again.json()) as { error: string }).error).toBe("bad_state");

    const d = await makeDevice("work");
    const other = await makeDevice("personal");
    const j2 = await createV3();
    expect((await deviceCall(other, "POST", `/jobs/${j2.id}/submit`)).status).toBe(403);
    expect((await deviceCall(d, "POST", `/jobs/${j2.id}/submit`)).status).toBe(200);
    expect((await personCall("POST", "/jobs/nope/submit")).status).toBe(404);
  });

  it("AC-3.3 claim {stage: qualifying} holds the job under a lease; the state stays qualifying", async () => {
    const d = await makeDevice("work");
    const j = await createV3();
    await personCall("POST", `/jobs/${j.id}/submit`);
    const before = Date.now();
    const r = await claimStage(d, "qualifying");
    expect(r.status).toBe(200);
    const c = (await r.json()) as Job;
    expect(c.id).toBe(j.id);
    expect(c.state).toBe("qualifying");
    expect(Date.parse(c.lease_expires_at!)).toBeGreaterThanOrEqual(before + 10 * 60 * 1000 - 1000);
    expect((await types(j.id)).at(-1)).toBe("job.claimed");
    // Held: a second claim does not get it.
    expect((await claimStage(d, "qualifying")).status).toBe(204);
    // Another lane never sees it.
    expect((await claimStage(await makeDevice("personal"), "qualifying")).status).toBe(204);
    expect((await deviceCall(d, "POST", "/queue/claim", { stage: "building" })).status).toBe(422);
  });

  it("AC-3.4 an owner question moves the job to needs_answers, the last answer back to qualifying", async () => {
    const d = await makeDevice("work");
    const j = await heldQualifying(d);
    const a = await post(d, j.id, "ask", { text: "Which database?" });
    expect(a.status).toBe(200);
    const asked = (await a.json()) as Job;
    expect(asked.state).toBe("needs_answers");
    expect(asked.lease_expires_at).toBeNull();
    expect(asked.questions).toHaveLength(1);
    expect(asked.questions[0].audience).toBe("owner");
    expect((await jobRow(j.id))?.claimed_by).toBeNull();
    // A second question while waiting is refused (the Qualifier no longer holds the job).
    expect((await post(d, j.id, "ask", { text: "And?" })).status).toBe(409);

    const q = asked.questions[0];
    const ans = await personCall("POST", `/questions/${q.id}/answer`, { answer: "D1" });
    expect(ans.status).toBe(200);
    const back = (await ans.json()) as Job;
    expect(back.state).toBe("qualifying");
    expect(back.questions[0].answer).toBe("D1");
    expect(await types(j.id)).toEqual(expect.arrayContaining(["job.asked", "job.qualifying"]));
    const qTypes = await types(q.id);
    expect(qTypes).toEqual(["question.asked", "question.answered"]);
    // It is claimable again.
    const again = await claimStage(d, "qualifying");
    expect(again.status).toBe(200);
    expect(((await again.json()) as Job).id).toBe(j.id);
  });

  it("AC-3.5 qualify stores the handoff and brief and moves the job to awaiting_approval", async () => {
    const d = await makeDevice("work");
    const j = await heldQualifying(d);
    expect((await post(d, j.id, "qualify", { ...QUALIFY, tier: "haiku" })).status).toBe(422);
    expect((await post(d, j.id, "qualify", { ...QUALIFY, reasoning: "two\nlines" })).status).toBe(422);
    expect((await post(d, j.id, "qualify", { ...QUALIFY, extra: 1 })).status).toBe(422);
    const r = await post(d, j.id, "qualify", QUALIFY);
    expect(r.status).toBe(200);
    const q = (await r.json()) as Job;
    expect(q.state).toBe("awaiting_approval");
    expect(q.lease_expires_at).toBeNull();
    expect({ handoff: q.handoff, brief: q.brief, agent: q.agent, tier: q.tier, mode: q.mode, reasoning: q.reasoning }).toEqual(QUALIFY);
    expect((await types(j.id)).at(-1)).toBe("job.qualified");
    // No longer held.
    expect((await post(d, j.id, "qualify", QUALIFY)).status).toBe(409);
  });

  it("AC-3.6 approve and reject (person; see device-permissions for devices) move awaiting_approval on", async () => {
    const d = await makeDevice("work");
    const j = await heldQualifying(d);
    await post(d, j.id, "qualify", QUALIFY);
    await env.DB.prepare("UPDATE jobs SET attempts = 2 WHERE id = ?").bind(j.id).run();
    // v3.9: a device reaches approve and reject, but a work-lane device is always refused.
    expect((await deviceCall(d, "POST", `/jobs/${j.id}/approve`, {})).status).toBe(403);
    expect((await deviceCall(d, "POST", `/jobs/${j.id}/reject`, { note: "no" })).status).toBe(403);
    expect((await personCall("POST", `/jobs/${j.id}/reject`, {})).status).toBe(422);

    const rej = await personCall("POST", `/jobs/${j.id}/reject`, { note: "Use the existing client." });
    expect(rej.status).toBe(200);
    const r = (await rej.json()) as Job;
    expect(r.state).toBe("qualifying");
    expect(r.decision_note).toBe("Use the existing client.");
    expect((await types(j.id)).at(-1)).toBe("job.rejected");
    // v3.62: a sent-back job keeps its handoff; a device still may not approve it (the owner may: approve-anytime).
    expect((await deviceCall(d, "POST", `/jobs/${j.id}/approve`, {})).status).toBe(403);

    const c = await claimStage(d, "qualifying");
    expect(((await c.json()) as Job).id).toBe(j.id);
    await post(d, j.id, "qualify", QUALIFY);
    const ok = await personCall("POST", `/jobs/${j.id}/approve`, { note: "Go." });
    expect(ok.status).toBe(200);
    const a = (await ok.json()) as Job;
    expect(a.state).toBe("approved");
    expect(a.attempts).toBe(0);
    expect(a.decision_note).toBe("Go.");
    expect((await types(j.id)).at(-1)).toBe("job.approved");
    expect((await personCall("POST", `/jobs/${j.id}/reject`, { note: "late" })).status).toBe(409);
  });

  it("a local-builder job is stored as picked and goes building -> done with no pr_url (its report in the note)", async () => {
    const d = await makeDevice("work");
    const j = await heldQualifying(d);
    expect((await post(d, j.id, "qualify", { ...QUALIFY, agent: "local-builder" })).status).toBe(200);
    expect((await personCall("POST", `/jobs/${j.id}/approve`, {})).status).toBe(200);
    const c = await claimStage(d, "approved");
    expect(c.status).toBe(200);
    const b = (await c.json()) as Job;
    expect([b.id, b.state, b.agent]).toEqual([j.id, "building", "local-builder"]);
    const done = await post(d, b.id, "complete", { result: "done", note: "# Report\nSet up the printer." });
    expect(done.status).toBe(200);
    const r = (await done.json()) as Job;
    expect([r.state, r.pr_url, r.agent]).toEqual(["done", null, "local-builder"]);
  });

  it("AC-3.7 a Builder claims an approved job into building, reports review, completes done", async () => {
    const d = await makeDevice("work");
    const b = await building(d);
    expect(b.state).toBe("building");
    expect(b.lease_expires_at).not.toBeNull();
    expect((await post(d, b.id, "renew")).status).toBe(200);
    const rep = await post(d, b.id, "report", { note: "PR open", state: "review", pr_url: "https://github.com/owner/v3/pull/9" });
    expect(rep.status).toBe(200);
    const r = (await rep.json()) as Job;
    expect(r.state).toBe("review");
    expect(r.pr_url).toBe("https://github.com/owner/v3/pull/9");
    const done = await post(d, b.id, "complete", { result: "done" });
    expect(done.status).toBe(200);
    expect(((await done.json()) as Job).state).toBe("done");
    expect(await types(b.id)).toEqual([
      "job.created", "job.submitted", "job.claimed", "job.qualified", "job.approved", "job.claimed", "job.renewed", "job.reported", "job.done",
    ]);
  });

  it("AC-3.7 report state running on a v3 job means building", async () => {
    const d = await makeDevice("work");
    const b = await building(d);
    await post(d, b.id, "report", { note: "PR", state: "review" });
    const back = await post(d, b.id, "report", { note: "CI failed, fixing", state: "running" });
    expect(back.status).toBe(200);
    const j = (await back.json()) as Job;
    expect(j.state).toBe("building");
    expect(Date.parse(j.lease_expires_at!)).toBeGreaterThan(Date.now());
  });

  it("AC-3.8 a claim with no stage gets only v1 ready jobs, never a v3 job", async () => {
    const d = await makeDevice("work");
    const draft = await createV3();
    const qual = await createV3();
    await personCall("POST", `/jobs/${qual.id}/submit`);
    const held = await makeDevice("work");
    const appr = await heldQualifying(held);
    await post(held, appr.id, "qualify", QUALIFY);
    await personCall("POST", `/jobs/${appr.id}/approve`, {});
    expect((await jobRow(appr.id))?.state).toBe("approved");
    expect((await jobRow(draft.id))?.state).toBe("draft");

    expect((await claimStage(d)).status).toBe(204);
    expect((await deviceCall(d, "POST", "/queue/claim", {})).status).toBe(204);
    const v1 = (await (await personCall("POST", "/jobs", body())).json()) as Job;
    const r = await claimStage(d);
    expect(r.status).toBe(200);
    const c = (await r.json()) as Job;
    expect(c.id).toBe(v1.id);
    expect(c.state).toBe("claimed");
    expect((await claimStage(d)).status).toBe(204);
  });

  it("AC-3.8 opsctl's v1 sequence still works with v3 jobs in the queue", async () => {
    const d = await makeDevice("work");
    await createV3();
    const v1 = (await (await personCall("POST", "/jobs", body())).json()) as Job;
    const c = (await (await claimStage(d)).json()) as Job;
    expect(c.id).toBe(v1.id);
    expect((await post(d, v1.id, "renew")).status).toBe(200);
    const asked = (await (await post(d, v1.id, "ask", { text: "Which branch?" })).json()) as Job;
    expect(asked.state).toBe("questions");
    const ans = await personCall("POST", `/questions/${asked.questions[0].id}/answer`, { answer: "main" });
    expect(((await ans.json()) as Job).state).toBe("running");
    expect(((await (await post(d, v1.id, "report", { note: "working", state: "running" })).json()) as Job).state).toBe("running");
    expect(((await (await post(d, v1.id, "report", { note: "PR", state: "review" })).json()) as Job).state).toBe("review");
    const done = (await (await post(d, v1.id, "complete", { result: "done", pr_url: "https://github.com/owner/v3/pull/1" })).json()) as Job;
    expect(done.state).toBe("done");
    expect(Object.keys(done).sort()).toEqual(["attempts", "id", "idempotency_key", "lane", "lease_expires_at", "note", "path", "pr_url", "prompt", "questions", "repo", "state", "title"]);
  });

  it("AC-3.9 expired leases: qualifying stays qualifying, building returns to approved, dead at 3", async () => {
    const d = await makeDevice("work");
    const q = await heldQualifying(d);
    await pastLease(q.id);
    await expireLeases(env.DB, Date.now());
    expect(await jobRow(q.id)).toEqual({ state: "qualifying", lease_expires_at: null, claimed_by: null, attempts: 1 });
    expect((await types(q.id)).at(-1)).toBe("job.lease_expired");

    await drain();
    const b = await building(d);
    await pastLease(b.id);
    await expireLeases(env.DB, Date.now());
    expect(await jobRow(b.id)).toEqual({ state: "approved", lease_expires_at: null, claimed_by: null, attempts: 1 });
    await env.DB.prepare("UPDATE jobs SET attempts = 2 WHERE id = ?").bind(b.id).run();
    const again = (await (await claimStage(d, "approved")).json()) as Job;
    expect(again.id).toBe(b.id);
    await pastLease(b.id);
    await expireLeases(env.DB, Date.now());
    expect((await jobRow(b.id))?.state).toBe("dead");
  });

  it("AC-3.9 needs_answers and awaiting_approval never expire; a failed build retries", async () => {
    const d = await makeDevice("work");
    const n = await heldQualifying(d);
    await post(d, n.id, "ask", { text: "Q?" });
    const w = await heldQualifying(d);
    await post(d, w.id, "qualify", QUALIFY);
    await env.DB.prepare("UPDATE jobs SET lease_expires_at = ? WHERE id IN (?, ?)").bind(new Date(Date.now() - 1000).toISOString(), n.id, w.id).run();
    await expireLeases(env.DB, Date.now());
    expect((await jobRow(n.id))?.state).toBe("needs_answers");
    expect((await jobRow(w.id))?.state).toBe("awaiting_approval");
    expect((await jobRow(w.id))?.attempts).toBe(0);

    await drain();
    const b = await building(d);
    const f = await post(d, b.id, "complete", { result: "failed", note: "tests red" });
    expect(f.status).toBe(200);
    expect(await jobRow(b.id)).toEqual({ state: "approved", lease_expires_at: null, claimed_by: null, attempts: 1 });
    expect((await types(b.id)).at(-1)).toBe("job.failed");
  });

  it("AC-3.10 a building job blocks v1 claims in the same repo and path, not approved claims (hub-parallel-builds)", async () => {
    const d = await makeDevice("work");
    const path = `src/shared-${crypto.randomUUID().slice(0, 8)}`;
    await building(d, { path });
    const held = await makeDevice("work");
    const other = await heldQualifying(held, { path });
    await post(held, other.id, "qualify", QUALIFY);
    await personCall("POST", `/jobs/${other.id}/approve`, {});
    await personCall("POST", "/jobs", body({ path }));
    expect((await claimStage(d)).status).toBe(204);
    const r = await claimStage(d, "approved");
    expect(r.status).toBe(200);
    expect(((await r.json()) as Job).id).toBe(other.id);
  });
});
