import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { call, deviceReq, makeDevice, personCall, type TestDevice } from "./helpers";
import { resetConsoles } from "./console-helpers";

interface Job { id: string; lane: string; state: string; created_by: string | null; questions: { id: string; answer: string | null; answered_by: string | null }[]; flags: { kind: string; cleared_at: string | null; cleared_by: string | null; set_by: string }[]; progress: { text: string; actor: string }[] }

async function dcall(d: TestDevice, method: string, path: string, body?: unknown, token?: string): Promise<Response> {
  const req = await deviceReq(d, method, path, body);
  if (token !== undefined) req.headers.set("X-Console-Token", token);
  return call(req);
}

/** A live console turn of the device's lane: an owner message, then a claim. */
async function turn(d: TestDevice): Promise<string> {
  await personCall("POST", `/consoles/${d.lane}/messages`, { text: "go" });
  const r = await dcall(d, "POST", "/console/claim", {});
  expect(r.status).toBe(200);
  return ((await r.json()) as { token: string }).token;
}

let n = 0;
async function job(lane: "personal" | "work", state: string, createdBy = "person:owner@example.edu"): Promise<string> {
  const id = `cj-${lane}-${++n}-${crypto.randomUUID().slice(0, 8)}`;
  const at = new Date().toISOString();
  await env.DB.prepare(
    `INSERT INTO jobs (id, lane, repo, path, title, prompt, idempotency_key, state, attempts, created_at, updated_at, flow, created_by)
     VALUES (?, ?, 'owner/cj', ?, 'Console jobs', 'p', ?, ?, 0, ?, ?, 'v3', ?)`,
  ).bind(id, lane, `src/${id}`, id, state, at, at, createdBy).run();
  return id;
}
async function question(jobId: string, audience: "owner" | "steven"): Promise<string> {
  const id = `q-${jobId}-${audience}`;
  await env.DB.prepare("INSERT INTO questions (id, job_id, text, asked_at, audience) VALUES (?, ?, 'Which?', ?, ?)").bind(id, jobId, new Date().toISOString(), audience).run();
  return id;
}
const row = (id: string) => env.DB.prepare("SELECT state, note, decision_note FROM jobs WHERE id = ?").bind(id).first<Record<string, unknown>>();
const jobInput = (lane: string) => ({ lane, repo: "owner/cj", path: `src/new-${++n}`, title: "Made by the console", prompt: "Do it", idempotency_key: `cj-new-${Date.now()}-${n}` });

let w: TestDevice;
let p: TestDevice;
beforeEach(async () => {
  await resetConsoles();
  w = await makeDevice("work");
  p = await makeDevice("personal");
});

