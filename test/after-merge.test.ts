import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { consoleCall, consoleTurn } from "./console-helpers";
import { deviceCall, makeDevice, personCall, type TestDevice } from "./helpers";
import { buildingJob, jobRow, prEvent, prRow, prUrl, review } from "./multi-pr-helpers";

const LIST = '["2","done:1"]';
const errorOf = async (r: Response) => (await r.json()) as { error: string; detail?: string };
const complete = (d: TestDevice, id: string, more: Record<string, unknown> = {}) => deviceCall(d, "POST", `/queue/${id}/complete`, { result: "done", ...more });
const settle = (d: TestDevice, id: string, body: Record<string, unknown>) => deviceCall(d, "POST", `/jobs/${id}/prs/settle`, body);
const prove = async (d: TestDevice, id: string, step: string, more: Record<string, unknown> = {}) =>
  expect((await deviceCall(d, "POST", `/jobs/${id}/proofs`, { step, kind: "command", exit_code: 0, ...more })).status).toBe(201);

/** A review job held by `d` with its PRs and after-merge items. */
async function reviewJob(d: TestDevice, prs: string[], after_merge = LIST): Promise<string> {
  const id = await buildingJob(d, { after_merge });
  await review(d, id, ...prs);
  return id;
}

describe("f25e64b8 qualify stores after_merge", () => {
  const body = { handoff: "h", brief: "b", agent: "ops-builder", tier: "opus", mode: "light", reasoning: "r" };
  const qualify = (d: TestDevice, id: string, more: Record<string, unknown>) => deviceCall(d, "POST", `/queue/${id}/qualify`, { ...body, ...more });

  it("f25e64b8 the list is stored and job reads return it; without it the list is empty", async () => {
    const d = await makeDevice("work");
    const id = await buildingJob(d, { state: "qualifying" });
    const r = await qualify(d, id, { after_merge: ["2", "done:1"] });
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ after_merge: ["2", "done:1"] });
    expect(await (await deviceCall(d, "GET", `/jobs/${id}`)).json()).toMatchObject({ after_merge: ["2", "done:1"] });
    const plain = await buildingJob(d, { state: "qualifying" });
    expect(await (await qualify(d, plain, {})).json()).toMatchObject({ after_merge: [] });
  });

  it("f25e64b8 a new qualify without the field clears the old list", async () => {
    const d = await makeDevice("work");
    const id = await buildingJob(d, { state: "qualifying", after_merge: LIST });
    expect(await (await qualify(d, id, {})).json()).toMatchObject({ after_merge: [] });
  });

  it("f25e64b8 a malformed key, a repeated key or a local-builder job is 422", async () => {
    const d = await makeDevice("work");
    const id = await buildingJob(d, { state: "qualifying" });
    for (const after_merge of [["0"], ["step 2"], ["simplicity"], ["done:"], [2], "2", ["2", "2"], null]) {
      expect((await qualify(d, id, { after_merge })).status).toBe(422);
    }
    expect((await qualify(d, id, { after_merge: ["2"], agent: "local-builder" })).status).toBe(422);
    expect((await jobRow(id)).state).toBe("qualifying");
  });
});

