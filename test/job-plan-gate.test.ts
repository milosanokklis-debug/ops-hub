import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { accessToken, call, deviceCall, makeDevice, personCall, personReq, type TestDevice } from "./helpers";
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

describe("v3.117 a Job-planner's two questions on a PLAN job of a managed project", () => {
  /** A needs_answers PLAN job with one open owner question; `mode` null: a job without a project. */
  async function asked(o: { text?: string; role?: string; mode?: "managed" | "classic" | null; state?: string } = {}): Promise<{ id: string; q: string }> {
    const { text = "Does not fit: another product.", role = "section", mode = "managed", state = "needs_answers" } = o;
    const id = await job(state, "plan");
    if (mode) {
      await env.DB.prepare("INSERT INTO projects (id, lane, title, proposal, state, repos, idempotency_key, created_by, created_at, updated_at, mode) VALUES (?1, 'work', 'P', 'p', 'active', '[]', ?1, 'person:o', '2026-12-01', '2026-12-01', ?2)").bind(`p-${id}`, mode).run();
      await env.DB.prepare("UPDATE jobs SET project_id = ?, project_role = ? WHERE id = ?").bind(`p-${id}`, role, id).run();
    }
    const q = await question(id);
    await env.DB.prepare("UPDATE questions SET text = ? WHERE id = ?").bind(text, q).run();
    return { id, q };
  }
  const answerRow = (q: string) => env.DB.prepare("SELECT answer, answered_by FROM questions WHERE id = ?").bind(q).first();
  const TWO = ["Does not fit: another product. Default: cancel it.", "More jobs: a login page. Default: yes."];

  for (const role of ["section", "change"]) for (const text of TWO) {
    it(`a lane device answers "${text.split(":")[0]}:" on a ${role} job`, async () => {
      const { id, q } = await asked({ role, text });
      const r = await deviceCall(w, "POST", `/questions/${q}/answer`, { answer: "It fits: go on." });
      expect(r.status).toBe(200);
      expect(await stateOf(id)).toBe("qualifying");
      expect(await answerRow(q)).toEqual({ answer: "It fits: go on.", answered_by: `device:${w.id}` });
      expect(((await r.json()) as Job).progress.some((e) => e.text.includes("project manager, v3.117"))).toBe(true);
    });
  }

  const refused: [string, Parameters<typeof asked>[0]][] = [
    ["another question", { text: "D1 or KV?" }],
    ["the prefix later in the text", { text: "Which one? Does not fit: another product." }],
    ["the prefix after a space", { text: " More jobs: a login page." }],
    ["the prefix in other letters", { text: "does not fit: another product." }],
    ["the plan job", { role: "plan" }],
    ["a classic project", { mode: "classic" }],
    ["a job without a project", { mode: null }],
    ["a building job", { state: "building" }],
  ];
  for (const [what, o] of refused) {
    it(`${what} stays the owner's: 403 and nothing changes`, async () => {
      expect((await settings({ device_answer_work: true })).status).toBe(200);
      const { id, q } = await asked(o);
      const r = await deviceCall(w, "POST", `/questions/${q}/answer`, { answer: "x" });
      expect(r.status).toBe(403);
      expect(await errorOf(r)).toBe("forbidden");
      expect(await stateOf(id)).toBe(o?.state ?? "needs_answers");
      expect(await answerRow(q)).toEqual({ answer: null, answered_by: null });
    });
  }

  it("an answer through MCP is not logged as the project manager's", async () => {
    const { id, q } = await asked();
    const r = await call(new Request("https://hub.test/p/mcp", {
      method: "POST", headers: { "content-type": "application/json", accept: "application/json", authorization: "Bearer test-mcp-work" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "answer_question", arguments: { question_id: q, answer: "x" } } }),
    }));
    expect(r.status).toBe(200);
    expect(await answerRow(q)).toEqual({ answer: "x", answered_by: "mcp:work" });
    const logged = await env.DB.prepare("SELECT text FROM job_progress WHERE job_id = ? AND text LIKE '%project manager%'").bind(id).first();
    expect(logged).toBeNull();
  });

  it("a console event turn and a device of another lane are 403", async () => {
    const { id, q } = await asked();
    const ev = await consoleTurn(w, "event");
    expect((await consoleCall(w, "POST", `/console/jobs/${id}/questions/${q}/answer`, { answer: "x" }, ev)).status).toBe(403);
    const other = await deviceCall(await makeDevice("personal"), "POST", `/questions/${q}/answer`, { answer: "x" });
    expect(await errorOf(other)).toBe("wrong_lane");
    expect(await stateOf(id)).toBe("needs_answers");
    expect(await answerRow(q)).toEqual({ answer: null, answered_by: null });
  });
});

