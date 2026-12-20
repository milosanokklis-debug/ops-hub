import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { deviceCall, makeDevice, personCall, type TestDevice } from "./helpers";

const SHA = "b".repeat(40);
interface Proof { id: string; job_id: string; step: string; kind: string; repo: string | null; sha: string | null; command: string | null; exit_code: number | null; excerpt: string | null; link: string | null; actor: string; created_at: string }

let seq = 0;
let work: TestDevice;
beforeEach(async () => {
  work = await makeDevice("work");
});

/** A v3 work-lane job in `state`, inserted straight into D1. */
async function job(state = "building"): Promise<string> {
  const id = `proof-${++seq}-${crypto.randomUUID().slice(0, 8)}`;
  const at = new Date().toISOString();
  await env.DB.prepare(
    `INSERT INTO jobs (id, lane, repo, path, title, prompt, idempotency_key, state, attempts, created_at, updated_at, flow)
     VALUES (?1, 'work', 'o/r', '.', 't', 'p', ?1, ?2, 0, ?3, ?3, 'v3')`,
  ).bind(id, state, at).run();
  return id;
}
const add = (d: TestDevice, id: string, body: Record<string, unknown>) => deviceCall(d, "POST", `/jobs/${id}/proofs`, body);
const list = async (id: string) => ((await (await personCall("GET", `/jobs/${id}/proofs`)).json()) as { proofs: Proof[] }).proofs;
const errorOf = async (r: Response) => ((await r.json()) as { error: string }).error;

describe("job proofs (v3.78)", () => {
  it("a lane device posts a proof; GET returns it with the command and excerpt capped", async () => {
    const id = await job();
    const r = await add(work, id, {
      step: "1", kind: "test-red", repo: "o/r", sha: SHA, command: "x".repeat(600), exit_code: 1,
      excerpt: `${"a".repeat(3000)}TAIL`, link: "https://github.com/o/r/actions/runs/1",
    });
    expect(r.status).toBe(201);
    const [p] = await list(id);
    expect(p).toMatchObject({ job_id: id, step: "1", kind: "test-red", repo: "o/r", sha: SHA, exit_code: 1, link: "https://github.com/o/r/actions/runs/1" });
    expect(p.actor).toBe(`device:${work.id}`);
    expect(p.command).toHaveLength(500);
    expect(p.excerpt).toHaveLength(2000);
    expect(p.excerpt!.endsWith("TAIL")).toBe(true);
    const own = (await (await deviceCall(work, "GET", `/jobs/${id}/proofs`)).json()) as { proofs: Proof[] };
    expect(own.proofs).toHaveLength(1);
  });

  it("accepts done:j, simplicity and qa steps and a proof without sha (local work)", async () => {
    const id = await job("review");
    for (const step of ["done:2", "simplicity", "qa"]) expect((await add(work, id, { step, kind: step === "qa" ? "rerun" : "command", exit_code: 0 })).status).toBe(201);
    expect((await list(id)).map((p) => [p.step, p.sha])).toEqual([["done:2", null], ["simplicity", null], ["qa", null]]);
  });

  it("another lane's device gets 403; a person cannot post", async () => {
    const id = await job();
    const hub = await makeDevice("hub");
    expect((await add(hub, id, { step: "1", kind: "lint", exit_code: 0 })).status).toBe(403);
    expect((await deviceCall(hub, "GET", `/jobs/${id}/proofs`)).status).toBe(403);
    expect((await personCall("POST", `/jobs/${id}/proofs`, { step: "1", kind: "lint", exit_code: 0 })).status).toBe(403);
  });

  it("a job that is not building or review gets 409 bad_state", async () => {
    const id = await job("done");
    const r = await add(work, id, { step: "1", kind: "lint", exit_code: 0 });
    expect(r.status).toBe(409);
    expect(await errorOf(r)).toBe("bad_state");
  });

  it("an unknown kind, a bad step, sha or link is refused with bad_body", async () => {
    const id = await job();
    for (const body of [
      { step: "1", kind: "vibes" },
      { step: "gate: review=PASS", kind: "lint" },
      { step: "1", kind: "lint", sha: "abc" },
      { step: "1", kind: "ci", link: "javascript:alert(1)" },
      { step: "1", kind: "ci", link: `https://x.test/${"l".repeat(500)}` },
      { step: "1", kind: "lint", env: "x" },
    ]) {
      const r = await add(work, id, body);
      expect(r.status, JSON.stringify(body)).toBe(422);
      expect(await errorOf(r)).toBe("bad_body");
    }
    expect(await list(id)).toEqual([]);
  });

  it("the 301st proof gets 409 proof_cap", async () => {
    const id = await job();
    const at = new Date().toISOString();
    await env.DB.prepare(
      `WITH RECURSIVE s(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM s WHERE i < 300)
       INSERT INTO job_proofs (id, job_id, step, kind, actor, created_at) SELECT ?1 || '-' || i, ?1, '1', 'lint', 'seed', ?2 FROM s`,
    ).bind(id, at).run();
    await env.DB.prepare("UPDATE jobs SET proof_count = 300 WHERE id = ?").bind(id).run();
    const r = await add(work, id, { step: "1", kind: "lint", exit_code: 0 });
    expect(r.status).toBe(409);
    expect(await errorOf(r)).toBe("proof_cap");
  });

  it("a proof moves the job's last_activity_at; a deleted job takes its proofs", async () => {
    const id = await job();
    expect((await add(work, id, { step: "1", kind: "lint", exit_code: 0 })).status).toBe(201);
    expect(await env.DB.prepare("SELECT last_activity_at, proof_count FROM jobs WHERE id = ?").bind(id).first()).toMatchObject({ last_activity_at: expect.stringMatching(/^\d{4}-/), proof_count: 1 });
    await env.DB.prepare("DELETE FROM events WHERE subject_id = ?").bind(id).run();
    await env.DB.prepare("DELETE FROM jobs WHERE id = ?").bind(id).run();
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM job_proofs WHERE job_id = ?").bind(id).first("n")).toBe(0);
  });

  it("an unknown job is 404", async () => {
    expect((await add(work, "nope", { step: "1", kind: "lint", exit_code: 0 })).status).toBe(404);
  });
});