describe("f25e64b8 a job with an open after-merge item is not done", () => {
  it("f25e64b8 the merge webhook records the PR and leaves the job in review", async () => {
    const d = await makeDevice("work");
    const pr = prUrl();
    const id = await reviewJob(d, [pr]);
    await prove(d, id, "2");
    await prEvent(pr, "closed", true);
    expect(await prRow(pr)).toMatchObject({ state: "merged" });
    expect(await jobRow(id)).toMatchObject({ state: "review", claimed_by: d.id, closed_at: null });
  });

  it("f25e64b8 the merge webhook ends the job when every item is proven, and one without items as before", async () => {
    const d = await makeDevice("work");
    const [a, b] = [prUrl(), prUrl()];
    const proven = await reviewJob(d, [a]);
    await prove(d, proven, "2");
    await prove(d, proven, "done:1", { kind: "screenshot", exit_code: undefined, link: "https://example.edu/shot.png" });
    const plain = await reviewJob(d, [b], "[]");
    await prEvent(a, "closed", true);
    await prEvent(b, "closed", true);
    expect((await jobRow(proven)).state).toBe("done");
    expect((await jobRow(plain)).state).toBe("done");
  });

  it("f25e64b8 settling the last PR of a job nobody holds leaves it in review", async () => {
    const d = await makeDevice("work");
    const pr = prUrl();
    const id = await reviewJob(d, [pr]);
    await env.DB.prepare("UPDATE jobs SET claimed_by = NULL WHERE id = ?").bind(id).run();
    expect((await settle(d, id, { url: pr, state: "merged" })).status).toBe(200);
    expect(await prRow(pr)).toMatchObject({ state: "merged" });
    expect((await jobRow(id)).state).toBe("review");
  });

  it("f25e64b8 complete is 409 after_merge_open with the open items, then done once each is proven", async () => {
    const d = await makeDevice("work");
    const pr = prUrl();
    const id = await reviewJob(d, [pr]);
    await prEvent(pr, "closed", true);
    await prove(d, id, "2", { kind: "test-red" });
    await prove(d, id, "2", { exit_code: 1 });
    await prove(d, id, "done:1", { kind: "rerun" });
    const none = await complete(d, id);
    expect(none.status).toBe(409);
    expect(await errorOf(none)).toMatchObject({ error: "after_merge_open", detail: expect.stringMatching(/\b2, done:1\b/) });
    await prove(d, id, "2");
    const one = await errorOf(await complete(d, id));
    expect(one.error).toBe("after_merge_open");
    expect(one.detail).not.toMatch(/\b2, /);
    expect((await jobRow(id)).state).toBe("review");
    await prove(d, id, "done:1");
    expect(await (await complete(d, id)).json()).toMatchObject({ state: "done" });
  });

  it("f25e64b8 a job with an open PR is still prs_open, and another device still gets lease_lost", async () => {
    const d = await makeDevice("work");
    const id = await reviewJob(d, [prUrl(), prUrl()]);
    expect((await errorOf(await complete(d, id))).error).toBe("prs_open");
    expect((await errorOf(await complete(await makeDevice("work"), id))).error).toBe("lease_lost");
  });

  it("f25e64b8 a job whose PRs were all dropped ends; one merged PR keeps the items due", async () => {
    const d = await makeDevice("work");
    const [a, b, c, e] = [prUrl(), prUrl(), prUrl(), prUrl()];
    const drop = async (id: string, url: string) => expect((await settle(d, id, { url, state: "dropped", reason: "not needed" })).status).toBe(200);
    const gone = await reviewJob(d, [a, b]);
    await drop(gone, a);
    await drop(gone, b);
    expect(await (await complete(d, gone)).json()).toMatchObject({ state: "done" });
    const half = await reviewJob(d, [c, e]);
    await drop(half, c);
    expect((await errorOf(await complete(d, half, { merged_prs: [e] }))).error).toBe("after_merge_open");
    const unheld = await reviewJob(d, [prUrl()]);
    const url = (await jobRow(unheld)).pr_url as string;
    await env.DB.prepare("UPDATE jobs SET claimed_by = NULL WHERE id = ?").bind(unheld).run();
    await drop(unheld, url);
    expect((await jobRow(unheld)).state).toBe("done");
  });

  it("f25e64b8 a merged PR the hub did not know of keeps the items due when the known ones were dropped", async () => {
    const d = await makeDevice("work");
    const pr = prUrl();
    const id = await reviewJob(d, [pr]);
    expect((await settle(d, id, { url: pr, state: "dropped", reason: "replaced" })).status).toBe(200);
    for (const merged of [prUrl(), pr]) {
      expect((await errorOf(await complete(d, id, { merged_prs: [merged] }))).error).toBe("after_merge_open");
    }
    expect((await jobRow(id)).state).toBe("review");
  });

  it("f25e64b8 a failed result is not held", async () => {
    const d = await makeDevice("work");
    const id = await reviewJob(d, [prUrl()]);
    expect((await complete(d, id, { result: "failed" })).status).toBe(200);
  });
});

