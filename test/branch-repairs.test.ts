import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { accessToken, deviceCall, makeDevice, personCall, type TestDevice } from "./helpers";

const REPO = "milosanokklis-debug/ops-controller";
const RELATED = "milosanokklis-debug/ops-hub";
const sha = (c: string) => c.repeat(40);
const TIP = sha("a");
const TARGET = sha("b");
const commits = [{ sha: TIP, subject: "Add the wrong file" }, { sha: sha("c"), subject: "Another" }];
interface Repair { id: string; state: string; note: string | null; branch: string; tip: string; target: string; commits: unknown }

const status = async (r: Promise<Response>) => (await r).status;
async function newJob(d: TestDevice, state = "building"): Promise<string> {
  const j = (await (await personCall("POST", "/jobs", { lane: "hub", repo: REPO, path: ".", title: "t", prompt: "p", idempotency_key: crypto.randomUUID(), flow: "v3" })).json()) as { id: string };
  await env.DB.prepare("UPDATE jobs SET state = ?, claimed_by = ?, related_repos = ?, lease_expires_at = ? WHERE id = ?")
    .bind(state, d.id, JSON.stringify([RELATED]), new Date(Date.now() + 600_000).toISOString(), j.id).run();
  return j.id;
}
const ask = (d: TestDevice, job: string, o: Record<string, unknown> = {}) =>
  deviceCall(d, "POST", `/jobs/${job}/branch-repairs`, { repo: REPO, tip: TIP, target: TARGET, commits, why: "a wrong commit", ...o });
async function filed() {
  const d = await makeDevice("hub");
  const job = await newJob(d);
  const res = await ask(d, job);
  expect(res.status, await res.clone().text()).toBe(200);
  return { d, job, r: (await res.json()) as Repair };
}
const read = async (id: string) => (await (await personCall("GET", `/branch-repairs/${id}`)).json()) as Repair;
const approve = (id: string, tip = TIP, target = TARGET) => personCall("POST", `/branch-repairs/${id}/approve`, { tip, target });
const decline = (id: string) => personCall("POST", `/branch-repairs/${id}/decline`, {});
const claim = (d: TestDevice) => deviceCall(d, "POST", "/commands/claim").then((r) => r.json() as Promise<Record<string, unknown>>);
const result = (d: TestDevice, id: string, state: string, note = "n") => deviceCall(d, "POST", `/branch-repairs/${id}/result`, { state, note });
async function running() {
  const o = await filed();
  expect(await status(approve(o.r.id))).toBe(200);
  await claim(o.d);
  return o;
}
const flags = async (job: string) =>
  (await env.DB.prepare("SELECT kind, reason FROM job_flags WHERE job_id = ? AND cleared_at IS NULL ORDER BY kind").bind(job).all<{ kind: string; reason: string }>()).results;
const helpmee = async (job: string) => (await flags(job)).find((f) => f.kind === "helpmee")?.reason;
const progress = async (job: string) =>
  (await env.DB.prepare("SELECT text FROM job_progress WHERE job_id = ? ORDER BY rowid").bind(job).all<{ text: string }>()).results.map((p) => p.text).join("\n");

