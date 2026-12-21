import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { deviceCall, makeDevice, personCall, type TestDevice } from "./helpers";

interface Progress { actor: string; text: string }
interface Job {
  id: string; lane: string; state: string; created_by?: string | null; decision_note?: string | null;
  questions: { id: string; audience: string; answer: string | null; answered_by: string | null }[]; progress: Progress[];
}

let seq = 0;
function body(over: Record<string, unknown> = {}) {
  const n = `${++seq}-${crypto.randomUUID().slice(0, 8)}`;
  return { lane: "personal", repo: "owner/perm", path: `src/${n}`, title: "Build it", prompt: "Add the feature", idempotency_key: `perm-${n}`, flow: "v3", ...over };
}

const QUALIFY = { handoff: "# Handoff\n\nDo the thing.", brief: "Adds the thing.", agent: "ops-builder", tier: "sonnet", mode: "light", reasoning: "Small change." };
const drain = () => env.DB.prepare("UPDATE jobs SET state = 'done', lease_expires_at = NULL, claimed_by = NULL WHERE state NOT IN ('done', 'dead', 'failed')").run();
const settings = (s: Record<string, boolean>) => personCall("PUT", "/settings", s);
const post = (d: TestDevice, path: string, b?: unknown) => deviceCall(d, "POST", path, b);
const lastEvent = (id: string) =>
  env.DB.prepare("SELECT type, actor FROM events WHERE subject_id = ? ORDER BY id DESC LIMIT 1").bind(id).first<{ type: string; actor: string }>();

/** A v3 job created by `by` (a device, or the person when omitted), submitted and held in qualifying by device q. */
async function held(q: TestDevice, by?: TestDevice, over: Record<string, unknown> = {}): Promise<Job> {
  const b = body({ lane: q.lane, ...over });
  const r = by ? await deviceCall(by, "POST", "/jobs", b) : await personCall("POST", "/jobs", b);
  expect(r.status).toBe(201);
  const j = (await r.json()) as Job;
  expect((await personCall("POST", `/jobs/${j.id}/submit`)).status).toBe(200);
  const c = await post(q, "/queue/claim", { stage: "qualifying" });
  expect(c.status).toBe(200);
  expect(((await c.json()) as Job).id).toBe(j.id);
  return j;
}

/** A job in needs_answers with one open owner question asked by device q. */
async function asked(q: TestDevice, by?: TestDevice): Promise<{ job: Job; qid: string }> {
  const j = await held(q, by);
  const a = await post(q, `/queue/${j.id}/ask`, { text: "Which database?" });
  expect(a.status).toBe(200);
  const job = (await a.json()) as Job;
  expect(job.state).toBe("needs_answers");
  expect(job.questions[0].audience).toBe("owner");
  return { job, qid: job.questions[0].id };
}

/** A building job held by d with one open owner question (a HELPMEE). */
async function helpmee(d: TestDevice): Promise<{ job: Job; qid: string }> {
  const j = await held(d, d);
  expect((await post(d, `/queue/${j.id}/qualify`, QUALIFY)).status).toBe(200);
  expect((await personCall("POST", `/jobs/${j.id}/approve`, {})).status).toBe(200);
  expect((await post(d, "/queue/claim", { stage: "approved" })).status).toBe(200);
  const a = await post(d, `/queue/${j.id}/ask`, { text: "Stuck, which way?", audience: "owner" });
  expect(a.status).toBe(200);
  const job = (await a.json()) as Job;
  expect(job.state).toBe("building");
  return { job, qid: job.questions[0].id };
}

/** A job in awaiting_approval, created by `by` (person when omitted) and qualified by device q. */
async function awaiting(q: TestDevice, by?: TestDevice): Promise<Job> {
  const j = await held(q, by);
  expect((await post(q, `/queue/${j.id}/qualify`, QUALIFY)).status).toBe(200);
  return j;
}

beforeEach(async () => {
  await env.DB.prepare("DELETE FROM kv WHERE key = 'settings'").run();
  await drain();
});

