import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { deviceCall, makeDevice, personCall, type TestDevice } from "./helpers";
import { buildingJob, jobRow, prRow, prUrl, review } from "./multi-pr-helpers";
import { body, sec, type Project } from "./project-helpers";

type Json = Record<string, unknown>;
const reopen = (d: TestDevice, id: string, open: string[]) => deviceCall(d, "POST", `/jobs/${id}/reopen`, { reason: "PR still open after done", open_prs: open });
const update = (id: string, set: string, ...binds: unknown[]) => env.DB.prepare(`UPDATE jobs SET ${set} WHERE id = ?`).bind(...binds, id).run();
const activeFlags = async (id: string) =>
  (await env.DB.prepare("SELECT kind FROM job_flags WHERE job_id = ? AND cleared_at IS NULL ORDER BY kind").bind(id).all<{ kind: string }>()).results.map((f) => f.kind);
const eventsOf = async (id: string, type: string) => (await env.DB.prepare("SELECT data FROM events WHERE subject_id = ? AND type = ?").bind(id, type).all()).results.length;
const finish = (id: string) => update(id, "state = 'done', closed_at = '2026-12-22T03:00:53.000Z', lease_expires_at = NULL");

/** Job 79d05d29's end state: done, one PR merged, one open. */
async function halfDone(over: Json = {}) {
  const d = await makeDevice("work");
  const id = await buildingJob(d, over);
  const [a, b] = [prUrl(), prUrl("o/side")];
  await review(d, id, a, b);
  await deviceCall(d, "POST", `/jobs/${id}/prs/settle`, { url: a, state: "merged" });
  await finish(id);
  return { d, id, a, b };
}

