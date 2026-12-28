import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { accessToken, deviceCall, makeDevice, personCall, type TestDevice } from "./helpers";

const REPO = "milosanokklis-debug/ops-controller";
const RELATED = "milosanokklis-debug/personal-planner";
const sha = (c: string) => c.repeat(40);
const [OBJECT, COMMIT] = [sha("a"), sha("b")];
const TAG = "refs/tags/deleted/ops/x/2026-12-27";
const others = ["refs/heads/other", "refs/pull/7/head"];
const pull = "https://github.com/milosanokklis-debug/personal-planner/pull/7";
const facts = { others, others_total: 2, pull, commit_count: 3, commit_date: "2026-12-27T09:00:00.000Z" };
const request = { kind: "delete", repo: RELATED, ref: TAG, tip: OBJECT, commit: COMMIT, default_branch: "trunk", ...facts, why: "it holds a private text" };
const SHOWN = { ref: TAG, tip: OBJECT, commit: COMMIT };
const BACKUP = { backup_path: "/home/a/.local/state/opsctl/ref-backups/r1.bundle", backup_sha256: "c".repeat(64) };
interface Deletion { id: string; state: string; note: string | null; device_name: string; deleted_at: string | null }

const status = async (r: Promise<Response>) => (await r).status;
async function newJob(d: TestDevice): Promise<string> {
  const j = (await (await personCall("POST", "/jobs", { lane: "hub", repo: REPO, path: ".", title: "t", prompt: "p", idempotency_key: crypto.randomUUID(), flow: "v3" })).json()) as { id: string };
  await env.DB.prepare("UPDATE jobs SET state = 'building', claimed_by = ?, related_repos = ?, lease_expires_at = ? WHERE id = ?")
    .bind(d.id, JSON.stringify([RELATED]), new Date(Date.now() + 600_000).toISOString(), j.id).run();
  return j.id;
}
const ask = (d: TestDevice, job: string, o: Record<string, unknown> = {}) => deviceCall(d, "POST", `/jobs/${job}/branch-repairs`, { ...request, ...o });
async function filed() {
  const d = await makeDevice("hub");
  const job = await newJob(d);
  const res = await ask(d, job);
  expect(res.status, await res.clone().text()).toBe(200);
  return { d, job, r: (await res.json()) as Deletion };
}
const read = async (id: string) => (await (await personCall("GET", `/branch-repairs/${id}`)).json()) as Deletion;
const approve = (id: string, shown: Record<string, unknown> = SHOWN, token?: string) => personCall("POST", `/branch-repairs/${id}/approve`, shown, token);
const claim = (d: TestDevice) => deviceCall(d, "POST", "/commands/claim");
const result = (d: TestDevice, id: string, body: Record<string, unknown>) => deviceCall(d, "POST", `/branch-repairs/${id}/result`, { note: "n", ...body });
const commands = (d: TestDevice) => env.DB.prepare("SELECT COUNT(*) AS n FROM commands WHERE device_id = ?").bind(d.id).first("n");
async function running() {
  const o = await filed();
  expect(await status(approve(o.r.id))).toBe(200);
  const command = (await (await claim(o.d)).json()) as { id: string; kind: string; branch_repair: Record<string, unknown> };
  return { ...o, command };
}
const flags = async (job: string) =>
  (await env.DB.prepare("SELECT kind, reason FROM job_flags WHERE job_id = ? AND cleared_at IS NULL ORDER BY kind").bind(job).all<{ kind: string; reason: string }>()).results;
const progress = async (job: string) =>
  (await env.DB.prepare("SELECT text FROM job_progress WHERE job_id = ? ORDER BY rowid").bind(job).all<{ text: string }>()).results.map((p) => p.text).join("\n");
const timeOut = (d: TestDevice) => env.DB.prepare("UPDATE commands SET state = 'done', result = NULL WHERE device_id = ?").bind(d.id).run();