describe("answer sources on a PLAN job's owner question", () => {
  // vitest.config.ts: OWNER_FORWARD_CLIENT_IDS planner.access, OWNER_FORWARD_AUD planner-aud, OWNER_EMAILS owner@example.edu.
  const SERVICE = { sub: "", common_name: "planner.access" };
  const answeredBy = async (qid: string) =>
    (await env.DB.prepare("SELECT answered_by, answer FROM questions WHERE id = ?").bind(qid).first<{ answered_by: string | null; answer: string | null }>())!;
  async function chat(id: string, text: string, forwarded?: string): Promise<Response> {
    const req = await personReq("POST", `/jobs/${id}/chat`, { text }, await accessToken(SERVICE));
    if (forwarded) req.headers.set("X-Owner-Access-Jwt", forwarded);
    return call(req);
  }

  it("a chat message from a service token without a forwarded JWT answers as service:<client>", async () => {
    const p = await job("needs_answers", "plan");
    const q = await question(p);
    expect((await chat(p, "use D1")).status).toBe(201);
    expect(await answeredBy(q)).toEqual({ answered_by: "service:planner.access", answer: "use D1" });
    expect(await stateOf(p)).toBe("qualifying");
  });

  it("a chat message with a valid forwarded owner JWT answers as person:<email>", async () => {
    const p = await job("needs_answers", "plan");
    const q = await question(p);
    const fw = await accessToken({ email: "owner@example.edu" }, { aud: "planner-aud" });
    expect((await chat(p, "use D1", fw)).status).toBe(201);
    expect((await answeredBy(q)).answered_by).toBe("person:owner@example.edu");
  });

  it("the answer route from a person is 200", async () => {
    const p = await job("needs_answers", "plan");
    const q = await question(p);
    expect((await personCall("POST", `/questions/${q}/answer`, { answer: "D1" })).status).toBe(200);
    expect((await answeredBy(q)).answered_by).toBe("person:owner@example.edu");
  });

  it("the console in an owner turn answers as console:<lane>", async () => {
    const p = await job("needs_answers", "plan");
    const q = await question(p);
    const own = await consoleTurn(w, "owner");
    expect((await consoleCall(w, "POST", `/console/jobs/${p}/questions/${q}/answer`, { answer: "D1" }, own)).status).toBe(200);
    expect((await answeredBy(q)).answered_by).toBe("console:work");
  });

  it("an event-turn console, another lane's console and a lane device (answer_owner on) are 403 and the question stays open", async () => {
    expect((await settings({ device_answer_work: true })).status).toBe(200);
    const p = await job("needs_answers", "plan");
    const q = await question(p);
    const ev = await consoleTurn(w, "event");
    expect((await consoleCall(w, "POST", `/console/jobs/${p}/questions/${q}/answer`, { answer: "x" }, ev)).status).toBe(403);
    const other = await makeDevice("personal");
    const otherOwn = await consoleTurn(other, "owner");
    const wrong = await consoleCall(other, "POST", `/console/jobs/${p}/questions/${q}/answer`, { answer: "x" }, otherOwn);
    expect(wrong.status).toBe(403);
    expect(await errorOf(wrong)).toBe("wrong_lane");
    expect((await deviceCall(w, "POST", `/questions/${q}/answer`, { answer: "x" })).status).toBe(403);
    expect((await answeredBy(q)).answer).toBeNull();
    expect(await stateOf(p)).toBe("needs_answers");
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

describe("v3.70 owner site service token on a PLAN job", () => {
  const SITE = { sub: "", common_name: "site.access" };
  const saved = env.OWNER_SITE_CLIENT_IDS;
  beforeEach(() => { env.OWNER_SITE_CLIENT_IDS = "site.access"; });
  afterEach(() => { env.OWNER_SITE_CLIENT_IDS = saved; });
  async function site(method: string, path: string, body: unknown): Promise<Response> {
    const req = await personReq(method, path, body, await accessToken(SITE));
    req.headers.set("X-Owner-Access-Jwt", "unverifiable");
    return call(req);
  }
  // vitest.config.ts: OWNER_EMAILS owner@example.edu, so the unverified fallback is its first entry.
  const OWNER = "person:owner@example.edu";
  const eventActors = async (subject: string, type: string) =>
    (await env.DB.prepare("SELECT actor FROM events WHERE subject_id = ? AND type = ?").bind(subject, type).all<{ actor: string }>()).results.map((r) => r.actor);

  it("a question answer records the owner", async () => {
    const p = await job("needs_answers", "plan");
    const q = await question(p);
    const r = await site("POST", `/questions/${q}/answer`, { answer: "go" });
    expect(r.status).toBe(200);
    expect((await env.DB.prepare("SELECT answered_by FROM questions WHERE id = ?").bind(q).first<{ answered_by: string }>())!.answered_by).toBe(OWNER);
    expect(await stateOf(p)).toBe("qualifying");
  });

  it("a chat message that answers an open question records the owner on the answer and the message", async () => {
    const p = await job("needs_answers", "plan");
    const q = await question(p);
    expect((await site("POST", `/jobs/${p}/chat`, { text: "go" })).status).toBe(201);
    expect((await env.DB.prepare("SELECT answered_by FROM questions WHERE id = ?").bind(q).first<{ answered_by: string }>())!.answered_by).toBe(OWNER);
    const msg = await env.DB.prepare("SELECT actor FROM job_messages WHERE job_id = ? AND role = 'owner'").bind(p).first<{ actor: string }>();
    expect(msg!.actor).toBe(OWNER);
  });

  it("an approve and a drive change record the owner in their events", async () => {
    const p = await job("awaiting_approval", "plan");
    expect((await site("POST", `/jobs/${p}/drive`, { drive: "auto" })).status).toBe(200);
    expect(await eventActors(p, "job.drive")).toEqual([OWNER]);
    expect((await site("POST", `/jobs/${p}/approve`, {})).status).toBe(200);
    expect(await stateOf(p)).toBe("approved");
    const actors = (await env.DB.prepare("SELECT actor FROM events WHERE subject_id = ?").bind(p).all<{ actor: string }>()).results.map((r) => r.actor);
    expect(actors.length).toBeGreaterThan(1);
    expect(new Set(actors)).toEqual(new Set([OWNER]));
  });
});