describe("jobs record their creator (created_by)", () => {
  it("a person-created job has the person actor, a device-created one the device actor", async () => {
    const p = await personCall("POST", "/jobs", body());
    expect(p.status).toBe(201);
    expect(((await p.json()) as Job).created_by).toBe("person:owner@example.edu");
    const d = await makeDevice("personal");
    const r = await deviceCall(d, "POST", "/jobs", body());
    expect(r.status).toBe(201);
    expect(((await r.json()) as Job).created_by).toBe(`device:${d.id}`);
  });

  it("an idempotent replay by another device keeps the first creator", async () => {
    const d1 = await makeDevice("personal");
    const d2 = await makeDevice("personal");
    const b = body();
    expect((await deviceCall(d1, "POST", "/jobs", b)).status).toBe(201);
    const again = await deviceCall(d2, "POST", "/jobs", b);
    expect(again.status).toBe(200);
    expect(((await again.json()) as Job).created_by).toBe(`device:${d1.id}`);
  });

  it("a v1 job keeps exactly the v1 shape (no created_by)", async () => {
    const r = await personCall("POST", "/jobs", body({ flow: "v1" }));
    expect(r.status).toBe(201);
    expect("created_by" in ((await r.json()) as Job)).toBe(false);
  });
});

describe("device permission settings", () => {
  it("both default false, round-trip as booleans, reject non-booleans, and only a person sets them", async () => {
    const g = (await (await personCall("GET", "/settings")).json()) as Record<string, unknown>;
    expect(g.device_answer_personal).toBe(false);
    expect(g.device_self_approve).toBe(false);
    const r = await personCall("PUT", "/settings", { device_answer_personal: true, device_self_approve: true });
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ device_answer_personal: true, device_self_approve: true });
    const d = await makeDevice("personal");
    const dv = (await (await deviceCall(d, "GET", "/settings")).json()) as Record<string, unknown>;
    expect(dv).toMatchObject({ device_answer_personal: true, device_self_approve: true });
    expect(dv).not.toHaveProperty("device_answer_work");
    expect(dv).not.toHaveProperty("device_self_approve_work");
    for (const bad of [{ device_answer_personal: "yes" }, { device_self_approve: 1 }, { device_self_approve: null }]) {
      const b = await personCall("PUT", "/settings", bad);
      expect(b.status, JSON.stringify(bad)).toBe(422);
      expect(((await b.json()) as { error: string }).error).toBe("bad_body");
    }
    expect((await deviceCall(d, "PUT", "/settings", { device_self_approve: false })).status).toBe(404);
    expect(await (await personCall("GET", "/settings")).json()).toMatchObject({ device_answer_personal: true, device_self_approve: true });
  });
});