describe("POST /jobs/:id/reopen", () => {
  it("two devices reopen it: one wins, the job is approved once with its flags cleared, and can be claimed", async () => {
    const { d, id, b } = await halfDone();
    const other = await makeDevice("work");
    for (const kind of ["stalled", "devops", "usage"]) {
      await env.DB.prepare("INSERT INTO job_flags (id, job_id, kind, reason, set_by, set_at) VALUES (?, ?, ?, 'r', 'x', 'y')").bind(crypto.randomUUID(), id, kind).run();
    }
    const got = await Promise.all([reopen(d, id, [b]), reopen(other, id, [b])]);
    expect(got.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(await jobRow(id)).toMatchObject({ state: "approved", claimed_by: null, closed_at: null, reopens: 1, attempts: 0 });
    expect(await activeFlags(id)).toEqual([]);
    expect(await eventsOf(id, "job.reopened")).toBe(1);
    const claims = [];
    for (let r = await deviceCall(other, "POST", "/queue/claim", { stage: "approved" }); r.status === 200; r = await deviceCall(other, "POST", "/queue/claim", { stage: "approved" })) claims.push(((await r.json()) as Json).id);
    expect(claims.filter((x) => x === id)).toEqual([id]);
  });

  it("the third reopen leaves the job in review without a holder, with a devops flag", async () => {
    const { d, id, b } = await halfDone();
    for (const n of [1, 2]) {
      expect((await reopen(d, id, [b])).status).toBe(200);
      expect(await jobRow(id)).toMatchObject({ state: "approved", reopens: n });
      await finish(id);
    }
    expect((await reopen(d, id, [b])).status).toBe(200);
    expect(await jobRow(id)).toMatchObject({ state: "review", claimed_by: null, reopens: 3 });
    expect(await activeFlags(id)).toEqual(["devops"]);
  });

  it("a job of a project that is no longer active goes to review with a devops flag", async () => {
    const { d, id, b } = await halfDone();
    const at = new Date().toISOString();
    await env.DB.prepare("INSERT INTO projects (id, lane, title, proposal, drive, state, repos, idempotency_key, created_by, created_at, updated_at) VALUES (?1, 'work', 'P', 'p', 'auto', 'done', '[]', ?1, 'x', ?2, ?2)").bind(`p-${id}`, at).run();
    await update(id, "project_id = ?, project_role = 'change'", `p-${id}`);
    expect((await reopen(d, id, [b])).status).toBe(200);
    expect((await jobRow(id)).state).toBe("review");
    expect(await activeFlags(id)).toEqual(["devops"]);
  });

  it("is refused with a reopen_hold, with no unsettled PR and for a PR that is not the job's", async () => {
    const { d, id, a, b } = await halfDone();
    expect((await reopen(d, id, [a])).status).toBe(409);
    expect((await reopen(d, id, [prUrl()])).status).toBe(409);
    expect((await reopen(d, id, [])).status).toBe(422);
    await update(id, "reopen_hold = 'finished by job 9531b3d0'");
    const r = await reopen(d, id, [b]);
    expect(r.status).toBe(409);
    expect(((await r.json()) as Json).detail).toContain("finished by job 9531b3d0");
    expect(await jobRow(id)).toMatchObject({ state: "done", reopens: 0 });
  });

  it.each([
    ["lists the PR", (_id: string, b: string) => ({ pr_urls: JSON.stringify([b]) })],
    ["names its url in the prompt", (_id: string, b: string) => ({ prompt: `finish ${b} please` })],
    ["names the job in its handoff", (id: string) => ({ handoff: `# Finish ${id}` })],
  ])("is refused while another open job of the lane %s", async (_n, over) => {
    const { d, id, b } = await halfDone();
    const other = await buildingJob(await makeDevice("work"), over(id, b));
    const r = await reopen(d, id, [b]);
    expect(r.status).toBe(409);
    expect(((await r.json()) as Json).detail).toContain(other);
    await finish(other);
    expect((await reopen(d, id, [b])).status).toBe(200);
  });

  it("reopens a review job only for the device that holds it", async () => {
    const d = await makeDevice("work");
    const id = await buildingJob(d);
    const [a, b] = [prUrl(), prUrl()];
    await review(d, id, a, b);
    expect((await reopen(await makeDevice("work"), id, [b])).status).toBe(409);
    expect((await reopen(d, id, [b])).status).toBe(200);
    expect(await jobRow(id)).toMatchObject({ state: "approved", claimed_by: null });
    expect((await reopen(d, id, [b])).status).toBe(409);
  });

  it("a plan job that its project's start closed was never approved: it is refused, stays done and is not listed", async () => {
    const d = await makeDevice("work");
    const p = (await (await deviceCall(d, "POST", "/projects", body())).json()) as Project;
    const id = p.jobs.find((j) => j.project_role === "plan")!.id;
    const pr = prUrl();
    let claimed: Json = {};
    while (claimed.id !== id) {
      const r = await deviceCall(d, "POST", "/queue/claim", { stage: "qualifying" });
      expect(r.status).toBe(200);
      claimed = (await r.json()) as Json;
    }
    expect((await deviceCall(d, "POST", `/queue/${id}/progress`, { text: "PR open", pr_url: pr })).status).toBe(200);
    expect((await deviceCall(d, "PUT", `/projects/${p.id}/sections`, { sections: [sec("a")] })).status).toBe(200);
    expect((await deviceCall(d, "POST", `/projects/${p.id}/state`, { state: "active" })).status).toBe(200);
    expect(await jobRow(id)).toMatchObject({ state: "done", pr_url: pr });
    const r = await reopen(d, id, [pr]);
    expect(r.status).toBe(409);
    expect(((await r.json()) as Json).detail).toContain("never approved");
    expect(await jobRow(id)).toMatchObject({ state: "done", reopens: 0 });
    const rows = (await (await deviceCall(d, "GET", "/prs?unfinished=1")).json()) as Json[];
    expect(rows.map((x) => x.url)).not.toContain(pr);
  });

  it("a job rejected after its approval is refused", async () => {
    const { d, id, b } = await halfDone();
    await env.DB.prepare("INSERT INTO events (at, actor, type, subject_id, data) VALUES ('x', 'person', 'job.rejected', ?, '{}')").bind(id).run();
    expect((await reopen(d, id, [b])).status).toBe(409);
    expect((await jobRow(id)).state).toBe("done");
  });

  it("a hub-lane fix job, which starts approved without an approval event, is listed and reopened", async () => {
    const d = await makeDevice("hub");
    const repo = "milosanokklis-debug/ops-controller";
    const finding = (await (await deviceCall(d, "POST", "/admin/findings", {
      auditor: "agent-audit", target: "agent:ops-builder", kind: "cost", fingerprint: `fp-${crypto.randomUUID()}`, summary: "s",
      proof: [{ kind: "cmd", command: "opsctl stats", exit: 0, excerpt: "cost_usd 4.10" }],
    })).json()) as Json;
    const made = await deviceCall(d, "POST", `/admin/findings/${finding.id}/fix`, { repo, title: "Fix", prompt: "p", handoff: "# Fix", agent: "ops-builder", tier: "sonnet" });
    expect(made.status).toBe(201);
    const { id } = ((await made.json()) as { job: { id: string } }).job;
    const pr = prUrl(repo);
    await update(id, "pr_url = ?", pr);
    await env.DB.prepare("INSERT INTO job_prs (url, job_id, repo, lane, opened_at, state) VALUES (?, ?, ?, 'hub', '2099-01-02T00:00:00.000Z', 'open')").bind(pr, id, repo).run();
    await finish(id);
    const rows = (await (await deviceCall(d, "GET", "/prs?unfinished=1")).json()) as Json[];
    expect(rows.map((x) => x.url)).toContain(pr);
    expect((await reopen(d, id, [pr])).status).toBe(200);
    expect((await jobRow(id)).state).toBe("approved");
  });

  it("is a route for a device of the job's lane", async () => {
    const { id, b } = await halfDone();
    expect((await reopen(await makeDevice("personal"), id, [b])).status).toBe(403);
    expect((await personCall("POST", `/jobs/${id}/reopen`, { reason: "x", open_prs: [b] })).status).toBeGreaterThanOrEqual(403);
  });
});

describe("GET /prs?unfinished=1", () => {
  it("lists the unsettled PRs of done jobs without a hold, newest first, of the lane", async () => {
    const one = await halfDone();
    const two = await halfDone();
    const held = await halfDone();
    await update(held.id, "reopen_hold = 'x'");
    const live = await buildingJob(one.d);
    const livePr = prUrl();
    await review(one.d, live, livePr);
    await env.DB.prepare("UPDATE job_prs SET opened_at = '2099-01-01T00:00:00.000Z' WHERE url = ?").bind(two.b).run();
    const rows = (await (await deviceCall(one.d, "GET", "/prs?unfinished=1")).json()) as Json[];
    const urls = rows.map((r) => r.url);
    expect(urls[0]).toBe(two.b);
    expect(urls).toContain(one.b);
    for (const u of [one.a, two.a, held.b, livePr]) expect(urls).not.toContain(u);
    expect(rows[0]).toMatchObject({ job_id: two.id, job_done_at: "2026-12-22T03:00:53.000Z" });
    expect(rows.length).toBeLessThanOrEqual(20);
    await deviceCall(one.d, "POST", `/jobs/${one.id}/prs/settle`, { url: one.b, state: "dropped", reason: "closed on GitHub after the job was done" });
    expect(await prRow(one.b)).toMatchObject({ dropped_at: expect.any(String) });
    const after = (await (await deviceCall(one.d, "GET", "/prs?unfinished=1")).json()) as Json[];
    expect(after.map((r) => r.url)).not.toContain(one.b);
    const personal = (await (await deviceCall(await makeDevice("personal"), "GET", "/prs?unfinished=1")).json()) as Json[];
    expect(personal.map((r) => r.url)).not.toContain(two.b);
    expect((await deviceCall(one.d, "GET", "/prs?unfinished=yes")).status).toBe(422);
  });
});

describe("flags on a done job", () => {
  it("setting one is 409 job_done, clearing one still works", async () => {
    const { d, id } = await halfDone();
    const r = await deviceCall(d, "POST", `/jobs/${id}/flags`, { kind: "devops", reason: "conflict" });
    expect(r.status).toBe(409);
    expect(await r.json()).toMatchObject({ error: "job_done", detail: expect.stringContaining("reopen") });
    expect(await activeFlags(id)).toEqual([]);
    await env.DB.prepare("INSERT INTO job_flags (id, job_id, kind, reason, set_by, set_at) VALUES (?, ?, 'devops', 'r', 'x', 'y')").bind(crypto.randomUUID(), id).run();
    expect((await deviceCall(d, "POST", `/jobs/${id}/flags/devops/clear`)).status).toBe(200);
    expect(await activeFlags(id)).toEqual([]);
  });

  it("the owner can still be called on the plan job, which starting its project closed", async () => {
    const { d, id } = await halfDone();
    await update(id, "project_role = 'plan'");
    const set = (kind: string) => deviceCall(d, "POST", `/jobs/${id}/flags`, { kind, reason: "manager: money needed" });
    expect((await set("helpmee")).status).toBe(200);
    expect((await set("helpmee")).status).toBe(200);
    expect(await activeFlags(id)).toEqual(["helpmee"]);
    expect((await set("devops")).status).toBe(409);
  });

  it("v3.109 a project manager still calls the owner on a done job of a standing board; nobody else does", async () => {
    const { d, id } = await halfDone();
    const set = async (kind: string, reason: string) => (await deviceCall(d, "POST", `/jobs/${id}/flags`, { kind, reason })).status;
    expect(await set("helpmee", "kit update still fails after a devops fix")).toBe(409);
    expect(await set("helpmee", "PMs are out")).toBe(409);
    expect(await set("devops", "PM: npm is down")).toBe(409);
    expect(await activeFlags(id)).toEqual([]);
    expect(await set("helpmee", "PM: log in to npm")).toBe(200);
    expect(await activeFlags(id)).toEqual(["helpmee"]);
    expect((await personCall("POST", `/jobs/${id}/flags/helpmee/clear`)).status).toBe(200);
    expect(await set("helpmee", "PM limit: publishing needs the owner")).toBe(200);
  });

  it("v3.109 a done job of a project takes no such call", async () => {
    const { d, id } = await halfDone();
    await update(id, "project_role = 'change', project_id = 'p1'");
    expect((await deviceCall(d, "POST", `/jobs/${id}/flags`, { kind: "helpmee", reason: "PM: log in to npm" })).status).toBe(409);
  });
});