describe("claim proof records (v3.79)", () => {
  it("accepts kinds qa, review, answer and fix with steps qa, review, answer:<question id> and fix, excerpt up to 4000", async () => {
    const id = await job("review");
    const items = JSON.stringify([{ kind: "ref", ref: "a.py:1", excerpt: "e".repeat(3000) }]);
    const steps: [string, string][] = [["qa", "qa"], ["review", "review"], ["answer", "answer:0f8e4c2a-1b2c-4d5e-8f90-123456789abc"], ["fix", "fix"]];
    for (const [kind, step] of steps) expect((await add(work, id, { step, kind, sha: SHA, excerpt: items })).status, kind).toBe(201);
    const got = await list(id);
    expect(got.map((p) => [p.kind, p.step])).toEqual(steps);
    expect(got[0].excerpt).toBe(items);
  });

  it("a needs_answers job takes an answer proof (a Qualifier question) and no other kind", async () => {
    const id = await job("needs_answers");
    expect((await add(work, id, { step: "answer:q1", kind: "answer", excerpt: "[]" })).status).toBe(201);
    const r = await add(work, id, { step: "1", kind: "lint", exit_code: 0 });
    expect(r.status).toBe(409);
    expect(await errorOf(r)).toBe("bad_state");
  });

  it("keeps the 2000-character excerpt cap for the other kinds and refuses an unknown step", async () => {
    const id = await job();
    expect((await add(work, id, { step: "answer:", kind: "answer" })).status).toBe(422);
    expect((await add(work, id, { step: "1", kind: "command", excerpt: "c".repeat(3000) })).status).toBe(201);
    expect((await list(id))[0].excerpt).toHaveLength(2000);
  });
});