describe("device answers to owner questions (device_answer_personal)", () => {
  it("setting off: a Qualifier question is open to the lane device (v3.17); a HELPMEE owner question stays 403", async () => {
    const d = await makeDevice("personal");
    const { job, qid } = await asked(d, d);
    const r = await post(d, `/questions/${qid}/answer`, { answer: "D1" });
    expect(r.status).toBe(200);
    const after = (await r.json()) as Job;
    expect(after.id).toBe(job.id);
    expect(after.state).toBe("qualifying");
    expect(after.progress.at(-1)).toMatchObject({ actor: `device:${d.id}`, text: `answered qualifier question ${qid} as device:${d.id} (BigBossSteven, v3.17)` });
    await drain();
    const h = await helpmee(d);
    const x = await post(d, `/questions/${h.qid}/answer`, { answer: "D1" });
    expect(x.status).toBe(403);
    expect(((await x.json()) as { error: string }).error).toBe("forbidden");
    await settings({ device_self_approve: true });
    expect((await post(d, `/questions/${h.qid}/answer`, { answer: "D1" })).status).toBe(403);
    const hj = (await (await personCall("GET", "/jobs")).json() as Job[]).find((x) => x.id === h.job.id)!;
    expect(hj.questions[0].answer).toBeNull();
    expect(hj.progress.some((p) => p.text.startsWith("answered "))).toBe(false);
  });

  it("setting on: allowed on a device-created and on a person-created personal job, with an audit row", async () => {
    await settings({ device_answer_personal: true });
    const d = await makeDevice("personal");
    for (const by of [d, undefined]) {
      await drain();
      const { job, qid } = await asked(d, by);
      const r = await post(d, `/questions/${qid}/answer`, { answer: "D1" });
      expect(r.status).toBe(200);
      const j = (await r.json()) as Job;
      expect(j.created_by).toBe(by ? `device:${d.id}` : "person:owner@example.edu");
      expect(j.state).toBe("qualifying");
      expect(j.questions[0]).toMatchObject({ answer: "D1", answered_by: `device:${d.id}` });
      expect(j.progress.at(-1)).toMatchObject({ actor: `device:${d.id}`, text: `answered owner question ${qid} as device:${d.id} (setting device_answer_personal)` });
      expect(job.id).toBe(j.id);
      // Answered once: a second answer is refused and writes no second audit row.
      expect((await post(d, `/questions/${qid}/answer`, { answer: "again" })).status).toBe(422);
      const again = (await (await personCall("GET", "/jobs")).json() as Job[]).find((x) => x.id === j.id)!;
      expect(again.progress.filter((p) => p.text.startsWith("answered owner question")).length).toBe(1);
    }
  });

  it("setting on: a device answer to a building job's owner question (HELPMEE) clears the helpmee flag", async () => {
    await settings({ device_answer_personal: true });
    const d = await makeDevice("personal");
    const j = await held(d, d);
    expect((await post(d, `/queue/${j.id}/qualify`, QUALIFY)).status).toBe(200);
    expect((await personCall("POST", `/jobs/${j.id}/approve`, {})).status).toBe(200);
    expect((await post(d, "/queue/claim", { stage: "approved" })).status).toBe(200);
    const a = await post(d, `/queue/${j.id}/ask`, { text: "Stuck, which way?", audience: "owner" });
    expect(a.status).toBe(200);
    const asked = (await a.json()) as Job & { flags: { kind: string; cleared_at: string | null; cleared_by: string | null }[] };
    expect(asked.flags.find((f) => f.kind === "helpmee")?.cleared_at).toBeNull();
    const r = await post(d, `/questions/${asked.questions[0].id}/answer`, { answer: "Left." });
    expect(r.status).toBe(200);
    const after = (await r.json()) as typeof asked;
    expect(after.state).toBe("building");
    expect(after.flags.find((f) => f.kind === "helpmee")).toMatchObject({ cleared_by: `device:${d.id}` });
    expect(after.progress.at(-1)?.actor).toBe(`device:${d.id}`);
  });

  it("setting on: a work device stays 403 on a work HELPMEE owner question; another lane is wrong_lane", async () => {
    await settings({ device_answer_personal: true, device_self_approve: true });
    const w = await makeDevice("work");
    const { qid } = await helpmee(w);
    const r = await post(w, `/questions/${qid}/answer`, { answer: "D1" });
    expect(r.status).toBe(403);
    expect(((await r.json()) as { error: string }).error).toBe("forbidden");
    const p = await makeDevice("personal");
    const { qid: pq } = await asked(p, p);
    const x = await post(w, `/questions/${pq}/answer`, { answer: "D1" });
    expect(x.status).toBe(403);
    expect(((await x.json()) as { error: string }).error).toBe("wrong_lane");
  });
});

