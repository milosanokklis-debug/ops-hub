import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { countRows, deviceCall, makeDevice, personCall, type TestDevice } from "./helpers";

interface Question { id: string; job_id: string; text: string; answer: string | null; asked_at: string; answered_at: string | null }
interface Job {
  id: string; lane: string; repo: string; path: string; title: string; prompt: string; idempotency_key: string; state: string;
  lease_expires_at: string | null; attempts: number; pr_url: string | null; note: string | null; questions: Question[];
}

let seq = 0;
function jobBody(over: Record<string, unknown> = {}) {
  const n = `${++seq}-${crypto.randomUUID().slice(0, 8)}`;
  return { lane: "work", repo: "owner/repo", path: `src/${n}`, title: "Fix it", prompt: "Make the tests pass", idempotency_key: `key-${n}`, flow: "v1", ...over };
}

async function createJob(over: Record<string, unknown> = {}): Promise<Job> {
  const r = await personCall("POST", "/jobs", jobBody(over));
  expect(r.status).toBe(201);
  return (await r.json()) as Job;
}

/** Takes every open job out of the queue, so a claim only sees what the test creates. */
async function drain() {
  await env.DB.prepare("UPDATE jobs SET state = 'done', lease_expires_at = NULL WHERE state IN ('ready', 'claimed', 'questions', 'running', 'review')").run();
}

async function claim(d: TestDevice): Promise<Job> {
  const r = await deviceCall(d, "POST", "/queue/claim");
  expect(r.status).toBe(200);
  return (await r.json()) as Job;
}

const post = (d: TestDevice, id: string, op: string, body?: unknown) => deviceCall(d, "POST", `/queue/${id}/${op}`, body);
const events = (id: string) => countRows("events", "subject_id = ?", id);
const expireLease = (id: string) =>
  env.DB.prepare("UPDATE jobs SET lease_expires_at = ? WHERE id = ?").bind(new Date(Date.now() - 1000).toISOString(), id).run();
const TEN_MIN = 10 * 60 * 1000;

beforeEach(drain);

