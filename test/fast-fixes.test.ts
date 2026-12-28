import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { deviceCall, makeDevice, personCall, type TestDevice } from "./helpers";
import { newProject, sec } from "./project-helpers";

interface FastFix {
  id: string; project_id: string; job_id: string; lane: string; repo: string; reason: string; fast_pr: string; fast_sha: string; permanent_pr: string | null; permanent_sha: string | null;
  undo_pr: string | null; undo_sha: string | null; undo_reason: string | null; state: string; starter: string; started_by: string;
  created_at: string; updated_at: string; merged_at: string | null; permanent_at: string | null; undo_at: string | null; ended_at: string | null;
}
const sha = (c: string) => c.repeat(40);
let work: TestDevice;
let hub: TestDevice;
let n = 0;

beforeAll(async () => {
  work = await makeDevice("work");
  hub = await makeDevice("hub");
});

const refusal = async (r: Response) => [r.status, ((await r.json()) as { error: string }).error];
const pr = (repo = "o/main") => `https://github.com/${repo}/pull/${++n}`;

/** An active project and one of its jobs. */
async function project(mode = "managed", state = "active") {
  const p = await newProject({ mode, goal: "Ship it" });
  await env.DB.prepare("UPDATE projects SET state = ? WHERE id = ?").bind(state, p.id).run();
  return { id: p.id, job: p.jobs[0].id };
}
const body = (job_id: string, extra: Record<string, unknown> = {}) => ({ job_id, repo: "o/main", reason: "CI is stuck on a moved url", fast_pr: pr(), fast_sha: sha("a"), starter: "devops", ...extra });
const post = (b: Record<string, unknown>, d = work) => deviceCall(d, "POST", "/fast-fixes", b);
const set = (id: string, b: Record<string, unknown>, d = work) => deviceCall(d, "POST", `/fast-fixes/${id}`, b);
async function opened(extra: Record<string, unknown> = {}) {
  const p = await project();
  const r = await post(body(p.job, extra));
  expect(r.status).toBe(201);
  return { p, f: (await r.json()) as FastFix };
}
const step = async (id: string, b: Record<string, unknown>) => {
  const r = await set(id, b);
  expect(r.status).toBe(200);
  return (await r.json()) as FastFix;
};
const read = async (path: string) => ((await (await personCall("GET", path)).json()) as { fast_fixes: FastFix[] }).fast_fixes;
const changes = async (id: string) => ((await (await deviceCall(work, "GET", `/projects/${id}`)).json()) as { changes: { seq: number; text: string }[] }).changes;