describe("device approve and reject of its own personal jobs (device_self_approve)", () => {
  const approve = (d: TestDevice, id: string) => post(d, `/jobs/${id}/approve`, { note: "Go." });
  const reject = (d: TestDevice, id: string) => post(d, `/jobs/${id}/reject`, { note: "Use the client." });
  const state = async (id: string) => (await env.DB.prepare("SELECT state FROM jobs WHERE id = ?").bind(id).first<{ state: string }>())?.state;
  const audits = async (id: string) =>
    (await env.DB.prepare("SELECT actor, text FROM job_progress WHERE job_id = ? AND (text LIKE 'approved by %' OR text LIKE 'rejected by %')").bind(id).all<Progress>()).results;
  const forbiddenBoth = async (d: TestDevice, id: string, error = "forbidden") => {
    for (const r of [await approve(d, id), await reject(d, id)]) {
      expect(r.status).toBe(403);
      expect(((await r.json()) as { error: string }).error).toBe(error);
    }
    expect(await state(id)).toBe("awaiting_approval");
    expect(await audits(id)).toEqual([]);
  };

  it("setting off: 403 on approve and reject of its own personal job", async () => {
    const d = await makeDevice("personal");
    await forbiddenBoth(d, (await awaiting(d, d)).id);
  });

  it("only device_answer_personal on: approve is 403 on an owner-created job and on its own job", async () => {
    await settings({ device_answer_personal: true });
    const d = await makeDevice("personal");
    await forbiddenBoth(d, (await awaiting(d)).id);
    await drain();
    await forbiddenBoth(d, (await awaiting(d, d)).id);
  });

  it("setting on: approve its own personal job (approved) with an audit row and the device as event actor", async () => {
    await settings({ device_self_approve: true });
    const d = await makeDevice("personal");
    const j = await awaiting(d, d);
    const r = await approve(d, j.id);
    expect(r.status).toBe(200);
    const a = (await r.json()) as Job;
    expect(a.state).toBe("approved");
    expect(a.decision_note).toBe("Go.");
    expect(a.progress.at(-1)).toMatchObject({ actor: `device:${d.id}`, text: `approved by device:${d.id} (setting device_self_approve): Go.` });
    expect(await lastEvent(j.id)).toEqual({ type: "job.approved", actor: `device:${d.id}` });
    // Not awaiting approval any more: 409, no second audit row.
    expect((await approve(d, j.id)).status).toBe(409);
    expect((await audits(j.id)).length).toBe(1);
  });

  it("setting on: reject its own personal job (back to qualifying) with an audit row", async () => {
    await settings({ device_self_approve: true });
    const d = await makeDevice("personal");
    const j = await awaiting(d, d);
    const r = await reject(d, j.id);
    expect(r.status).toBe(200);
    const a = (await r.json()) as Job;
    expect(a.state).toBe("qualifying");
    expect(a.progress.at(-1)).toMatchObject({ actor: `device:${d.id}`, text: `rejected by device:${d.id} (setting device_self_approve): Use the client.` });
    expect(await lastEvent(j.id)).toEqual({ type: "job.rejected", actor: `device:${d.id}` });
  });

  it("setting on: another device's job, a person-created job and a job with no creator stay 403", async () => {
    await settings({ device_answer_personal: true, device_self_approve: true });
    const d = await makeDevice("personal");
    const other = await makeDevice("personal");
    await forbiddenBoth(d, (await awaiting(d, other)).id);
    await drain();
    await forbiddenBoth(d, (await awaiting(d)).id);
    await drain();
    const old = await awaiting(d, d);
    await env.DB.prepare("UPDATE jobs SET created_by = NULL WHERE id = ?").bind(old.id).run();
    await forbiddenBoth(d, old.id);
  });

  it("setting on: a work device on its own work job is 403; on a personal job wrong_lane", async () => {
    await settings({ device_answer_personal: true, device_self_approve: true });
    const w = await makeDevice("work");
    await forbiddenBoth(w, (await awaiting(w, w)).id);
    const p = await makeDevice("personal");
    await forbiddenBoth(w, (await awaiting(p, p)).id, "wrong_lane");
  });

  it("a person still approves any job, with no device audit row", async () => {
    await settings({ device_self_approve: true });
    const d = await makeDevice("personal");
    const j = await awaiting(d, d);
    const r = await personCall("POST", `/jobs/${j.id}/approve`, {});
    expect(r.status).toBe(200);
    expect(await audits(j.id)).toEqual([]);
    expect(await lastEvent(j.id)).toEqual({ type: "job.approved", actor: "person:owner@example.edu" });
  });
});

