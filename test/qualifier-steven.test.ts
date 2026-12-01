import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { deviceCall, makeDevice, personCall, type TestDevice } from "./helpers";

// v3.17: with every permission setting off, a lane device (BigBossSteven) answers a Qualifier question.
interface Job {
  id: string; state: string;
  questions: { id: string; audience: string; answer: string | null; answered_by: string | null }[];
  progress: { actor: string; text: string }[];
}

let seq = 0;
const body = (lane: string) => {
  const n = `${++seq}-${crypto.randomUUID().slice(0, 8)}`;
  return { lane, repo: "owner/qs", path: `src/${n}`, title: "Build it", prompt: "Add the feature", idempotency_key: `qs-${n}`, flow: "v3" };
};
const QUALIFY = { handoff: "# Handoff", brief: "Adds it.", agent: "ops-builder", tier: "sonnet", mode: "light", reasoning: "Small." };
const post = (d: TestDevice, path: string, b?: unknown) => deviceCall(d, "POST", path, b);
const answer = (d: TestDevice, qid: string, a = "Go with D1: it is already in the repo.") => post(d, `/questions/${qid}/answer`, { answer: a });
const errorOf = async (r: Response) => ((await r.json()) as { error: string }).error;
const audits = async (id: string) =>
  (await env.DB.prepare("SELECT actor, text FROM job_progress WHERE job_id = ? AND text LIKE 'answered %'").bind(id).all<{ actor: string; text: string }>()).results;

async function qualifying(d: TestDevice): Promise<Job> {
  const j = (await (await personCall("POST", "/jobs", body(d.lane))).json()) as Job;
  expect((await personCall("POST", `/jobs/${j.id}/submit`)).status).toBe(200);
  expect((await post(d, "/queue/claim", { stage: "qualifying" })).status).toBe(200);
  return j;
}

/** A needs_answers job with one open owner question asked by the Qualifier on device d. */
async function asked(d: TestDevice): Promise<{ job: Job; qid: string }> {
  const j = await qualifying(d);
  const a = await post(d, `/queue/${j.id}/ask`, { text: "Wait for the UI job or go first?" });
  expect(a.status).toBe(200);
  const job = (await a.json()) as Job;
  expect(job.state).toBe("needs_answers");
  return { job, qid: job.questions[0].id };
}

beforeEach(async () => {
  await env.DB.prepare("DELETE FROM kv WHERE key = 'settings'").run();
  await env.DB.prepare("UPDATE jobs SET state = 'done', lease_expires_at = NULL, claimed_by = NULL WHERE state NOT IN ('done', 'dead', 'failed')").run();
});

describe("v3.17 BigBossSteven answers Qualifier questions", () => {
  it("a lane device answers: answered_by device, an audit row, and the job goes back to qualifying", async () => {
    const d = await makeDevice("personal");
    const { job, qid } = await asked(d);
    const r = await answer(d, qid);
    expect(r.status).toBe(200);
    const j = (await r.json()) as Job;
    expect(j.state).toBe("qualifying");
    expect(j.questions[0]).toMatchObject({ answered_by: `device:${d.id}` });
    expect(await audits(job.id)).toEqual([{ actor: `device:${d.id}`, text: `answered qualifier question ${qid} as device:${d.id} (BigBossSteven, v3.17)` }]);
    // Claimable again by a Qualifier.
    expect((await post(d, "/queue/claim", { stage: "qualifying" })).status).toBe(200);
  });

  it("works for a work-lane device too", async () => {
    const w = await makeDevice("work");
    const { qid } = await asked(w);
    expect((await answer(w, qid)).status).toBe(200);
  });

  it("with two open owner questions, answering one keeps needs_answers", async () => {
    const d = await makeDevice("personal");
    const { job, qid } = await asked(d);
    await env.DB.prepare("INSERT INTO questions (id, job_id, text, asked_at, wtoken, audience) VALUES (?, ?, 'And the colour?', ?, ?, 'owner')")
      .bind(crypto.randomUUID(), job.id, new Date().toISOString(), crypto.randomUUID()).run();
    const r = await answer(d, qid);
    expect(r.status).toBe(200);
    expect(((await r.json()) as Job).state).toBe("needs_answers");
  });

  it("another lane's device is wrong_lane, with no audit row", async () => {
    const d = await makeDevice("personal");
    const { job, qid } = await asked(d);
    const r = await answer(await makeDevice("work"), qid);
    expect(r.status).toBe(403);
    expect(await errorOf(r)).toBe("wrong_lane");
    expect(await audits(job.id)).toEqual([]);
  });

  it("a HELPMEE owner question on a building job stays 403", async () => {
    const d = await makeDevice("personal");
    const j = await qualifying(d);
    expect((await post(d, `/queue/${j.id}/qualify`, QUALIFY)).status).toBe(200);
    expect((await personCall("POST", `/jobs/${j.id}/approve`, {})).status).toBe(200);
    expect((await post(d, "/queue/claim", { stage: "approved" })).status).toBe(200);
    const a = (await (await post(d, `/queue/${j.id}/ask`, { text: "Pay for the pro plan?", audience: "owner" })).json()) as Job;
    const r = await answer(d, a.questions[0].id);
    expect(r.status).toBe(403);
    expect(await errorOf(r)).toBe("forbidden");
    expect(await audits(j.id)).toEqual([]);
  });

  it("an already answered question is 422 with no second audit row (the owner was first)", async () => {
    const d = await makeDevice("personal");
    const { job, qid } = await asked(d);
    expect((await personCall("POST", `/questions/${qid}/answer`, { answer: "Owner says D1." })).status).toBe(200);
    const r = await answer(d, qid);
    expect(r.status).toBe(422);
    expect(await audits(job.id)).toEqual([]);
  });

  it("a person still answers as before, with no audit row", async () => {
    const d = await makeDevice("personal");
    const { job, qid } = await asked(d);
    const r = await personCall("POST", `/questions/${qid}/answer`, { answer: "D1" });
    expect(r.status).toBe(200);
    expect(((await r.json()) as Job).questions[0].answered_by).toBe("person:owner@example.edu");
    expect(await audits(job.id)).toEqual([]);
  });

  it("the device_answer switch, when on, keeps its own audit text (one row only)", async () => {
    await personCall("PUT", "/settings", { device_answer_personal: true });
    const d = await makeDevice("personal");
    const { job, qid } = await asked(d);
    expect((await answer(d, qid)).status).toBe(200);
    expect((await audits(job.id)).map((a) => a.text)).toEqual([`answered owner question ${qid} as device:${d.id} (setting device_answer_personal)`]);
  });
});