describe("ref deletions (v3.111)", () => {
  it("a request waits for the owner; his approve gives the asking device the facts; done stores the backup and resumes the job", async () => {
    const { d, job, r } = await filed();
    expect(r).toMatchObject({ kind: "delete", job_id: job, repo: RELATED, ref: TAG, tip: OBJECT, commit: COMMIT, ...facts, why: request.why, state: "open", note: null, backup_path: null, backup_sha256: null, deleted_at: null });
    expect(r.device_name).toBe(await env.DB.prepare("SELECT name FROM devices WHERE id = ?").bind(d.id).first("name"));
    expect(await flags(job)).toEqual([{ kind: "helpmee", reason: `ref deletion ${RELATED} ${TAG}: ${request.why}` }]);

    expect(await (await approve(r.id)).json()).toMatchObject({ state: "running", approval: null });
    const c = (await (await claim(d)).json()) as Record<string, unknown>;
    expect(c).toMatchObject({ kind: "branch_repair", branch_repair: { id: r.id, kind: "delete", repo: RELATED, ref: TAG, tip: OBJECT, commit: COMMIT } });
    expect(c.branch_repair).not.toHaveProperty("target");
    expect(await status(result(d, r.id, { state: "done", ...BACKUP }))).toBe(200);
    expect(await read(r.id)).toMatchObject({ state: "done", ...BACKUP, deleted_at: expect.stringMatching(/^20/), approval: null });
    expect(await flags(job)).toEqual([]);
    expect(await progress(job)).toContain(BACKUP.backup_path);
    expect(await progress(job)).not.toContain("git reset --hard");
    expect(await progress(job)).toContain("rebuild every local branch that holds it");
  });

  it("nobody but the owner approves: not a device, a console, the Concierge or another service token", async () => {
    const { d, job, r } = await filed();
    const path = `/branch-repairs/${r.id}/approve`;
    // Devices, and with them every console and the Concierge, have no such route at all.
    expect(await status(deviceCall(d, "POST", path, SHOWN))).toBe(404);
    for (const p of [`/console/branch-repairs/${r.id}/approve`, `/console/jobs/${job}/branch-repairs/${r.id}/approve`, `/concierge/hub/branch-repairs/${r.id}/approve`])
      expect(await status(deviceCall(d, "POST", p, SHOWN)), p).toBe(404);
    for (const claims of [{ email: "someone@example.edu" }, { common_name: "some-agent.access" }]) {
      const token = await accessToken(claims);
      expect(await status(approve(r.id, SHOWN, token))).toBe(403);
      expect(await status(personCall("POST", `/branch-repairs/${r.id}/decline`, {}, token))).toBe(403);
    }
    // Neither does clearing the flag.
    expect(await status(personCall("POST", `/jobs/${job}/flags/helpmee/clear`, {}))).toBe(200);
    expect([await read(r.id), await commands(d)]).toMatchObject([{ state: "open" }, 0]);
  });

  it("only exactly what the owner was shown can be approved", async () => {
    const { d, r } = await filed();
    for (const o of [{ ref: "refs/heads/x" }, { tip: sha("d") }, { commit: sha("d") }]) expect(await status(approve(r.id, { ...SHOWN, ...o }))).toBe(409);
    for (const b of [{}, { tip: OBJECT, target: COMMIT }, { ref: TAG, tip: OBJECT }]) expect(await status(approve(r.id, b))).toBe(422);
    expect([await read(r.id), await commands(d)]).toMatchObject([{ state: "open" }, 0]);
  });

  it("a second approval or claim starts nothing", async () => {
    const { d, r } = await running();
    expect(await status(approve(r.id))).toBe(409);
    expect(await status(claim(d))).toBe(204);
    await result(d, r.id, { state: "done", ...BACKUP });
    expect(await status(approve(r.id))).toBe(409);
    expect([await status(claim(d)), await commands(d)]).toEqual([204, 1]);
  });

  it("only the asking device claims and reports", async () => {
    const { d, r } = await filed();
    await approve(r.id);
    const other = await makeDevice("hub");
    expect(await status(claim(other))).toBe(204);
    await claim(d);
    expect(await status(result(other, r.id, { state: "done", ...BACKUP }))).toBe(403);
    expect(await read(r.id)).toMatchObject({ state: "running" });
  });

  it("refuses protected, foreign and unclear targets", async () => {
    const d = await makeDevice("hub");
    const job = await newJob(d);
    const bad: Record<string, unknown>[] = [
      ...["main", "master", "Main", "trunk", "*", "a*", "a b", "a..b", "a:b", "a/", "/a", "a//b", ".a", "a/.b", "a.lock", "a@{1}", "a\nb", "a~1", ""].map((b) => ({ ref: `refs/heads/${b}` })),
      ...["refs/tags/v1", "refs/tags/deleted/", "refs/tags/deleted", "refs/pull/7/head", "deleted/x", "main", "HEAD", "refs/heads/" + "x".repeat(300)].map((ref) => ({ ref })),
      { repo: "milosanokklis-debug/ops-hub" }, { tip: "a".repeat(39) }, { commit: "main" }, { default_branch: "" }, { others: "x" }, { others: Array(51).fill("refs/heads/x") },
      { others: [7] }, { others_total: 1 }, { others_total: -1 }, { pull: "javascript:alert(1)" }, { commit_count: 1.5 }, { commit_date: "yesterday" }, { why: "" }, { target: COMMIT }, { kind: "erase" },
    ];
    for (const o of bad) expect(await status(ask(d, job, o)), JSON.stringify(o).slice(0, 80)).toBe(422);
    expect(await flags(job)).toEqual([]);
  });

  it("one request per ref waits; another ref and a branch repair of the same repo ask in turn", async () => {
    const { d, job, r } = await filed();
    expect(await status(ask(d, job))).toBe(409);
    const branch = (await (await ask(d, job, { ref: "refs/heads/ops/x" })).json()) as Deletion;
    expect(await status(deviceCall(d, "POST", `/jobs/${job}/branch-repairs`, { repo: RELATED, tip: OBJECT, target: COMMIT, commits: [{ sha: OBJECT, subject: "s" }], why: "w" }))).toBe(200);
    expect(await status(personCall("POST", `/branch-repairs/${r.id}/decline`, {}))).toBe(200);
    expect((await flags(job)).map((f) => f.reason)).toEqual([`ref deletion ${RELATED} refs/heads/ops/x: ${request.why}`]);
    await personCall("POST", `/branch-repairs/${branch.id}/decline`, {});
    expect((await flags(job)).map((f) => f.reason)).toEqual([`branch repair ${RELATED}: w`]);
  });

  it.each(["failed", "outdated"])("%s stores the reason, spends the approval and hands the job on", async (state) => {
    const { d, job, r } = await running();
    expect(await status(result(d, r.id, { state, note: "the backup check failed" }))).toBe(200);
    expect(await read(r.id)).toMatchObject({ state, note: "the backup check failed", backup_path: null, deleted_at: null });
    const f = await flags(job);
    expect(f.map((x) => x.kind)).toEqual(["devops"]);
    expect(f[0].reason).toContain("the backup check failed");
    expect(await status(approve(r.id))).toBe(409);
    expect(await status(personCall("POST", `/branch-repairs/${r.id}/decline`, {}))).toBe(409);
    expect(await commands(d)).toBe(1);
    expect(await status(ask(d, job))).toBe(200);
  });

  it("done needs a backup with a full path and checksum, and no other result takes one", async () => {
    const { d, r } = await running();
    for (const b of [{ state: "done" }, { state: "done", ...BACKUP, backup_path: "x.bundle" }, { state: "done", ...BACKUP, backup_sha256: "c" }, { state: "failed", ...BACKUP }])
      expect(await status(result(d, r.id, b)), JSON.stringify(b)).toBe(422);
    expect(await read(r.id)).toMatchObject({ state: "running" });
  });

  it("a deletion whose command timed out cannot be approved again, and the device can still say how it ended", async () => {
    const { d, job, r } = await running();
    await timeOut(d);
    expect(await read(r.id)).toMatchObject({ state: "failed", note: expect.stringContaining("timed out") });
    expect(await status(approve(r.id))).toBe(409);
    expect(await commands(d)).toBe(1);
    expect(await status(result(d, r.id, { state: "done", ...BACKUP }))).toBe(200);
    expect(await read(r.id)).toMatchObject({ state: "done", ...BACKUP });
    expect(await flags(job)).toEqual([]);
    expect(await status(result(d, r.id, { state: "done", ...BACKUP }))).toBe(409);
  });

  it("the owner can end a deletion whose device never answered: it reads as failed, not as his no", async () => {
    const { d, job, r } = await running();
    expect(await status(personCall("POST", `/branch-repairs/${r.id}/decline`, {}))).toBe(409);
    await timeOut(d);
    expect(await read(r.id)).toMatchObject({ state: "failed", lost: true });
    expect(await status(personCall("POST", `/branch-repairs/${r.id}/decline`, {}))).toBe(200);
    expect(await read(r.id)).toMatchObject({ state: "failed", lost: false, note: expect.stringContaining("timed out") });
    expect((await flags(job)).map((f) => f.kind)).toEqual(["devops"]);
    // The device comes back: only that the ref is gone, and where the backup is, still counts.
    expect(await status(result(d, r.id, { state: "failed" }))).toBe(409);
    expect(await status(result(d, r.id, { state: "done", ...BACKUP }))).toBe(200);
    expect(await read(r.id)).toMatchObject({ state: "done", ...BACKUP });
    expect(await progress(job)).toContain(BACKUP.backup_path);
  });

  it("a declined deletion changes nothing and says so in the progress log", async () => {
    const { d, job, r } = await filed();
    expect(await (await personCall("POST", `/branch-repairs/${r.id}/decline`, {})).json()).toMatchObject({ state: "declined" });
    expect(await flags(job)).toEqual([]);
    expect(await progress(job)).toMatch(/ref deletion .*declined/);
    expect([await status(approve(r.id)), await commands(d)]).toEqual([409, 0]);
  });
});