describe("per-lane permission switches (v3.13)", () => {
  it("a device reads only its own lane's switches; a person reads and sets all of them", async () => {
    const r = await personCall("PUT", "/settings", { device_answer_work: true, device_self_approve_work: true });
    expect(r.status).toBe(200);
    const all = { device_answer_personal: false, device_self_approve: false, device_answer_work: true, device_self_approve_work: true };
    expect(await r.json()).toMatchObject(all);
    expect(await (await personCall("GET", "/settings")).json()).toMatchObject(all);
    for (const bad of [{ device_answer_work: "yes" }, { device_self_approve_work: null }]) expect((await personCall("PUT", "/settings", bad)).status).toBe(422);
    const w = await makeDevice("work");
    const wv = (await (await deviceCall(w, "GET", "/settings")).json()) as Record<string, unknown>;
    expect(wv).toMatchObject({ device_answer_work: true, device_self_approve_work: true, timezone: "America/New_York" });
    expect(wv).not.toHaveProperty("device_answer_personal");
    expect(wv).not.toHaveProperty("device_self_approve");
    const p = await makeDevice("personal");
    const pv = (await (await deviceCall(p, "GET", "/settings")).json()) as Record<string, unknown>;
    expect(pv).toMatchObject({ device_answer_personal: false, device_self_approve: false });
    expect(pv).not.toHaveProperty("device_answer_work");
    expect(pv).not.toHaveProperty("device_self_approve_work");
    expect((await deviceCall(w, "PUT", "/settings", { device_self_approve_work: false })).status).toBe(404);
  });

  const approve = (d: TestDevice, id: string) => post(d, `/jobs/${id}/approve`, { note: "Go." });
  const errorOf = async (r: Response) => ((await r.json()) as { error: string }).error;

  it("only the personal switches on: a work device is still 403 on its own work job and work HELPMEE question", async () => {
    await settings({ device_self_approve: true, device_answer_personal: true });
    const w = await makeDevice("work");
    const r = await approve(w, (await awaiting(w, w)).id);
    expect(r.status).toBe(403);
    expect(await errorOf(r)).toBe("forbidden");
    await drain();
    const { qid } = await helpmee(w);
    const a = await post(w, `/questions/${qid}/answer`, { answer: "D1" });
    expect(a.status).toBe(403);
    expect(await errorOf(a)).toBe("forbidden");
  });

  it("device_self_approve_work on: a work device approves its own work job; a personal device stays 403", async () => {
    await settings({ device_self_approve_work: true });
    const w = await makeDevice("work");
    const j = await awaiting(w, w);
    const r = await approve(w, j.id);
    expect(r.status).toBe(200);
    const a = (await r.json()) as Job;
    expect(a.state).toBe("approved");
    expect(a.progress.at(-1)).toMatchObject({ actor: `device:${w.id}`, text: `approved by device:${w.id} (setting device_self_approve_work): Go.` });
    await drain();
    const p = await makeDevice("personal");
    const pj = await awaiting(p, p);
    const x = await approve(p, pj.id);
    expect(x.status).toBe(403);
    expect(await errorOf(x)).toBe("forbidden");
    await settings({ device_self_approve: true });
    expect((await approve(p, pj.id)).status).toBe(200);
  });

  it("device_answer_work on: a work device answers a work owner question; a personal device stays 403 on a HELPMEE", async () => {
    await settings({ device_answer_work: true });
    const w = await makeDevice("work");
    const { qid } = await asked(w, w);
    const r = await post(w, `/questions/${qid}/answer`, { answer: "D1" });
    expect(r.status).toBe(200);
    expect(((await r.json()) as Job).progress.at(-1)).toMatchObject({
      actor: `device:${w.id}`, text: `answered owner question ${qid} as device:${w.id} (setting device_answer_work)`,
    });
    await drain();
    const p = await makeDevice("personal");
    const { qid: pq } = await helpmee(p);
    const x = await post(p, `/questions/${pq}/answer`, { answer: "D1" });
    expect(x.status).toBe(403);
    expect(await errorOf(x)).toBe("forbidden");
    await settings({ device_answer_personal: true });
    expect((await post(p, `/questions/${pq}/answer`, { answer: "D1" })).status).toBe(200);
  });

  it("all switches on: approving or answering another lane's job is wrong_lane, both ways", async () => {
    await settings({ device_answer_personal: true, device_self_approve: true, device_answer_work: true, device_self_approve_work: true });
    const w = await makeDevice("work");
    const p = await makeDevice("personal");
    for (const [owner, other] of [[w, p], [p, w]] as const) {
      await drain();
      const j = await awaiting(owner, owner);
      const r = await approve(other, j.id);
      expect(r.status).toBe(403);
      expect(await errorOf(r)).toBe("wrong_lane");
      await drain();
      const { qid } = await asked(owner, owner);
      const a = await post(other, `/questions/${qid}/answer`, { answer: "D1" });
      expect(a.status).toBe(403);
      expect(await errorOf(a)).toBe("wrong_lane");
    }
  });
});