describe("console job-board routes (v3.16)", () => {
  it("AC-5.1 a live work turn has full job-board rights on work jobs, as console:work", async () => {
    const t = await turn(w);
    const ok = async (method: string, path: string, body?: unknown) => {
      const r = await dcall(w, method, path, body, t);
      expect(r.status, `${method} ${path}`).toBeLessThan(300);
      return (await r.json()) as Job;
    };
    const created = await ok("POST", "/console/jobs", jobInput("work"));
    expect(created).toMatchObject({ lane: "work", state: "draft", created_by: "console:work" });
    expect((await ok("POST", `/console/jobs/${created.id}/submit`, {})).state).toBe("qualifying");
    const a = await job("work", "awaiting_approval");
    const approved = await ok("POST", `/console/jobs/${a}/approve`, { note: "looks right" });
    expect(approved.state).toBe("approved");
    expect(approved.progress.some((e) => e.actor === "console:work" && e.text.startsWith("approved by console:work"))).toBe(true);
    const r = await job("work", "awaiting_approval", "device:someone-else");
    const rejected = await ok("POST", `/console/jobs/${r}/reject`, { note: "too big" });
    expect(rejected.state).toBe("qualifying");
    expect(rejected.progress.some((e) => e.text === "rejected by console:work: too big")).toBe(true);
    const c = await job("work", "building");
    expect((await ok("POST", `/console/jobs/${c}/cancel`, { note: "obsolete" })).state).toBe("failed");
    const b = await job("work", "building");
    const qo = await question(b, "owner");
    const qs = await question(b, "steven");
    const afterOwner = await ok("POST", `/console/jobs/${b}/questions/${qo}/answer`, { answer: "Postgres" });
    expect(afterOwner.questions.find((q) => q.id === qo)).toMatchObject({ answer: "Postgres", answered_by: "console:work" });
    const afterSteven = await ok("POST", `/console/jobs/${b}/questions/${qs}/answer`, { answer: "yes" });
    expect(afterSteven.questions.find((q) => q.id === qs)?.answered_by).toBe("console:work");
    const flagged = await ok("POST", `/console/jobs/${b}/flags`, { kind: "helpmee", reason: "stuck" });
    expect(flagged.flags.some((f) => f.kind === "helpmee" && f.set_by === "console:work" && !f.cleared_at)).toBe(true);
    const cleared = await ok("POST", `/console/jobs/${b}/flags/helpmee/clear`, {});
    expect(cleared.flags.find((f) => f.kind === "helpmee")?.cleared_by).toBe("console:work");
    expect((await ok("GET", `/console/jobs/${b}`)).id).toBe(b);
    const list = (await (await dcall(w, "GET", "/console/jobs?fields=summary", undefined, t)).json()) as Job[];
    expect(list.some((j) => j.id === b)).toBe(true);
    // A question of another job is 404.
    const other = await job("work", "building");
    expect((await dcall(w, "POST", `/console/jobs/${other}/questions/${await question(b, "steven").catch(() => qs)}/answer`, { answer: "x" }, t)).status).toBe(404);
  });

  it("AC-5.2 a work console gets 403 wrong_lane on personal jobs and questions, and nothing changes", async () => {
    const t = await turn(w);
    const pj = await job("personal", "awaiting_approval");
    const pb = await job("personal", "building");
    const pq = await question(pb, "owner");
    const calls: [string, string, unknown?][] = [
      ["GET", `/console/jobs/${pj}`],
      ["POST", `/console/jobs/${pj}/approve`, {}],
      ["POST", `/console/jobs/${pj}/reject`, { note: "x" }],
      ["POST", `/console/jobs/${pj}/cancel`, {}],
      ["POST", `/console/jobs/${pj}/submit`, {}],
      ["POST", `/console/jobs/${pb}/flags`, { kind: "stalled", reason: "x" }],
      ["POST", `/console/jobs/${pb}/flags/stalled/clear`, {}],
      ["POST", `/console/jobs/${pb}/questions/${pq}/answer`, { answer: "x" }],
      ["POST", "/console/jobs", jobInput("personal")],
    ];
    for (const [m, path, body] of calls) {
      const r = await dcall(w, m, path, body, t);
      expect(r.status, `${m} ${path}`).toBe(403);
      expect(((await r.json()) as { error: string }).error).toBe("wrong_lane");
    }
    expect((await row(pj))?.state).toBe("awaiting_approval");
    expect((await row(pb))?.state).toBe("building");
    expect((await env.DB.prepare("SELECT answer FROM questions WHERE id = ?").bind(pq).first<{ answer: string | null }>())?.answer).toBeNull();
    expect(await env.DB.prepare("SELECT 1 FROM job_flags WHERE job_id = ?").bind(pb).first()).toBeNull();
    const list = (await (await dcall(w, "GET", "/console/jobs", undefined, t)).json()) as Job[];
    expect(list.length).toBeGreaterThan(0);
    expect(list.every((j) => j.lane === "work")).toBe(true);
    // The personal console, likewise, cannot touch work jobs.
    const pt = await turn(p);
    const wj = await job("work", "awaiting_approval");
    expect((await dcall(p, "POST", `/console/jobs/${wj}/approve`, {}, pt)).status).toBe(403);
    expect((await row(wj))?.state).toBe("awaiting_approval");
  });

  it("AC-5.3 every console job route needs a live token: none, wrong, another lane's, or a finished turn's is 401", async () => {
    const j = await job("work", "awaiting_approval");
    const t = await turn(w);
    const pt = await turn(p);
    const fin = await dcall(w, "POST", "/console/finish", { outcome: "done" }, t);
    expect(fin.status).toBe(200);
    const routes: [string, string, unknown?][] = [
      ["GET", "/console/jobs"], ["GET", `/console/jobs/${j}`], ["POST", "/console/jobs", jobInput("work")],
      ["POST", `/console/jobs/${j}/submit`, {}], ["POST", `/console/jobs/${j}/approve`, {}], ["POST", `/console/jobs/${j}/reject`, { note: "x" }],
      ["POST", `/console/jobs/${j}/cancel`, {}], ["POST", `/console/jobs/${j}/flags`, { kind: "stalled", reason: "x" }],
      ["POST", `/console/jobs/${j}/flags/stalled/clear`, {}], ["POST", `/console/jobs/${j}/questions/q-x/answer`, { answer: "x" }],
    ];
    for (const tok of [undefined, "wrong", pt, t])
      for (const [m, path, body] of routes) {
        const r = await dcall(w, m, path, body, tok);
        expect(r.status, `${m} ${path} ${tok?.slice(0, 4)}`).toBe(401);
        expect(((await r.json()) as { error: string }).error).toBe("bad_turn_token");
      }
    // An expired turn's token is 401 too.
    const t2 = await turn(w);
    await env.DB.prepare("UPDATE consoles SET turn_expires_at = ? WHERE lane = 'work'").bind(new Date(Date.now() - 1000).toISOString()).run();
    expect((await dcall(w, "GET", "/console/jobs", undefined, t2)).status).toBe(401);
    expect((await row(j))?.state).toBe("awaiting_approval");
    expect((await personCall("GET", "/console/jobs")).status).toBe(404);
  });

  it("AC-5.4 the normal device routes keep today's rights, with or without a token header", async () => {
    const t = await turn(w);
    const j = await job("work", "awaiting_approval");
    const r = await dcall(w, "POST", `/jobs/${j}/approve`, {}, t);
    expect(r.status).toBe(403);
    expect(((await r.json()) as { error: string }).error).toBe("forbidden");
    const b = await job("work", "building");
    const qo = await question(b, "owner");
    expect((await dcall(w, "POST", `/questions/${qo}/answer`, { answer: "x" }, t)).status).toBe(403);
    expect((await dcall(w, "POST", `/jobs/${b}/flags/helpmee/clear`, {}, t)).status).toBe(403);
    const created = (await (await dcall(w, "POST", "/jobs", { ...jobInput("work"), flow: "v3" }, t)).json()) as Job;
    expect(created.created_by).toBe(`device:${w.id}`);
    expect((await row(j))?.state).toBe("awaiting_approval");
  });

  it("AC-5.5 the console's own actions do not wake the console", async () => {
    const t = await turn(w);
    const j = await job("work", "awaiting_approval");
    expect((await dcall(w, "POST", `/console/jobs/${j}/approve`, {}, t)).status).toBe(200);
    expect((await dcall(w, "POST", `/console/jobs/${j}/flags`, { kind: "devops", reason: "x" }, t)).status).toBe(200);
    const msgs = await env.DB.prepare("SELECT 1 FROM console_messages WHERE role = 'event' AND json_extract(body, '$.job_id') = ?").bind(j).all();
    expect(msgs.results).toEqual([]);
    // A person's action no longer wakes it (0010); a device's job.qualified on a console-made job does.
    await personCall("POST", `/jobs/${j}/cancel`, {});
    await env.DB.prepare("UPDATE jobs SET created_by = 'console:work' WHERE id = ?").bind(j).run();
    await env.DB.prepare("INSERT INTO events (at, actor, type, subject_id, data) VALUES (?, 'device:x', 'job.qualified', ?, '{}')").bind(new Date().toISOString(), j).run();
    const after = await env.DB.prepare("SELECT 1 FROM console_messages WHERE role = 'event' AND json_extract(body, '$.job_id') = ?").bind(j).all();
    expect(after.results.length).toBe(1);
  });

  it("AC-5.3 a stopping turn's token no longer acts on the job board (409 bad_state); finish still works", async () => {
    const t = await turn(w);
    const j = await job("work", "awaiting_approval");
    await personCall("POST", "/consoles/work/stop", {});
    const r = await dcall(w, "POST", `/console/jobs/${j}/approve`, {}, t);
    expect(r.status).toBe(409);
    expect(((await r.json()) as { error: string }).error).toBe("bad_state");
    expect((await row(j))?.state).toBe("awaiting_approval");
    expect((await dcall(w, "POST", "/console/finish", { outcome: "stopped" }, t)).status).toBe(200);
  });
});