describe("f25e64b8 the owner marks after-merge items on a job", () => {
  const body = { items: ["3", "done:2"], reason: "only provable in prod" };
  const audit = async (id: string) => (await env.DB.prepare("SELECT actor, text FROM job_progress WHERE job_id = ? AND text LIKE 'after-merge items%'").bind(id).all<{ actor: string; text: string }>()).results;
  const events = async (id: string) => (await env.DB.prepare("SELECT actor, data FROM events WHERE subject_id = ? AND type = 'job.after_merge'").bind(id).all<{ actor: string; data: string }>()).results;

  it("f25e64b8 a person replaces the list on an approved, building or review job, with an event and an audit row", async () => {
    const d = await makeDevice("work");
    for (const state of ["approved", "building", "review"]) {
      const id = await buildingJob(d, { state, after_merge: LIST });
      const r = await personCall("POST", `/jobs/${id}/after-merge`, body);
      expect(r.status).toBe(200);
      expect(await r.json()).toMatchObject({ state, after_merge: ["3", "done:2"] });
      const [row] = await audit(id);
      expect(row.actor).toMatch(/^person:/);
      expect(row.text).toContain("3, done:2");
      expect(row.text).toContain("only provable in prod");
      const [event] = await events(id);
      expect(event.actor).toBe(row.actor);
      expect(JSON.parse(event.data)).toMatchObject({ after_merge: ["3", "done:2"], reason: "only provable in prod" });
      expect(await jobRow(id)).toMatchObject({ claimed_by: d.id });
    }
    const id = await buildingJob(d, { after_merge: LIST });
    expect(await (await personCall("POST", `/jobs/${id}/after-merge`, { items: [], reason: "undo" })).json()).toMatchObject({ after_merge: [] });
  });

  it("f25e64b8 the console may in an owner turn; an event turn and a plain device get 403", async () => {
    const d = await makeDevice("work");
    const id = await reviewJob(d, [prUrl()], "[]");
    expect((await consoleCall(d, "POST", `/console/jobs/${id}/after-merge`, body, await consoleTurn(d, "event"))).status).toBe(403);
    const plain = await deviceCall(d, "POST", `/jobs/${id}/after-merge`, body);
    expect(plain.status).toBe(403);
    expect(await jobRow(id)).toMatchObject({ after_merge: "[]" });
    expect(await events(id)).toHaveLength(0);
    const own = await consoleCall(d, "POST", `/console/jobs/${id}/after-merge`, body, await consoleTurn(d, "owner"));
    expect(own.status).toBe(200);
    expect(await own.json()).toMatchObject({ after_merge: ["3", "done:2"] });
    expect((await audit(id))[0].actor).toBe("console:work");
  });

  it("f25e64b8 a missing reason or a bad key is 422; a done, unapproved or local-builder job is 409", async () => {
    const d = await makeDevice("work");
    const id = await reviewJob(d, [prUrl()], "[]");
    for (const bad of [{ items: ["3"] }, { items: ["3"], reason: "" }, { items: ["x"], reason: "r" }, { reason: "r" }]) {
      expect((await personCall("POST", `/jobs/${id}/after-merge`, bad)).status).toBe(422);
    }
    for (const over of [{ state: "done" }, { state: "qualifying" }, { agent: "local-builder" }]) {
      const other = await buildingJob(d, over);
      expect((await personCall("POST", `/jobs/${other}/after-merge`, body)).status).toBe(409);
      expect(await jobRow(other)).toMatchObject({ after_merge: "[]" });
    }
  });
});
