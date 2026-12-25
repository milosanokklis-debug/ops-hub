import { describe, expect, it } from "vitest";
import { countRows, deviceCall, makeDevice, personCall, type TestDevice } from "./helpers";
import { buildingJob, jobRow } from "./multi-pr-helpers";

interface Question { id: string; text: string; answer: string | null }
const WHY = "job 7d40d92a has no live result";
const ASK = `NOT ACHIEVED: ${WHY}\nstep 1: not run`;

const localJob = (d: TestDevice, over: Record<string, unknown> = {}) => buildingJob(d, { agent: "local-builder", ...over });
const end = (d: TestDevice, id: string, question_id: unknown, more: Record<string, unknown> = {}) =>
  deviceCall(d, "POST", `/queue/${id}/complete`, { result: "not_achieved", note: WHY, question_id, ...more });

/** Asks on job `id` and returns the question's id; with `answer`, answered by the owner. */
async function question(d: TestDevice, id: string, answer: string | null = "APPROVED: it cannot run now", text = ASK, audience = "steven"): Promise<string> {
  const r = await deviceCall(d, "POST", `/queue/${id}/ask`, { text, audience });
  expect(r.status).toBe(200);
  const q = ((await r.json()) as { questions: Question[] }).questions.filter((x) => x.text === text && x.answer === null).at(-1)!;
  if (answer !== null) expect((await personCall("POST", `/questions/${q.id}/answer`, { answer })).status).toBe(200);
  return q.id;
}

async function refused(r: Response, error: string, id: string) {
  expect(r.status).toBe(409);
  expect(await r.json()).toMatchObject({ error });
  expect(await jobRow(id)).toMatchObject({ state: "building", closed_at: null });
}

describe("90eed52a a held local job ends as not achieved", () => {
  it("with an approved question it reads failed with the note, holds no lease, keeps its attempts and is not claimable", async () => {
    const d = await makeDevice("work");
    const id = await localJob(d, { attempts: 1 });
    const q = await question(d, id);
    const open = await question(d, id, null, "Another question?");
    const r = await end(d, id, q);
    expect(r.status).toBe(200);
    const job = (await r.json()) as { state: string; note: string; questions: Question[] };
    expect(job).toMatchObject({ state: "failed", note: `not achieved: ${WHY}` });
    expect(job.questions.find((x) => x.id === open)!.answer).toMatch(/^\(closed/);
    const row = await jobRow(id);
    expect(row).toMatchObject({ state: "failed", claimed_by: null, lease_expires_at: null, attempts: 1 });
    expect(row.closed_at).not.toBeNull();
    expect(await countRows("events", "subject_id = ? AND type = 'job.not_achieved'", id)).toBe(1);
    expect(await countRows("events", "subject_id = ? AND type IN ('job.done', 'job.failed')", id)).toBe(0);
    expect((await deviceCall(d, "POST", "/queue/claim", { stage: "approved" })).status).toBe(204);
  });

  it("an unanswered, refused, wrongly worded, foreign, unknown or owner-audience question is 409 not_approved", async () => {
    const d = await makeDevice("work");
    const id = await localJob(d);
    const other = await localJob(d);
    const bad = {
      unanswered: await question(d, id, null),
      refused: await question(d, id, "NO: run step 1 first. APPROVED later"),
      worded: await question(d, id, "APPROVED", "May I stop?"),
      foreign: await question(d, other),
      owner: await question(d, id, "APPROVED", ASK, "owner"),
      unknown: crypto.randomUUID(),
    };
    for (const q of Object.values(bad)) await refused(await end(d, id, q), "not_approved", id);
  });

  it("an ops-builder job, a job in review and another device are 409 bad_state", async () => {
    const d = await makeDevice("work");
    const coding = await buildingJob(d);
    await refused(await end(d, coding, await question(d, coding)), "bad_state", coding);
    const held = await localJob(d);
    const q = await question(d, held);
    await refused(await end(await makeDevice("work"), held, q), "bad_state", held);
    const review = await localJob(d, { state: "review" });
    const r = await end(d, review, await question(d, review));
    expect([r.status, ((await r.json()) as { error: string }).error]).toEqual([409, "bad_state"]);
  });

  it("the reason and the question id are required, and belong to this result only", async () => {
    const d = await makeDevice("work");
    const id = await localJob(d);
    const q = await question(d, id);
    expect((await end(d, id, undefined)).status).toBe(422);
    for (const note of [undefined, null, ""]) expect((await end(d, id, q, { note })).status).toBe(422);
    expect((await end(d, id, q, { pr_url: "https://github.com/o/main/pull/1" })).status).toBe(422);
    expect((await end(d, id, q, { result: "done" })).status).toBe(422);
    expect((await jobRow(id)).state).toBe("building");
  });

  it("the owner's retry works, and the new run needs a new approval", async () => {
    const d = await makeDevice("work");
    const id = await localJob(d);
    const q = await question(d, id);
    expect((await end(d, id, q)).status).toBe(200);
    const r = await personCall("POST", `/jobs/${id}/retry`, {});
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ state: "approved" });
    expect((await deviceCall(d, "POST", "/queue/claim", { stage: "approved" })).status).toBe(200);
    await refused(await end(d, id, q), "not_approved", id);
    expect((await end(d, id, await question(d, id))).status).toBe(200);
  });

  it("an approval not used yet counts after the job is claimed again; a used one is refused as used", async () => {
    const d = await makeDevice("work");
    const id = await localJob(d);
    const q = await question(d, id);
    const again = async () => expect((await deviceCall(d, "POST", "/queue/claim", { stage: "approved" })).status).toBe(200);
    expect((await deviceCall(d, "POST", `/queue/${id}/complete`, { result: "failed" })).status).toBe(200);
    await again();
    expect((await end(d, id, q)).status).toBe(200);
    expect((await personCall("POST", `/jobs/${id}/retry`, {})).status).toBe(200);
    await again();
    const r = await end(d, id, q);
    expect(r.status).toBe(409);
    expect(JSON.stringify(await r.json())).toContain("not used for an earlier not_achieved end");
  });
});