describe("branch repair requests (v3.110)", () => {
  it("filing sets the helpmee; the owner's approve gives the asking device the row's facts; done resumes the job", async () => {
    const { d, job, r } = await filed();
    expect(r).toMatchObject({ job_id: job, repo: REPO, branch: `ops/${job}`, tip: TIP, target: TARGET, commits, why: "a wrong commit", state: "open", note: null });
    expect(await helpmee(job)).toBe(`branch repair ${REPO}: a wrong commit`);
    expect(await (await personCall("GET", `/jobs/${job}/branch-repairs`)).json()).toMatchObject([{ id: r.id, state: "open" }]);

    expect(await (await approve(r.id)).json()).toMatchObject({ state: "running" });
    const c = await claim(d);
    expect(c).toMatchObject({ kind: "branch_repair", branch_repair: { id: r.id, job_id: job, repo: REPO, branch: `ops/${job}`, tip: TIP, target: TARGET, commits } });
    expect(await status(approve(r.id))).toBe(409);
    expect(await status(decline(r.id))).toBe(409);
    expect(await status(result(d, r.id, "done", "moved"))).toBe(200);
    expect(await read(r.id)).toMatchObject({ state: "done", note: "moved" });
    expect(await flags(job)).toEqual([]);
    expect(await progress(job)).toContain(`branch repair ${REPO}: done`);
    expect(await progress(job)).toContain("git reset --hard " + r.target);
    expect(await env.DB.prepare("SELECT state FROM commands WHERE id = ?").bind(c.id).first("state")).toBe("done");
    expect(await status(result(d, r.id, "failed"))).toBe(409);
  });

  it("refuses a foreign repo, a done job, a job of another device, bad facts and a second open request", async () => {
    const { d, job } = await filed();
    expect(await status(ask(d, job))).toBe(409);
    expect(await status(ask(d, job, { repo: REPO.toUpperCase() }))).toBe(409);
    expect(await status(ask(d, job, { repo: "milosanokklis-debug/personal-planner" }))).toBe(422);
    expect(await status(ask(await makeDevice("hub"), job, { repo: RELATED }))).toBe(409);
    expect(await status(ask(await makeDevice("work"), job, { repo: RELATED }))).toBe(403);
    const done = await newJob(d, "done");
    expect(await status(ask(d, done))).toBe(409);
    const other = await newJob(d);
    for (const o of [
      { tip: "main" }, { target: TIP }, { target: "b".repeat(39) }, { commits: [] }, { commits: [{ sha: TARGET, subject: "x" }] }, { commits: [{ sha: TIP }] }, { why: "" },
      { commits: Array.from({ length: 51 }, () => commits[0]) }, { branch: "main" },
    ]) expect(await status(ask(d, other, o)), JSON.stringify(o).slice(0, 60)).toBe(422);
    expect(await flags(other)).toEqual([]);
    expect(await status(ask(d, job, { repo: RELATED }))).toBe(200);
  });

  it("only the owner decides, on exactly what he was shown", async () => {
    const { d, r } = await filed();
    for (const w of ["approve", "decline"]) {
      expect(await status(deviceCall(d, "POST", `/branch-repairs/${r.id}/${w}`, w === "approve" ? { tip: TIP, target: TARGET } : {}))).toBe(404);
      expect(await status(personCall("POST", `/branch-repairs/${r.id}/${w}`, w === "approve" ? { tip: TIP, target: TARGET } : {}, await accessToken({ email: "someone@example.edu" })))).toBe(403);
    }
    expect(await status(approve(r.id, sha("d")))).toBe(409);
    expect(await status(approve(r.id, TIP, sha("d")))).toBe(409);
    expect(await status(personCall("POST", `/branch-repairs/${r.id}/approve`, {}))).toBe(422);
    expect(await read(r.id)).toMatchObject({ state: "open" });
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM commands WHERE device_id = ?").bind(d.id).first("n")).toBe(0);
  });

  it("a busy device is told so and the request stays open", async () => {
    const { d, r } = await filed();
    await env.DB.prepare("INSERT INTO commands (id, kind, device_id, state, created_at, created_by) VALUES (?, 'update', ?, 'pending', ?, 'person:o')").bind(`u-${d.id}`, d.id, new Date().toISOString()).run();
    const res = await approve(r.id);
    expect(res.status).toBe(409);
    expect(await res.text()).toContain("busy");
    expect(await read(r.id)).toMatchObject({ state: "open" });
  });

  it("failed keeps the helpmee with the reason, and the owner can try again", async () => {
    const { d, job, r } = await running();
    expect(await status(result(d, r.id, "failed", "a merged PR has this branch"))).toBe(200);
    expect(await read(r.id)).toMatchObject({ state: "failed", note: "a merged PR has this branch" });
    expect(await helpmee(job)).toContain("branch repair");
    expect(await (await approve(r.id)).json()).toMatchObject({ state: "running", note: null });
  });

  it("outdated clears the helpmee and flags devops to ask again", async () => {
    const { d, job, r } = await running();
    expect(await status(result(d, r.id, "outdated", "the branch moved"))).toBe(200);
    const f = await flags(job);
    expect(f.map((x) => x.kind)).toEqual(["devops"]);
    expect(f[0].reason).toContain("the branch moved");
    expect(await status(approve(r.id))).toBe(409);
    expect(await status(ask(d, job))).toBe(200);
  });

  it("declined clears the helpmee and says so in the progress log", async () => {
    const { d, job, r } = await filed();
    expect(await (await decline(r.id)).json()).toMatchObject({ state: "declined" });
    expect(await flags(job)).toEqual([]);
    expect(await progress(job)).toMatch(/declined/);
    expect(await status(approve(r.id))).toBe(409);
    expect(await status(result(d, r.id, "done"))).toBe(409);
  });

  it("a command that timed out reads as failed and can be tried again", async () => {
    const { d, r } = await running();
    await env.DB.prepare("UPDATE commands SET state = 'done', result = NULL WHERE device_id = ?").bind(d.id).run();
    expect(await read(r.id)).toMatchObject({ state: "failed", note: expect.stringContaining("timed out") });
    expect(await status(result(d, r.id, "done"))).toBe(409);
    expect(await status(approve(r.id))).toBe(200);
    expect(await read(r.id)).toMatchObject({ state: "running" });
  });

  it("the asking device reads whether the owner approved, and for which command; another device reads nothing", async () => {
    const { d, r } = await filed();
    const seen = async () => (await (await deviceCall(d, "GET", `/branch-repairs/${r.id}`)).json()) as Repair & { command_id: string | null };
    expect(await seen()).toMatchObject({ state: "open", command_id: null });
    await approve(r.id);
    const c = await claim(d);
    expect(await seen()).toMatchObject({ id: r.id, state: "running", command_id: c.id, tip: TIP, target: TARGET, commits });
    expect(await status(deviceCall(await makeDevice("hub"), "GET", `/branch-repairs/${r.id}`))).toBe(403);
    expect(await read(r.id)).not.toHaveProperty("command_id");
    await env.DB.prepare("UPDATE commands SET state = 'done', result = NULL WHERE id = ?").bind(c.id).run();
    expect(await seen()).toMatchObject({ state: "failed" });
  });

  it("another device reports nothing, and a result is one of three", async () => {
    const { d, r } = await running();
    expect(await status(result(await makeDevice("hub"), r.id, "done"))).toBe(403);
    expect(await status(result(d, r.id, "open"))).toBe(422);
    expect(await read(r.id)).toMatchObject({ state: "running" });
  });

  it("clearing one helpmee sets the next open request's", async () => {
    const { d, job, r } = await filed();
    const second = (await (await ask(d, job, { repo: RELATED, why: "also here" })).json()) as Repair;
    expect(await helpmee(job)).toBe(`branch repair ${REPO}: a wrong commit`);
    await decline(r.id);
    expect(await helpmee(job)).toBe(`branch repair ${RELATED}: also here`);
    await approve(second.id);
    await claim(d);
    await result(d, second.id, "done");
    expect(await helpmee(job)).toBeUndefined();
  });

  it("a cleared connection ask, by the hub or by hand, sets the open request's helpmee", async () => {
    const d = await makeDevice("hub");
    const report = (state: string) => deviceCall(d, "POST", "/connections", { connections: [{ name: "planner-access", kind: "device_credential", state, checked_at: "2026-12-27T10:00:00Z" }] });
    await report("expired");
    const jobs = [await newJob(d), await newJob(d)];
    for (const job of jobs) {
      await deviceCall(d, "POST", `/jobs/${job}/flags`, { kind: "helpmee", reason: "connection planner-access: x" });
      expect(await status(ask(d, job))).toBe(200);
      expect(await helpmee(job)).toBe("connection planner-access: x");
    }
    expect(await status(personCall("POST", `/jobs/${jobs[1]}/flags/helpmee/clear`, {}))).toBe(200);
    expect(await helpmee(jobs[1])).toBe(`branch repair ${REPO}: a wrong commit`);
    await report("connected");
    expect(await helpmee(jobs[0])).toBe(`branch repair ${REPO}: a wrong commit`);
    expect(await status(personCall("POST", `/jobs/${jobs[0]}/flags/helpmee/clear`, {}))).toBe(200);
    expect(await helpmee(jobs[0])).toBeUndefined();
  });

  it("answering the last owner question sets the open request's helpmee", async () => {
    const d = await makeDevice("hub");
    const job = await newJob(d);
    const asked = (await (await deviceCall(d, "POST", `/queue/${job}/ask`, { text: "Which way?", audience: "owner" })).json()) as { questions: { id: string }[] };
    expect(await status(ask(d, job))).toBe(200);
    expect(await helpmee(job)).not.toContain("branch repair");
    expect(await status(personCall("POST", `/questions/${asked.questions[0].id}/answer`, { answer: "left" }))).toBe(200);
    expect(await helpmee(job)).toBe(`branch repair ${REPO}: a wrong commit`);
  });

  it("outdated is in the progress log too, so an active devops flag hides nothing", async () => {
    const { d, job, r } = await running();
    await deviceCall(d, "POST", `/jobs/${job}/flags`, { kind: "devops", reason: "red CI" });
    await result(d, r.id, "outdated", "the branch moved");
    expect((await flags(job)).map((f) => f.reason)).toEqual(["red CI"]);
    expect(await progress(job)).toContain("the branch moved");
  });

  it("a failed request asks again when its helpmee is gone", async () => {
    const { d, job, r } = await running();
    expect(await status(personCall("POST", `/jobs/${job}/flags/helpmee/clear`, {}))).toBe(200);
    expect(await helpmee(job)).toBeUndefined();
    await result(d, r.id, "failed");
    expect(await helpmee(job)).toBe(`branch repair ${REPO}: a wrong commit`);
  });
});