describe("fast fixes (contract v3.115)", () => {
  it("goes open, merged, closed and keeps the reason, both PRs and who started it", async () => {
    const { p, f } = await opened();
    expect(f).toMatchObject({ project_id: p.id, job_id: p.job, lane: "work", repo: "o/main", reason: "CI is stuck on a moved url", fast_sha: sha("a"), state: "open", starter: "devops", started_by: `device:${work.id}`, merged_at: null, permanent_pr: null, undo_pr: null, ended_at: null });
    const merged = await step(f.id, { state: "merged" });
    expect([merged.state, merged.merged_at === null, merged.ended_at]).toEqual(["merged", false, null]);
    const permanent = pr();
    expect(await step(f.id, { permanent_pr: permanent, permanent_sha: sha("b") })).toMatchObject({ state: "merged", permanent_pr: permanent, permanent_sha: sha("b") });
    const closed = await step(f.id, { state: "closed" });
    expect(closed).toMatchObject({ state: "closed", reason: f.reason, fast_pr: f.fast_pr, permanent_pr: permanent, starter: "devops" });
    expect(closed.ended_at).not.toBeNull();
    expect(await read(`/projects/${p.id}`)).toEqual([closed]);
    expect(await read(`/boards/${p.id}`)).toEqual([closed]);
  });

  it("an undo keeps its PR and its reason", async () => {
    const { f } = await opened({ starter: "pm" });
    await step(f.id, { state: "merged" });
    const undo = pr();
    await step(f.id, { undo_pr: undo, undo_sha: sha("c"), undo_reason: "it broke the build" });
    expect(await step(f.id, { state: "undone" })).toMatchObject({ state: "undone", starter: "pm", undo_pr: undo, undo_sha: sha("c"), undo_reason: "it broke the build" });
  });

  it("every write is a project change, a replay writes nothing", async () => {
    const { p, f } = await opened();
    const before = await changes(p.id);
    expect(before.at(-1)!.text).toContain(`fast fix ${f.id.slice(0, 8)}`);
    const again = await post(body(p.job, { fast_pr: f.fast_pr, reason: "other" }));
    expect([again.status, ((await again.json()) as FastFix).id]).toEqual([200, f.id]);
    await step(f.id, { state: "open" });
    expect(await changes(p.id)).toHaveLength(before.length);
    await step(f.id, { state: "merged" });
    expect((await changes(p.id)).length).toBe(before.length + 1);
  });

  it("a new head of an open fast PR is recorded, one of a merged fast PR is refused", async () => {
    const { f } = await opened();
    expect((await step(f.id, { fast_sha: sha("d") })).fast_sha).toBe(sha("d"));
    await step(f.id, { state: "merged" });
    expect(await refusal(await set(f.id, { fast_sha: sha("e") }))).toEqual([409, "bad_state"]);
  });

  it("a linked permanent PR has no sha and can be replaced until the record ends", async () => {
    const { f } = await opened();
    await step(f.id, { state: "merged" });
    await step(f.id, { permanent_pr: pr(), permanent_sha: sha("b") });
    expect(await step(f.id, { permanent_pr: pr() })).toMatchObject({ permanent_sha: null });
    await step(f.id, { state: "closed" });
    expect(await refusal(await set(f.id, { permanent_pr: pr() }))).toEqual([409, "bad_state"]);
  });

  it("refuses a step that is out of order", async () => {
    const { f } = await opened();
    for (const b of [{ state: "closed" }, { state: "undone" }, { permanent_pr: pr() }, { undo_pr: pr(), undo_sha: sha("c"), undo_reason: "x" }])
      expect(await refusal(await set(f.id, b))).toEqual([409, "bad_state"]);
    await step(f.id, { state: "merged" });
    for (const state of ["closed", "undone", "open", "dropped"]) expect(await refusal(await set(f.id, { state }))).toEqual([409, "bad_state"]);
    const dropped = (await opened()).f;
    expect((await step(dropped.id, { state: "dropped" })).ended_at).not.toBeNull();
    expect(await refusal(await set(dropped.id, { state: "merged" }))).toEqual([409, "bad_state"]);
  });

  it("a permanent PR is refused once an undo runs", async () => {
    const { f } = await opened();
    await step(f.id, { state: "merged" });
    await step(f.id, { undo_pr: pr(), undo_sha: sha("c"), undo_reason: "it broke the build" });
    expect(await refusal(await set(f.id, { permanent_pr: pr() }))).toEqual([409, "bad_state"]);
  });

  it("what GitHub did is recorded after the project stopped, new PRs are not", async () => {
    const { p, f } = await opened();
    await step(f.id, { state: "merged" });
    await step(f.id, { permanent_pr: pr() });
    await env.DB.prepare("UPDATE projects SET state = 'done' WHERE id = ?").bind(p.id).run();
    expect(await refusal(await set(f.id, { permanent_pr: pr() }))).toEqual([409, "bad_state"]);
    expect((await step(f.id, { state: "closed" })).state).toBe("closed");
  });

  it("refuses a classic or inactive project, a job outside a project, another lane and a repo or PR outside the project", async () => {
    expect(await refusal(await post(body((await project("classic")).job)))).toEqual([409, "bad_state"]);
    expect(await refusal(await post(body((await project("managed", "paused")).job)))).toEqual([409, "bad_state"]);
    const p = await project();
    expect(await refusal(await post(body(p.job), hub))).toEqual([403, "wrong_lane"]);
    expect(await refusal(await post(body(p.job, { repo: "o/else", fast_pr: pr("o/else") })))).toEqual([422, "bad_body"]);
    expect(await refusal(await post(body(p.job, { fast_pr: pr("o/else") })))).toEqual([422, "bad_body"]);
    expect(await refusal(await post(body("nope")))).toEqual([404, "not_found"]);
    const f = (await (await post(body(p.job))).json()) as FastFix;
    expect(await refusal(await set(f.id, { state: "merged" }, hub))).toEqual([403, "wrong_lane"]);
    await step(f.id, { state: "merged" });
    expect(await refusal(await set(f.id, { permanent_pr: pr("o/else") }))).toEqual([422, "bad_body"]);
    expect((await set("nope", { state: "merged" })).status).toBe(404);
    expect(await refusal(await personCall("POST", "/fast-fixes", body(p.job)))).toEqual([404, "not_found"]);
  });

  it("a repo of one of the project's sections counts as the project's", async () => {
    const p = await project();
    await personCall("PUT", `/projects/${p.id}/sections`, { sections: [sec("a", [], { repo: "o/third" })] });
    expect((await post(body(p.job, { repo: "O/Third", fast_pr: pr("o/third") }))).status).toBe(201);
  });

  it("refuses a bad body", async () => {
    const p = await project();
    for (const extra of [{ reason: "" }, { fast_sha: "abc" }, { fast_pr: "https://example.edu/1" }, { starter: "owner" }, { more: 1 }])
      expect(await refusal(await post(body(p.job, extra)))).toEqual([422, "bad_body"]);
    const f = (await (await post(body(p.job))).json()) as FastFix;
    for (const b of [{}, { state: "nope" }, { state: "merged", fast_sha: sha("b") }, { permanent_sha: sha("b") }, { undo_pr: pr() }, { undo_pr: pr(), undo_sha: sha("c") }])
      expect(await refusal(await set(f.id, b))).toEqual([422, "bad_body"]);
  });

  it("lists every open record and the newest 20 ended ones; a classic project lists none", async () => {
    const p = await project();
    const at = (i: number) => new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString();
    await env.DB.batch(Array.from({ length: 30 }, (_, i) => env.DB.prepare(
      `INSERT INTO fast_fixes (id, project_id, job_id, lane, repo, reason, fast_pr, fast_sha, state, starter, started_by, created_at, updated_at, ended_at)
       VALUES (?1, ?2, ?3, 'work', 'o/main', 'w', ?4, 'a', ?5, 'devops', 'device:d', ?6, ?6, ?7)`,
    ).bind(`${p.id}-${i}`, p.id, p.job, pr(), i < 5 ? "open" : "dropped", at(i), i < 5 ? null : at(i))));
    const ids = (await read(`/boards/${p.id}`)).map((f) => Number(f.id.split("-").at(-1)));
    expect(ids).toEqual([0, 1, 2, 3, 4, ...Array.from({ length: 20 }, (_, i) => 29 - i)]);
    expect((await read(`/projects/${p.id}`)).length).toBe(25);
    const classic = await newProject();
    expect(await read(`/projects/${classic.id}`)).toEqual([]);
    expect(await read(`/boards/${classic.id}`)).toEqual([]);
    expect(await read("/boards/general-work")).toEqual([]);
  });
});