describe("queue", () => {
  it("AC-6.1 the same idempotency_key twice returns one ready job and writes one event", async () => {
    const body = jobBody();
    const r1 = await personCall("POST", "/jobs", body);
    const r2 = await personCall("POST", "/jobs", body);
    expect(r1.status).toBe(201);
    expect(r2.status).toBe(200);
    const j1 = (await r1.json()) as Job;
    const j2 = (await r2.json()) as Job;
    expect(j2).toEqual(j1);
    expect(j1).toEqual({ id: j1.id, ...(({ flow: _f, ...rest }) => rest)(body), state: "ready", lease_expires_at: null, attempts: 0, pr_url: null, note: null, questions: [] });
    expect(await countRows("jobs", "idempotency_key = ?", body.idempotency_key)).toBe(1);
    expect(await events(j1.id)).toBe(1);
    // A device cannot create jobs.
    const d = await makeDevice("work");
    expect((await deviceCall(d, "POST", "/jobs", jobBody())).status).toBe(404);
  });

  it("AC-6.2 two simultaneous claims get different jobs; with one ready job one gets 204", async () => {
    const [a, b] = [await makeDevice("work"), await makeDevice("work")];
    const j1 = await createJob();
    const j2 = await createJob();
    const [r1, r2] = await Promise.all([deviceCall(a, "POST", "/queue/claim"), deviceCall(b, "POST", "/queue/claim")]);
    expect([r1.status, r2.status]).toEqual([200, 200]);
    const ids = [((await r1.json()) as Job).id, ((await r2.json()) as Job).id];
    expect(new Set(ids)).toEqual(new Set([j1.id, j2.id]));

    await drain();
    const only = await createJob();
    const rs = await Promise.all([deviceCall(a, "POST", "/queue/claim"), deviceCall(b, "POST", "/queue/claim")]);
    expect(rs.map((r) => r.status).sort()).toEqual([200, 204]);
    const winner = rs.find((r) => r.status === 200)!;
    expect(((await winner.json()) as Job).id).toBe(only.id);
    expect(await countRows("jobs", "id = ? AND state = 'claimed'", only.id)).toBe(1);
  });

  it("AC-6.3 a ready job on the same repo and path as a claimed, questions or running job is skipped", async () => {
    const d = await makeDevice("work");
    for (const busy of ["claimed", "questions", "running"]) {
      await drain();
      const first = await createJob({ path: `shared/${busy}` });
      await env.DB.prepare("UPDATE jobs SET state = ?, lease_expires_at = ? WHERE id = ?").bind(busy, new Date(Date.now() + TEN_MIN).toISOString(), first.id).run();
      await createJob({ path: `shared/${busy}` });
      expect((await deviceCall(d, "POST", "/queue/claim")).status).toBe(204);
      const other = await createJob({ path: `elsewhere/${busy}` });
      expect((await claim(d)).id).toBe(other.id);
    }
    // review does not block the repo and path (A3).
    await drain();
    const inReview = await createJob({ path: "shared/review" });
    await env.DB.prepare("UPDATE jobs SET state = 'review' WHERE id = ?").bind(inReview.id).run();
    const next = await createJob({ path: "shared/review" });
    expect((await claim(d)).id).toBe(next.id);
  });

  it("AC-6.4 claim sets a 10-minute lease; renew by the owner extends it; another device or an expired lease gets 409", async () => {
    const [d, other] = [await makeDevice("work"), await makeDevice("work")];
    const job = await createJob();
    const before = Date.now();
    const c = await claim(d);
    expect(c.id).toBe(job.id);
    expect(c.state).toBe("claimed");
    const lease = Date.parse(c.lease_expires_at!);
    expect(lease).toBeGreaterThanOrEqual(before + TEN_MIN);
    expect(lease).toBeLessThanOrEqual(Date.now() + TEN_MIN);
    expect(c.questions).toEqual([]);

    await env.DB.prepare("UPDATE jobs SET lease_expires_at = ? WHERE id = ?").bind(new Date(Date.now() + 60_000).toISOString(), job.id).run();
    const r = await post(d, job.id, "renew");
    expect(r.status).toBe(200);
    const renewed = (await r.json()) as Job;
    expect(Date.parse(renewed.lease_expires_at!)).toBeGreaterThanOrEqual(Date.now() + TEN_MIN - 5_000);
    expect(renewed.questions).toEqual([]);

    const lost = await post(other, job.id, "renew");
    expect(lost.status).toBe(409);
    expect(((await lost.json()) as { error: string }).error).toBe("lease_lost");
    await expireLease(job.id);
    expect((await post(d, job.id, "renew")).status).toBe(409);
    expect((await post(d, "no-such-job", "renew")).status).toBe(404);
  });

  it("AC-6.5 ask moves the job to questions; a person answers; the next renew returns the answer and running", async () => {
    const d = await makeDevice("work");
    const job = await createJob();
    await claim(d);
    const r = await post(d, job.id, "ask", { text: "Which branch?" });
    expect(r.status).toBe(200);
    const asked = (await r.json()) as Job;
    expect(asked.state).toBe("questions");
    expect(asked.questions).toHaveLength(1);
    const q = asked.questions[0];
    expect(q).toMatchObject({ job_id: job.id, text: "Which branch?", answer: null, answered_at: null });

    const a = await personCall("POST", `/questions/${q.id}/answer`, { answer: "main" });
    expect(a.status).toBe(200);
    expect(((await a.json()) as Job).state).toBe("running");
    expect((await personCall("POST", `/questions/${q.id}/answer`, { answer: "again" })).status).toBe(422);
    expect((await personCall("POST", "/questions/no-such-question/answer", { answer: "x" })).status).toBe(404);
    // answer is person-only (A4).
    expect((await deviceCall(d, "POST", `/questions/${q.id}/answer`, { answer: "x" })).status).toBe(404);

    const renewed = (await (await post(d, job.id, "renew")).json()) as Job;
    expect(renewed.state).toBe("running");
    expect(renewed.questions[0]).toMatchObject({ id: q.id, answer: "main" });
    expect(renewed.questions[0].answered_at).not.toBeNull();
  });

  it("AC-6.5 with two open questions the job stays in questions until both are answered", async () => {
    const d = await makeDevice("work");
    const job = await createJob();
    await claim(d);
    await post(d, job.id, "ask", { text: "One?" });
    const two = (await (await post(d, job.id, "ask", { text: "Two?" })).json()) as Job;
    const [q1, q2] = two.questions;
    expect(((await (await personCall("POST", `/questions/${q1.id}/answer`, { answer: "a" })).json()) as Job).state).toBe("questions");
    expect(((await (await personCall("POST", `/questions/${q2.id}/answer`, { answer: "b" })).json()) as Job).state).toBe("running");
  });

  it("AC-6.5 ask on a review job whose lease ran out starts a fresh lease, so the timer leaves it alone", async () => {
    const d = await makeDevice("work");
    const job = await createJob();
    await claim(d);
    await post(d, job.id, "report", { note: "PR open", state: "review" });
    await expireLease(job.id);
    const r = await post(d, job.id, "ask", { text: "Merge now?" });
    expect(r.status).toBe(200);
    const j = (await r.json()) as Job;
    expect(j.state).toBe("questions");
    expect(Date.parse(j.lease_expires_at!)).toBeGreaterThan(Date.now() + TEN_MIN - 5_000);
    expect((await post(d, job.id, "renew")).status).toBe(200);
  });

  it("AC-6.6 report sets the note and review; a bad state gives 422", async () => {
    const d = await makeDevice("work");
    const job = await createJob();
    await claim(d);
    const r = await post(d, job.id, "report", { note: "PR open", state: "review" });
    expect(r.status).toBe(200);
    const j = (await r.json()) as Job;
    expect(j).toMatchObject({ id: job.id, state: "review", note: "PR open" });
    const bad = await post(d, job.id, "report", { note: "x", state: "done" });
    expect(bad.status).toBe(422);
    expect(((await bad.json()) as { error: string }).error).toBe("bad_body");
    expect((await post(d, job.id, "report", { state: "running" })).status).toBe(422);
  });

  it("AC-6.6 report from review back to running starts a fresh lease", async () => {
    const d = await makeDevice("work");
    const job = await createJob();
    await claim(d);
    await post(d, job.id, "report", { note: "PR open", state: "review" });
    await expireLease(job.id);
    const r = await post(d, job.id, "report", { note: "changes asked", state: "running" });
    expect(r.status).toBe(200);
    const j = (await r.json()) as Job;
    expect(j.state).toBe("running");
    expect(Date.parse(j.lease_expires_at!)).toBeGreaterThan(Date.now() + TEN_MIN - 5_000);
    expect((await post(d, job.id, "renew")).status).toBe(200);
  });

  it("AC-6.5 report cannot move a job out of questions while a question is open", async () => {
    const d = await makeDevice("work");
    const job = await createJob();
    await claim(d);
    const q = ((await (await post(d, job.id, "ask", { text: "?" })).json()) as Job).questions[0];
    for (const state of ["running", "review"]) {
      const j = (await (await post(d, job.id, "report", { note: "n", state })).json()) as Job;
      expect(j.state, state).toBe("questions");
    }
    expect(((await (await personCall("POST", `/questions/${q.id}/answer`, { answer: "!" })).json()) as Job).state).toBe("running");
  });

  it("AC-6.7 complete done sets done and pr_url; failed retries until the third failure, then dead", async () => {
    const d = await makeDevice("work");
    const job = await createJob();
    await claim(d);
    const done = (await (await post(d, job.id, "complete", { result: "done", pr_url: "https://github.com/o/r/pull/1", note: "merged" })).json()) as Job;
    expect(done).toMatchObject({ state: "done", pr_url: "https://github.com/o/r/pull/1", note: "merged", lease_expires_at: null });

    const f = await createJob();
    for (const [i, expected] of [[1, "ready"], [2, "ready"], [3, "dead"]] as const) {
      expect((await claim(d)).id).toBe(f.id);
      const r = await post(d, f.id, "complete", { result: "failed", note: `try ${i}` });
      expect(r.status).toBe(200);
      const j = (await r.json()) as Job;
      expect(j).toMatchObject({ state: expected, attempts: i, lease_expires_at: null });
    }
    expect((await deviceCall(d, "POST", "/queue/claim")).status).toBe(204);
    expect((await post(d, f.id, "complete", { result: "maybe" })).status).toBe(422);
  });

  it("AC-6.7 a failed run closes the job's open questions, so the next run can report", async () => {
    const d = await makeDevice("work");
    const job = await createJob();
    await claim(d);
    const q = ((await (await post(d, job.id, "ask", { text: "?" })).json()) as Job).questions[0];
    const failed = (await (await post(d, job.id, "complete", { result: "failed" })).json()) as Job;
    expect(failed.state).toBe("ready");
    expect(failed.questions[0].id).toBe(q.id);
    expect(failed.questions[0].answer).toBeTruthy();
    expect(failed.questions[0].answered_at).not.toBeNull();
    expect(await events(q.id)).toBe(2);
    expect((await personCall("POST", `/questions/${q.id}/answer`, { answer: "late" })).status).toBe(422);
    await claim(d);
    expect(((await (await post(d, job.id, "report", { note: "n", state: "review" })).json()) as Job).state).toBe("review");
  });

  it("AC-6.8 a personal device gets 403 on a work job and never claims another lane's job", async () => {
    const [w, p] = [await makeDevice("work"), await makeDevice("personal")];
    const job = await createJob({ lane: "work" });
    expect((await deviceCall(p, "POST", "/queue/claim")).status).toBe(204);
    await claim(w);
    for (const [op, body] of [["renew", undefined], ["ask", { text: "?" }], ["report", { note: "n" }], ["complete", { result: "done" }]] as const) {
      const r = await post(p, job.id, op, body);
      expect(r.status, op).toBe(403);
      expect(((await r.json()) as { error: string }).error).toBe("wrong_lane");
    }
    const listed = (await (await deviceCall(p, "GET", "/jobs")).json()) as Job[];
    expect(listed.some((j) => j.id === job.id)).toBe(false);
    const both = (await (await personCall("GET", "/jobs")).json()) as Job[];
    expect(both.find((j) => j.id === job.id)?.state).toBe("claimed");
  });

  it("AC-6.9 each write adds exactly one event per changed job or question; refused writes add none", async () => {
    const d = await makeDevice("work");
    const other = await makeDevice("work");
    const job = await createJob();
    expect(await events(job.id)).toBe(1);
    await claim(d);
    expect(await events(job.id)).toBe(2);
    await post(d, job.id, "renew");
    expect(await events(job.id)).toBe(3);
    const q = ((await (await post(d, job.id, "ask", { text: "?" })).json()) as Job).questions[0];
    expect(await events(job.id)).toBe(4);
    expect(await events(q.id)).toBe(1);
    await personCall("POST", `/questions/${q.id}/answer`, { answer: "!" });
    expect(await events(q.id)).toBe(2);
    expect(await events(job.id)).toBe(5);
    await personCall("POST", `/questions/${q.id}/answer`, { answer: "again" });
    expect(await events(q.id)).toBe(2);
    await post(d, job.id, "report", { note: "n" });
    expect(await events(job.id)).toBe(6);
    await post(other, job.id, "renew");
    expect(await events(job.id)).toBe(6);
    await post(d, job.id, "complete", { result: "done" });
    expect(await events(job.id)).toBe(7);
    await post(d, job.id, "complete", { result: "done" });
    expect(await events(job.id)).toBe(7);
    // A claim with nothing ready writes no event.
    const total = await countRows("events");
    expect((await deviceCall(d, "POST", "/queue/claim")).status).toBe(204);
    expect(await countRows("events")).toBe(total);
  });

  it("AC-6.9 jobs JSON never carries internal columns", async () => {
    const d = await makeDevice("work");
    await createJob();
    const c = await claim(d);
    expect(Object.keys(c).sort()).toEqual(["attempts", "id", "idempotency_key", "lane", "lease_expires_at", "note", "path", "pr_url", "prompt", "questions", "repo", "state", "title"]);
  });
});
