import { env } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import { call, deviceCall, deviceReq, makeDevice, personCall } from "./helpers";
import { tick } from "./loop-helpers";
import { body, newProject, sec, type Project } from "./project-helpers";
import { consoleCall, resetConsoles } from "./console-helpers";
import { loadSections, sectionsQuery } from "../src/projects";

interface Job { id: string; state: string; drive: string; project_id: string; project_role: string; repo: string; related_repos: string[]; title: string; prompt: string }

const errorOf = async (r: Response) => ((await r.json()) as { error: string }).error;
const getProject = async (id: string) => (await (await personCall("GET", `/projects/${id}`)).json()) as Project;

describe("v3.27 project create, list and get", () => {
  it("step 2: POST /projects is idempotent, starts in plan drive with one PLAN planning job", async () => {
    const b = body();
    const r1 = await personCall("POST", "/projects", b);
    expect(r1.status).toBe(201);
    const p1 = (await r1.json()) as Project;
    const r2 = await personCall("POST", "/projects", b);
    expect(r2.status).toBe(200);
    expect(((await r2.json()) as Project).id).toBe(p1.id);
    expect(p1).toMatchObject({ lane: "work", drive: "plan", state: "planning", doc: "", doc_version: 0, repos: ["o/main", "o/side"] });

    const p = await getProject(p1.id);
    expect(p.jobs).toHaveLength(1);
    expect(p.jobs[0]).toMatchObject({ state: "qualifying", project_role: "plan" });
    const job = (await (await personCall("GET", `/jobs/${p.jobs[0].id}`)).json()) as Job;
    expect(job).toMatchObject({ drive: "plan", project_id: p1.id, project_role: "plan", repo: "o/main", related_repos: ["o/side"], title: `Plan project: ${b.title}` });
    expect(job.prompt).toContain(`Project: ${p1.id}`);
    expect(p.changes).toEqual([expect.objectContaining({ kind: "plan", text: "project created" })]);
  });

  it("step 2: a body with drive, an unknown key or a bad repos is 422", async () => {
    for (const bad of [body({ drive: "auto" }), body({ drive: "plan" }), body({ nope: 1 }), body({ repos: "o/r" })])
      expect(await errorOf(await personCall("POST", "/projects", bad))).toBe("bad_body");
  });

  it("step 2: lane scoping: a device of the other lane is refused; the list is scoped", async () => {
    const w = await makeDevice("work");
    const p = await makeDevice("personal");
    const created = await deviceCall(w, "POST", "/projects", body());
    expect(created.status).toBe(201);
    const { id } = (await created.json()) as Project;
    expect((await deviceCall(p, "POST", "/projects", body())).status).toBe(403);
    expect((await deviceCall(w, "GET", `/projects/${id}`)).status).toBe(200);
    expect([403, 404]).toContain((await deviceCall(p, "GET", `/projects/${id}`)).status);
    expect((await personCall("GET", `/projects/${crypto.randomUUID()}`)).status).toBe(404);
    const plist = (await (await deviceCall(p, "GET", "/projects")).json()) as { id: string }[];
    expect(plist.map((x) => x.id)).not.toContain(id);
    const all = (await (await personCall("GET", "/projects?lane=work&state=planning")).json()) as { id: string; sections: Record<string, number> }[];
    const mine = all.find((x) => x.id === id);
    expect(mine).toMatchObject({ state: "planning", drive: "plan", doc_version: 0 });
    expect(mine!.sections).toEqual({ total: 0, done: 0, active: 0, failed: 0, blocked: 0, ready: 0, skipped: 0 });
  });
});

const putSections = (id: string, sections: unknown[]) => personCall("PUT", `/projects/${id}/sections`, { sections });

describe("v3.27 project doc and sections", () => {
  it("step 3: PUT doc bumps doc_version; a stale base_version is 409 version_conflict and changes nothing", async () => {
    const p = await newProject();
    const r1 = await personCall("PUT", `/projects/${p.id}/doc`, { doc: "# Doc v1", base_version: 0, note: "first draft" });
    expect(r1.status).toBe(200);
    expect(await r1.json()).toMatchObject({ doc: "# Doc v1", doc_version: 1 });
    const r2 = await personCall("PUT", `/projects/${p.id}/doc`, { doc: "# Other", base_version: 0 });
    expect(r2.status).toBe(409);
    expect(await errorOf(r2)).toBe("version_conflict");
    const got = await getProject(p.id);
    expect(got).toMatchObject({ doc: "# Doc v1", doc_version: 1 });
    expect(got.changes.at(-1)).toMatchObject({ kind: "doc", text: "first draft" });
    expect(await errorOf(await personCall("PUT", `/projects/${p.id}/doc`, { doc: "x", base_version: 1, extra: 1 }))).toBe("bad_body");
  });

  it("step 3: sections get derived states; a cycle, an unknown dependency, a duplicate key or over 50 sections is 422", async () => {
    const p = await newProject();
    const ok = await putSections(p.id, [sec("a"), sec("b", ["a"]), sec("c", ["b"])]);
    expect(ok.status).toBe(200);
    const got = await getProject(p.id);
    expect(got.sections.map((s) => [s.key, s.state])).toEqual([["a", "ready"], ["b", "blocked"], ["c", "blocked"]]);
    expect(got.changes.at(-1)).toMatchObject({ kind: "plan", text: "sections set (3)" });
    const many = Array.from({ length: 51 }, (_, i) => sec(`s${i}`));
    for (const bad of [
      [sec("a"), sec("b", ["c"]), sec("c", ["b"])],
      [sec("a", ["a"])],
      [sec("a"), sec("b", ["zz"])],
      [sec("a"), sec("a")],
      [sec("Bad_Key")],
      many,
    ]) {
      const r = await putSections(p.id, bad);
      expect(r.status, JSON.stringify(bad).slice(0, 80)).toBe(422);
    }
    expect((await getProject(p.id)).sections.map((s) => s.key)).toEqual(["a", "b", "c"]);
  });

  it("step 3: a started section must stay in the plan and keep its repo and dependencies", async () => {
    const p = await newProject();
    await putSections(p.id, [sec("a"), sec("b", ["a"])]);
    await env.DB.prepare("UPDATE project_sections SET tries = 1 WHERE project_id = ? AND key = 'a'").bind(p.id).run();
    expect(await errorOf(await putSections(p.id, [sec("b")]))).toBe("bad_state");
    expect(await errorOf(await putSections(p.id, [sec("a", [], { repo: "o/other" }), sec("b", ["a"])]))).toBe("bad_state");
    const r = await putSections(p.id, [sec("b"), sec("a", [], { title: "New title" })]);
    expect(r.status).toBe(200);
    const got = await getProject(p.id);
    expect(got.sections.map((s) => s.key)).toEqual(["b", "a"]);
    expect(got.sections[1]).toMatchObject({ title: "New title" });
  });
});

const post = (id: string, path: string, b: unknown) => personCall("POST", `/projects/${id}${path}`, b);
const setJobState = (id: string, state: string, note: string | null = null) => env.DB.prepare("UPDATE jobs SET state = ?, note = ? WHERE id = ?").bind(state, note, id).run();
/** Links a fresh job of the given state to a section, as the tick would. */
async function startSection(pid: string, key: string, state: string, note: string | null = null) {
  const jid = crypto.randomUUID();
  await env.DB.prepare(
    `INSERT INTO jobs (id, lane, repo, path, title, prompt, idempotency_key, state, attempts, created_at, updated_at, flow, project_id, section_key, project_role, note)
     VALUES (?, 'work', 'o/main', '.', 't', 'p', ?, ?, 0, '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z', 'v3', ?, ?, 'section', ?)`,
  ).bind(jid, `k-${jid}`, state, pid, key, note).run();
  await env.DB.prepare("UPDATE project_sections SET job_id = ?, tries = tries + 1 WHERE project_id = ? AND key = ?").bind(jid, pid, key).run();
  return jid;
}

describe("v3.27 project state, drive, retry, skip, manual jobs and changes", () => {
  it("step 4: going active needs a section; only a person starts it, a device may pause and resume", async () => {
    const w = await makeDevice("work");
    const p = await newProject();
    const byDevice = (state: string) => deviceCall(w, "POST", `/projects/${p.id}/state`, { state });
    expect(await errorOf(await post(p.id, "/state", { state: "active" }))).toBe("bad_state");
    await putSections(p.id, [sec("a")]);
    expect((await byDevice("active")).status).toBe(403);
    expect((await getProject(p.id)).state).toBe("planning");
    expect((await post(p.id, "/state", { state: "active" })).status).toBe(200);
    expect((await byDevice("paused")).status).toBe(200);
    expect(await (await byDevice("active")).json()).toMatchObject({ state: "active", drive: "auto" });
    expect((await byDevice("paused")).status).toBe(200);
    expect((await deviceCall(w, "POST", `/projects/${p.id}/state`, { state: "archived" })).status).toBe(403);
    expect((await deviceCall(w, "POST", `/projects/${p.id}/state`, { state: "done" })).status).toBe(403);
    expect((await post(p.id, "/state", { state: "archived" })).status).toBe(200);
    expect((await getProject(p.id)).changes.filter((c) => c.kind === "scope")).toHaveLength(5);
  });

  it("AUTO from Start: a start and a resume set AUTO in the same write, back to planning sets PLAN", async () => {
    const p = await newProject();
    await putSections(p.id, [sec("a")]);
    const move = async (state: string) => (await (await post(p.id, "/state", { state })).json()) as Project;
    expect(p.drive).toBe("plan");
    expect(await move("active")).toMatchObject({ state: "active", drive: "auto" });
    expect(await move("paused")).toMatchObject({ state: "paused", drive: "auto" });
    expect(await move("active")).toMatchObject({ state: "active", drive: "auto" });
    expect(await move("planning")).toMatchObject({ state: "planning", drive: "plan" });
    expect(await move("active")).toMatchObject({ state: "active", drive: "auto" });
  });

  it("AUTO from Start: a resume sets AUTO on a project still in PLAN, and a device cannot start one that way", async () => {
    const w = await makeDevice("work");
    const p = await newProject();
    await putSections(p.id, [sec("a")]);
    expect((await post(p.id, "/state", { state: "paused" })).status).toBe(200);
    expect((await deviceCall(w, "POST", `/projects/${p.id}/state`, { state: "active" })).status).toBe(403);
    expect(await getProject(p.id)).toMatchObject({ state: "paused", drive: "plan" });
    expect(await (await post(p.id, "/state", { state: "active" })).json()).toMatchObject({ state: "active", drive: "auto" });
  });

  it("v3.30: a person starting the project closes its plan job as done (not cancelled), lease cleared", async () => {
    const p = await newProject();
    await putSections(p.id, [sec("a")]);
    const plan = p.jobs.find((j) => j.project_role === "plan")!;
    await env.DB.prepare("UPDATE jobs SET claimed_by = 'dev-x', lease_expires_at = '2099-01-01T00:00:00.000Z' WHERE id = ?").bind(plan.id).run();
    const r = await post(p.id, "/state", { state: "active" });
    expect(r.status).toBe(200);
    expect(((await r.json()) as Project).state).toBe("active");
    const job = (await (await personCall("GET", `/jobs/${plan.id}`)).json()) as Job & { note: string; lease_expires_at: string | null };
    expect(job).toMatchObject({ state: "done", note: "project started", lease_expires_at: null });
    const row = await env.DB.prepare("SELECT claimed_by FROM jobs WHERE id = ?").bind(plan.id).first<{ claimed_by: string | null }>();
    expect(row!.claimed_by).toBeNull();
  });

  it("step 4: only a person changes the drive", async () => {
    const w = await makeDevice("work");
    const p = await newProject();
    expect((await deviceCall(w, "POST", `/projects/${p.id}/drive`, { drive: "auto" })).status).toBe(403);
    const r = await post(p.id, "/drive", { drive: "auto" });
    expect(r.status).toBe(200);
    expect(((await r.json()) as Project).drive).toBe("auto");
    expect(await errorOf(await post(p.id, "/drive", { drive: "fast" }))).toBe("bad_body");
    expect((await getProject(p.id)).changes.at(-1)).toMatchObject({ kind: "scope" });
  });

  it("step 4: manual jobs run side by side as change jobs, each logged; archived refuses them", async () => {
    const p = await newProject();
    await putSections(p.id, [sec("a")]);
    await post(p.id, "/state", { state: "active" });
    const r1 = await post(p.id, "/jobs", { title: "Fix 1", prompt: "fix it", idempotency_key: `m1-${p.id}` });
    const r2 = await post(p.id, "/jobs", { title: "Fix 2", prompt: "fix more", idempotency_key: `m2-${p.id}`, drive: "auto", repo: "o/side" });
    expect([r1.status, r2.status]).toEqual([201, 201]);
    const again = await post(p.id, "/jobs", { title: "Fix 1", prompt: "fix it", idempotency_key: `m1-${p.id}` });
    expect(again.status).toBe(200);
    const j1 = (await r1.json()) as Job;
    const j2 = (await r2.json()) as Job;
    expect(j1).toMatchObject({ state: "qualifying", project_role: "change", project_id: p.id, drive: "auto", repo: "o/main" });
    expect(j2).toMatchObject({ state: "qualifying", project_role: "change", drive: "auto", repo: "o/side" });
    const plan = await post(p.id, "/jobs", { title: "Fix 4", prompt: "p", idempotency_key: `m4-${p.id}`, drive: "plan" });
    expect(plan.status).toBe(422);
    expect(((await plan.json()) as { detail: string }).detail).toContain("always runs in AUTO");
    const got = await getProject(p.id);
    expect(got.jobs.filter((j) => j.project_role === "change" && j.state === "qualifying")).toHaveLength(2);
    expect(got.changes.filter((c) => c.kind === "job")).toHaveLength(2);
    await post(p.id, "/state", { state: "archived" });
    expect(await errorOf(await post(p.id, "/jobs", { title: "Fix 3", prompt: "p", idempotency_key: `m3-${p.id}` }))).toBe("bad_state");
  });

  it("step 4: retry a failed section, skip a ready or blocked one; other states are 409", async () => {
    const p = await newProject();
    await putSections(p.id, [sec("a"), sec("b", ["a"]), sec("c")]);
    const ja = await startSection(p.id, "a", "building");
    expect(await errorOf(await post(p.id, "/sections/a/retry", {}))).toBe("bad_state");
    expect(await errorOf(await post(p.id, "/sections/a/skip", {}))).toBe("bad_state");
    await setJobState(ja, "failed", "cancelled");
    const r = await post(p.id, "/sections/a/retry", {});
    expect(r.status).toBe(200);
    const got = await getProject(p.id);
    expect(got.sections[0]).toMatchObject({ key: "a", state: "ready", job: null });
    expect(got.jobs.map((j) => j.id)).toContain(ja);
    expect((await post(p.id, "/sections/b/skip", {})).status).toBe(200);
    expect((await getProject(p.id)).sections.map((s) => s.state)).toEqual(["ready", "skipped", "ready"]);
    expect((await post(p.id, "/sections/zz/skip", {})).status).toBe(404);
  });

  it("step 4: POST changes appends a note; a bad kind is 422", async () => {
    const p = await newProject();
    const r = await post(p.id, "/changes", { kind: "job", text: "Builder merged PR 12", job_id: "j-1", section_key: "a" });
    expect(r.status).toBe(201);
    expect((await getProject(p.id)).changes.at(-1)).toMatchObject({ kind: "job", text: "Builder merged PR 12", job_id: "j-1", section_key: "a" });
    expect(await errorOf(await post(p.id, "/changes", { kind: "doc", text: "x" }))).toBe("bad_body");
  });
});

describe("v3.27 usage cap setting and counted project usage", () => {
  it("step 6: project_usage_cap_pct defaults to 50, a person sets 0..100", async () => {
    expect(((await (await personCall("GET", "/settings")).json()) as { project_usage_cap_pct: number }).project_usage_cap_pct).toBe(50);
    expect((await personCall("PUT", "/settings", { project_usage_cap_pct: 30 })).status).toBe(200);
    expect(((await (await personCall("GET", "/settings")).json()) as { project_usage_cap_pct: number }).project_usage_cap_pct).toBe(30);
    expect((await personCall("PUT", "/settings", { project_usage_cap_pct: 0 })).status).toBe(200);
    for (const bad of [101, -1, 2.5, "50"]) expect((await personCall("PUT", "/settings", { project_usage_cap_pct: bad })).status, String(bad)).toBe(422);
    await personCall("PUT", "/settings", { project_usage_cap_pct: 50 });
  });

  it("v3.31 step 1: project_usage_cap_pct_work is the work lane's cap, default 50, a person sets 0..100", async () => {
    type S = { project_usage_cap_pct_work: number };
    expect(((await (await personCall("GET", "/settings")).json()) as S).project_usage_cap_pct_work).toBe(50);
    expect((await personCall("PUT", "/settings", { project_usage_cap_pct_work: 30 })).status).toBe(200);
    expect(((await (await personCall("GET", "/settings")).json()) as S).project_usage_cap_pct_work).toBe(30);
    for (const bad of [101, -1, 2.5, "50"]) expect((await personCall("PUT", "/settings", { project_usage_cap_pct_work: bad })).status, String(bad)).toBe(422);
    const w = await makeDevice("work");
    expect(((await (await deviceCall(w, "GET", "/settings")).json()) as S).project_usage_cap_pct_work).toBe(30);
    expect((await deviceCall(w, "PUT", "/settings", { project_usage_cap_pct_work: 10 })).status).toBe(404);
    await personCall("PUT", "/settings", { project_usage_cap_pct_work: 50 });
  });

  it("step 6: usage counts plan and section jobs; change jobs show in usage_manual only", async () => {
    const d = await makeDevice("work");
    const p = await newProject();
    await putSections(p.id, [sec("a")]);
    const section = await startSection(p.id, "a", "building");
    const change = (await (await post(p.id, "/jobs", { title: "Fix", prompt: "p", idempotency_key: `u-${p.id}` })).json()) as Job;
    const run = (job: string, cost: number, n: number) => env.DB.prepare(
      `INSERT INTO agent_runs (device_id, lane, run_key, role, job_id, started_at, input_tokens, output_tokens, cost_usd, updated_at)
       VALUES (?, 'work', ?, 'builder', ?, '2026-12-01T00:00:00.000Z', ?, ?, ?, '2026-12-01T00:00:00.000Z')`,
    ).bind(d.id, crypto.randomUUID(), job, n, n * 2, cost).run();
    await run(section, 1.5, 10);
    await run(section, 2, 20);
    await run(change.id, 4, 100);
    const got = await getProject(p.id);
    expect(got.usage).toEqual({ runs: 2, cost_usd: 3.5, input_tokens: 30, output_tokens: 60 });
    expect(got.usage_manual).toEqual({ runs: 1, cost_usd: 4, input_tokens: 100, output_tokens: 200 });
    const empty = await getProject((await newProject()).id);
    expect(empty.usage).toEqual({ runs: 0, cost_usd: 0, input_tokens: 0, output_tokens: 0 });
  });
});

describe("v3.31 claim with exclude_projects", () => {
  let n = 0;
  /** An old (oldest-first) work-lane v3 job of `state` with `role`, claimable by a builder or Qualifier. */
  async function oldJob(pid: string, state: string, role: string | null) {
    const id = crypto.randomUUID();
    const at = `2000-01-01T00:00:${String(++n).padStart(2, "0")}.000Z`;
    await env.DB.prepare(
      `INSERT INTO jobs (id, lane, repo, path, title, prompt, idempotency_key, state, attempts, created_at, updated_at, flow, project_id, project_role, agent, tier, mode, branch)
       VALUES (?, 'work', 'o/main', '.', 't', 'p', ?, ?, 0, ?, ?, 'v3', ?, ?, 'ops-builder', 'opus', 'light', ?)`,
    ).bind(id, `x-${id}`, state, at, at, role ? pid : null, role, `b-${id}`).run();
    return id;
  }
  const claim = async (d: Awaited<ReturnType<typeof makeDevice>>, b: unknown) => {
    const r = await deviceCall(d, "POST", "/queue/claim", b);
    return r.status === 200 ? ((await r.json()) as Job).id : r.status;
  };

  it("v3.31 step 2: approved: skips section jobs with the flag, still claims change jobs; a non-boolean flag is 422", async () => {
    const w = await makeDevice("work");
    const p = await newProject();
    const section = await oldJob(p.id, "approved", "section");
    const plain = await oldJob(p.id, "approved", null);
    const change = await oldJob(p.id, "approved", "change");
    expect(await claim(w, { stage: "approved", exclude_projects: "yes" })).toBe(422);
    expect(await claim(w, { stage: "approved", exclude_projects: true })).toBe(plain);
    expect(await claim(w, { stage: "approved", exclude_projects: true })).toBe(change);
    expect(await claim(w, { stage: "approved" })).toBe(section);
  });

  it("v3.31 step 2: qualifying: skips plan jobs with the flag", async () => {
    const w = await makeDevice("work");
    const p = await newProject();
    const plan = await oldJob(p.id, "qualifying", "plan");
    const plain = await oldJob(p.id, "qualifying", null);
    expect(await claim(w, { stage: "qualifying", exclude_projects: true })).toBe(plain);
    expect(await claim(w, { stage: "qualifying", exclude_projects: false })).toBe(plan);
  });
});

describe("v3.34 change_seq on GET /projects rows", () => {
  const listRow = async (id: string) =>
    ((await (await personCall("GET", "/projects?lane=work")).json()) as { id: string; change_seq: number }[]).find((x) => x.id === id)!;

  it("AC-3.1 a logged change raises change_seq; with no write it stays the same", async () => {
    const p = await newProject();
    const first = await listRow(p.id);
    expect(first.change_seq).toBeGreaterThan(0);
    expect((await listRow(p.id)).change_seq).toBe(first.change_seq);
    expect((await personCall("PUT", `/projects/${p.id}/sections`, { sections: [sec("a")] })).status).toBe(200);
    const after = await listRow(p.id);
    expect(after.change_seq).toBeGreaterThan(first.change_seq);
    const max = await env.DB.prepare("SELECT MAX(seq) AS m FROM project_changes WHERE project_id = ?").bind(p.id).first<{ m: number }>();
    expect(after.change_seq).toBe(max!.m);
  });
});

describe("v3.37 estimate and remaining on GET /projects rows", () => {
  type Row = { id: string; estimate: unknown; remaining: { open_jobs: number; sized_jobs: number; min_minutes: number; max_minutes: number } };
  const listRow = async (id: string) => ((await (await personCall("GET", "/projects?lane=work")).json()) as Row[]).find((x) => x.id === id)!;
  const setEstimate = (id: string, e: unknown) => env.DB.prepare("UPDATE jobs SET estimate = ? WHERE id = ?").bind(JSON.stringify(e), id).run();
  const est = (min?: number, max?: number) => ({ bucket: "M", reason: "like x", basis_job_ids: [], low_confidence: false, ...(min ? { min_minutes: min, max_minutes: max } : {}) });

  it("AC-1.1 the row has the plan estimate and the sum over open jobs only", async () => {
    const p = await newProject();
    const plan = { ...est(120, 240), bucket: "L" };
    await putSections(p.id, [sec("a"), sec("b"), sec("c"), sec("d")]);
    await setEstimate(p.jobs[0].id, plan);
    await setJobState(p.jobs[0].id, "done");
    await setEstimate(await startSection(p.id, "a", "building"), est(20, 40));
    await setEstimate(await startSection(p.id, "b", "approved"), est());
    await setEstimate(await startSection(p.id, "c", "done"), est(100, 200));
    await setEstimate(await startSection(p.id, "d", "failed", "cancelled by owner"), est(100, 200));
    const row = await listRow(p.id);
    expect(row.estimate).toEqual(plan);
    expect(row.remaining).toEqual({ open_jobs: 2, sized_jobs: 1, min_minutes: 20, max_minutes: 40 });
  });

  it("AC-1.3 an open planning job is not counted: its estimate stands for the whole project", async () => {
    const p = await newProject();
    await setEstimate(p.jobs[0].id, est(120, 240));
    const row = await listRow(p.id);
    expect(row.estimate).toEqual(est(120, 240));
    expect(row.remaining).toEqual({ open_jobs: 0, sized_jobs: 0, min_minutes: 0, max_minutes: 0 });
  });

  it("AC-1.2 a project with no open jobs has a zero remaining and a null estimate", async () => {
    const p = await newProject();
    await setJobState(p.jobs[0].id, "done");
    const row = await listRow(p.id);
    expect(row.estimate).toBeNull();
    expect(row.remaining).toEqual({ open_jobs: 0, sized_jobs: 0, min_minutes: 0, max_minutes: 0 });
  });
});

describe("v3.39 POST /projects/:id/sections/start", () => {
  const start = (id: string, b: unknown) => personCall("POST", `/projects/${id}/sections/start`, b);
  const planned = async (sections: unknown[]) => {
    const p = await newProject();
    expect((await personCall("PUT", `/projects/${p.id}/sections`, { sections })).status).toBe(200);
    return p;
  };
  const sectionJobs = (p: Project) => p.jobs.filter((j) => j.project_role === "section");

  it("step 2: a planning project marks the sections; they start together once it goes active", async () => {
    const p = await planned([sec("a"), sec("b"), sec("c")]);
    const r = await start(p.id, { keys: ["b", "c"] });
    expect(r.status).toBe(200);
    const got = (await r.json()) as Project;
    expect(got.sections.map((s) => s.start_requested_at !== null)).toEqual([false, true, true]);
    expect(sectionJobs(got)).toHaveLength(0);
    expect(got.changes.at(-1)).toMatchObject({ kind: "section", text: "sections b, c marked to start together" });
    expect((await personCall("POST", `/projects/${p.id}/state`, { state: "active" })).status).toBe(200);
    await tick(Date.parse("2026-12-03T12:00:00.000Z"));
    const after = await getProject(p.id);
    expect(after.sections.map((s) => s.state)).toEqual(["ready", "active", "active"]);
    expect(after.sections.every((s) => s.start_requested_at === null)).toBe(true);
  });

  it("step 2: on an active project a device's post makes the jobs at once", async () => {
    const d = await makeDevice("work");
    const p = await planned([sec("a"), sec("b"), sec("c")]);
    expect((await personCall("POST", `/projects/${p.id}/state`, { state: "active" })).status).toBe(200);
    const r = await deviceCall(d, "POST", `/projects/${p.id}/sections/start`, { keys: ["a", "b"] });
    expect(r.status).toBe(200);
    const got = (await r.json()) as Project;
    expect(got.sections.map((s) => s.state)).toEqual(["active", "active", "ready"]);
    expect(sectionJobs(got)).toHaveLength(2);
  });

  it("step 2: a blocked or unknown key, a bad body or a done project is refused and nothing changes", async () => {
    const p = await planned([sec("a"), sec("b", ["a"])]);
    const blocked = await start(p.id, { keys: ["a", "b"] });
    expect(blocked.status).toBe(409);
    expect(await errorOf(blocked)).toBe("bad_state");
    const unknown = await start(p.id, { keys: ["a", "zz"] });
    expect(unknown.status).toBe(404);
    for (const bad of [{}, { keys: [] }, { keys: ["a", "a"] }, { keys: ["A!"] }, { keys: ["a"], x: 1 }, { keys: "a" }])
      expect(await errorOf(await start(p.id, bad))).toBe("bad_body");
    const got = await getProject(p.id);
    expect(got.sections.every((s) => s.start_requested_at === null)).toBe(true);
    expect(got.changes.filter((c) => c.text.includes("marked to start"))).toHaveLength(0);
    await env.DB.prepare("UPDATE projects SET state = 'done' WHERE id = ?").bind(p.id).run();
    expect((await start(p.id, { keys: ["a"] })).status).toBe(409);
  });
});

describe("v3.58 a project without a repo: the Qualifier picks it", () => {
  const HUB_OK = "milosanokklis-debug/ops-hub";
  const hubBody = (extra: Record<string, unknown>) => {
    const b: Record<string, unknown> = body({ lane: "hub", ...extra });
    for (const k of Object.keys(b)) if (b[k] === undefined) delete b[k];
    return b;
  };

  it.each([["no repos", undefined], ["repos: []", []]])("hub lane, %s: 201 with repos [] and a planning job without a repo", async (_n, repos) => {
    const r = await personCall("POST", "/projects", hubBody({ repos }));
    expect(r.status, await r.clone().text()).toBe(201);
    const p = (await r.json()) as Project;
    expect(p.repos).toEqual([]);
    const job = (await (await personCall("GET", `/jobs/${p.jobs[0].id}`)).json()) as { repo: string | null; related_repos: string[]; project_role: string };
    expect(job).toMatchObject({ repo: null, related_repos: [], project_role: "plan" });
  });

  it("a change job of that project without a repo is 201 with no repo; a given hub repo is kept", async () => {
    const p = (await (await personCall("POST", "/projects", hubBody({ repos: undefined }))).json()) as Project;
    const r = await personCall("POST", `/projects/${p.id}/jobs`, { title: "Fix", prompt: "Fix it", idempotency_key: `c-${p.id}` });
    expect(r.status, await r.clone().text()).toBe(201);
    expect(((await r.json()) as { repo: string | null }).repo).toBeNull();
    const withRepo = await personCall("POST", `/projects/${p.id}/jobs`, { title: "Fix", prompt: "Fix it", repo: HUB_OK, idempotency_key: `c2-${p.id}` });
    expect(((await withRepo.json()) as { repo: string | null }).repo).toBe(HUB_OK);
  });

  it("a schedule on that project is accepted", async () => {
    const p = (await (await personCall("POST", "/projects", hubBody({ repos: undefined }))).json()) as Project;
    const r = await personCall("POST", `/projects/${p.id}/schedules`, { cadence: "daily", at_hhmm: "09:00", title: "Daily", prompt: "Do it" });
    expect(r.status, await r.clone().text()).toBe(201);
  });

  it("a change job with related_repos and no repo is 422 bad_body and makes no job", async () => {
    const p = (await (await personCall("POST", "/projects", hubBody({ repos: undefined }))).json()) as Project;
    const r = await personCall("POST", `/projects/${p.id}/jobs`, { title: "Fix", prompt: "Fix it", related_repos: [HUB_OK], idempotency_key: `c4-${p.id}` });
    expect(r.status).toBe(422);
    expect(await errorOf(r)).toBe("bad_body");
    const n = await env.DB.prepare("SELECT COUNT(*) AS n FROM jobs WHERE project_id = ? AND project_role = 'change'").bind(p.id).first<{ n: number }>();
    expect(n!.n).toBe(0);
  });

  it("hub lane: a repo outside hub_repos is still 403 not_hub_repo", async () => {
    const r = await personCall("POST", "/projects", hubBody({ repos: ["someone/else"] }));
    expect(r.status).toBe(403);
    expect(await errorOf(r)).toBe("not_hub_repo");
    const p = (await (await personCall("POST", "/projects", hubBody({ repos: undefined }))).json()) as Project;
    const c = await personCall("POST", `/projects/${p.id}/jobs`, { title: "Fix", prompt: "Fix it", repo: "someone/else", idempotency_key: `c3-${p.id}` });
    expect(await errorOf(c)).toBe("not_hub_repo");
  });
});

describe("v3.68 project manager: job activity and the pm: job cap", () => {
  it("GET /projects/:id jobs carry last_activity_at", async () => {
    const p = await newProject();
    await putSections(p.id, [sec("a")]);
    const jid = await startSection(p.id, "a", "building");
    await env.DB.prepare("UPDATE jobs SET last_activity_at = '2026-12-01T05:00:00.000Z' WHERE id = ?").bind(jid).run();
    const got = (await getProject(p.id)) as Project & { jobs: { id: string; last_activity_at: string | null }[] };
    expect(got.jobs.find((j) => j.id === jid)).toMatchObject({ last_activity_at: "2026-12-01T05:00:00.000Z" });
    expect(got.jobs.every((j) => "last_activity_at" in j)).toBe(true);
  });

  it("v3.74: GET /projects/:id jobs carry section_key (section jobs their key, change jobs null)", async () => {
    const p = await newProject();
    await putSections(p.id, [sec("a")]);
    const jid = await startSection(p.id, "a", "building");
    const pm = ((await (await post(p.id, "/jobs", { title: "PM fix", prompt: "fix", idempotency_key: `pm:sk:${p.id}` })).json()) as Job).id;
    await env.DB.prepare("UPDATE jobs SET state = 'ready' WHERE id = ?").bind(pm).run();
    const got = (await getProject(p.id)) as Project;
    expect(got.jobs.find((j) => j.id === jid)).toMatchObject({ section_key: "a", state: "building" });
    expect(got.jobs.find((j) => j.id === pm)).toMatchObject({ section_key: null, project_role: "change", state: "ready" });
  });

  it("a 4th pm: job in 24 h is 429 manager_limit; a replay is 200; a non-pm key is 201", async () => {
    const p = await newProject();
    const ids: string[] = [];
    for (const n of [1, 2, 3]) {
      const r = await post(p.id, "/jobs", { title: `PM ${n}`, prompt: "fix", idempotency_key: `pm:failed:${n}` });
      expect(r.status).toBe(201);
      ids.push(((await r.json()) as Job).id);
    }
    const fourth = await post(p.id, "/jobs", { title: "PM 4", prompt: "fix", idempotency_key: "pm:failed:4" });
    expect(fourth.status).toBe(429);
    expect(await errorOf(fourth)).toBe("manager_limit");
    const n = await env.DB.prepare("SELECT COUNT(*) AS n FROM jobs WHERE project_id = ? AND title = 'PM 4'").bind(p.id).first<{ n: number }>();
    expect(n!.n).toBe(0);
    const replay = await post(p.id, "/jobs", { title: "PM 2", prompt: "fix", idempotency_key: "pm:failed:2" });
    expect(replay.status).toBe(200);
    expect(((await replay.json()) as Job).id).toBe(ids[1]);
    expect((await post(p.id, "/jobs", { title: "Owner", prompt: "fix", idempotency_key: `own-${p.id}` })).status).toBe(201);
  });

  it("pm: jobs older than 24 h do not count", async () => {
    const p = await newProject();
    for (const n of [1, 2, 3]) await post(p.id, "/jobs", { title: `PM ${n}`, prompt: "fix", idempotency_key: `pm:old:${n}` });
    await env.DB.prepare("UPDATE jobs SET created_at = '2026-01-01T00:00:00.000Z' WHERE project_id = ? AND project_role = 'change'").bind(p.id).run();
    expect((await post(p.id, "/jobs", { title: "PM new", prompt: "fix", idempotency_key: "pm:new:1" })).status).toBe(201);
  });
});

describe("v3.87 PATCH /projects/:id label", () => {
  const patch = (id: string, b: unknown) => personCall("PATCH", `/projects/${id}`, b);
  const listRow = async (id: string) =>
    ((await (await personCall("GET", "/projects?lane=work")).json()) as { id: string; label: string | null }[]).find((x) => x.id === id)!;

  it("(a) a person sets a label: 200, shown by get and list, one change note logged", async () => {
    const p = await newProject();
    expect((await getProject(p.id) as Project & { label: string | null }).label).toBeNull();
    expect((await listRow(p.id)).label).toBeNull();
    const before = (await getProject(p.id)).changes.length;
    const r = await patch(p.id, { label: "archived" });
    expect(r.status).toBe(200);
    expect(((await r.json()) as { label: string }).label).toBe("archived");
    const got = await getProject(p.id) as Project & { label: string | null; state: string };
    expect(got).toMatchObject({ label: "archived", state: "planning" });
    expect((await listRow(p.id)).label).toBe("archived");
    expect(got.changes).toHaveLength(before + 1);
    expect(got.changes.at(-1)).toMatchObject({ kind: "note", text: "label none -> archived" });
  });

  it("(b) null clears the label", async () => {
    const p = await newProject();
    await patch(p.id, { label: "done" });
    const r = await patch(p.id, { label: null });
    expect(r.status).toBe(200);
    expect(((await r.json()) as { label: string | null }).label).toBeNull();
    expect((await getProject(p.id)).changes.at(-1)).toMatchObject({ kind: "note", text: "label done -> none" });
  });

  it("(c) a custom label is trimmed and lowercased", async () => {
    const p = await newProject();
    const r = await patch(p.id, { label: "  My Thing " });
    expect(r.status).toBe(200);
    expect(((await r.json()) as { label: string }).label).toBe("my thing");
  });

  it("(d) a device gets 403 and the label is unchanged", async () => {
    const w = await makeDevice("work");
    const p = await newProject();
    expect((await deviceCall(w, "PATCH", `/projects/${p.id}`, { label: "done" })).status).toBe(403);
    expect((await listRow(p.id)).label).toBeNull();
  });

  it("(e) a bad label, a missing label or an extra key is 422", async () => {
    const p = await newProject();
    for (const bad of [{ label: "x".repeat(25) }, { label: "nope!" }, { label: 5 }, { label: "" }, { label: " -x" }, {}, { label: "done", state: "done" }]) {
      const r = await patch(p.id, bad);
      expect(r.status, JSON.stringify(bad)).toBe(422);
      expect(await errorOf(r)).toBe("bad_body");
    }
    expect((await patch(p.id, { label: "x".repeat(24) })).status).toBe(200);
  });

  it("(f) an unknown id is 404", async () => {
    expect((await patch("nope", { label: "done" })).status).toBe(404);
  });
});

describe("v3.77 POST /projects/:id/finish", () => {
  const autoActive = async () => {
    const p = await newProject();
    expect((await personCall("PUT", `/projects/${p.id}/sections`, { sections: [sec("a")] })).status).toBe(200);
    expect((await personCall("POST", `/projects/${p.id}/state`, { state: "active" })).status).toBe(200);
    await tick(Date.parse("2026-12-02T12:00:00.000Z"));
    const [job] = (await getProject(p.id)).jobs.filter((j) => j.project_role === "section");
    return { p, job };
  };
  const finish = (d: Awaited<ReturnType<typeof makeDevice>>, id: string, proof: unknown) => deviceCall(d, "POST", `/projects/${id}/finish`, { proof });

  it("step 1: 409 not_ready with an open section; 200 once every section is done, with the proof in the log", async () => {
    const d = await makeDevice("work");
    const { p, job } = await autoActive();
    const r = await finish(d, p.id, "all green");
    expect(r.status).toBe(409);
    expect(await errorOf(r)).toBe("not_ready");
    await env.DB.prepare("UPDATE jobs SET state = 'done' WHERE id = ?").bind(job.id).run();
    const ok = await finish(d, p.id, "all green: PR merged, CI success");
    expect(ok.status).toBe(200);
    const got = (await ok.json()) as Project & { verified_at: string | null; verify_requested_at: string | null };
    expect(got.state).toBe("done");
    expect(got.verified_at).not.toBeNull();
    expect(got).toHaveProperty("verify_requested_at");
    expect(got.changes.filter((c) => c.kind === "scope" && c.text === "manager: verified: all green: PR merged, CI success")).toHaveLength(1);
    expect((got.jobs as { project_role: string; auto_retries?: number }[]).find((j) => j.project_role === "section")!.auto_retries).toBe(0);
    const listed = ((await (await personCall("GET", "/projects")).json()) as { id: string; verified_at: string | null }[]).find((x) => x.id === p.id)!;
    expect(listed.verified_at).toBe(got.verified_at);
    expect((await finish(d, p.id, "again")).status).toBe(409);
  });

  it("step 1: 409 not_ready while a change job is open; 422 for a missing or long proof", async () => {
    const d = await makeDevice("work");
    const { p, job } = await autoActive();
    await env.DB.prepare("UPDATE jobs SET state = 'done' WHERE id = ?").bind(job.id).run();
    expect(await errorOf(await finish(d, p.id, ""))).toBe("bad_body");
    expect(await errorOf(await finish(d, p.id, "x".repeat(4001)))).toBe("bad_body");
    const change = await personCall("POST", `/projects/${p.id}/jobs`, { title: "Fix", prompt: "p", idempotency_key: crypto.randomUUID() });
    const cid = ((await change.json()) as { id: string }).id;
    expect(await errorOf(await finish(d, p.id, "proof"))).toBe("not_ready");
    await env.DB.prepare("UPDATE jobs SET state = 'dead' WHERE id = ?").bind(cid).run();
    expect((await finish(d, p.id, "proof")).status).toBe(200);
  });
});

describe("v3.76 workspace projects", () => {
  const ready = (id: string, agent: string) =>
    env.DB.prepare("UPDATE jobs SET state = 'awaiting_approval', agent = ?, tier = 'sonnet', mode = 'light', handoff = 'h' WHERE id = ?").bind(agent, id).run();

  it("opens active at once with a console and no plan job; its jobs take no repo; only local-builder is approved without one", async () => {
    const r = await personCall("POST", "/projects", body({ lane: "hub", kind: "workspace", repos: undefined }));
    expect(r.status).toBe(201);
    const ws = (await r.json()) as Project & { kind: string };
    expect(ws).toMatchObject({ kind: "workspace", state: "active", drive: "auto", repos: [], jobs: [] });
    expect(ws.changes).toEqual([expect.objectContaining({ kind: "scope", text: "workspace created" })]);
    expect((await personCall("GET", `/projects/${ws.id}/console`)).status).toBe(200);
    const listed = (await (await personCall("GET", "/projects?lane=hub")).json()) as { id: string; kind: string }[];
    expect(listed.find((p) => p.id === ws.id)?.kind).toBe("workspace");
    expect((await getProject((await newProject()).id) as Project & { kind: string }).kind).toBe("coding");

    expect(await errorOf(await personCall("POST", "/projects", body({ kind: "workspace" })))).toBe("bad_body");
    expect(await errorOf(await personCall("POST", "/projects", body({ kind: "other" })))).toBe("bad_body");

    const job = (n: string, extra: Record<string, unknown> = {}) => personCall("POST", `/projects/${ws.id}/jobs`, { title: `Research ${n}`, prompt: "Find", idempotency_key: `ws-${n}-${crypto.randomUUID()}`, ...extra });
    expect(await errorOf(await job("repo", { repo: "milosanokklis-debug/ops-hub" }))).toBe("bad_body");
    const a = (await (await job("a")).json()) as Job;
    const b = (await (await job("b")).json()) as Job;
    expect(a).toMatchObject({ repo: null, project_id: ws.id, project_role: "change", drive: "auto" });
    await ready(a.id, "local-builder");
    await ready(b.id, "ops-builder");
    expect((await personCall("POST", `/jobs/${a.id}/approve`, {})).status).toBe(200);
    expect(await errorOf(await personCall("POST", `/jobs/${b.id}/approve`, {}))).toBe("no_repo");

    const d = await makeDevice("hub");
    const claimed: string[] = [];
    for (let r = await deviceCall(d, "POST", "/queue/claim", { stage: "approved" }); r.status === 200; r = await deviceCall(d, "POST", "/queue/claim", { stage: "approved" })) {
      claimed.push(((await r.json()) as Job).id);
    }
    expect(claimed).toContain(a.id);
  });

  it("the Qualifier cannot give a workspace job a repo (422), and approve refuses a workspace job with a repo", async () => {
    const ws = (await (await personCall("POST", "/projects", body({ lane: "hub", kind: "workspace", repos: undefined }))).json()) as Project;
    const job = async () => (await (await personCall("POST", `/projects/${ws.id}/jobs`, { title: "Q", prompt: "Find", idempotency_key: `wq-${crypto.randomUUID()}` })).json()) as Job;
    const d = await makeDevice("hub");
    const claim = async (id: string) => {
      await env.DB.prepare("UPDATE jobs SET state = 'done' WHERE lane = 'hub' AND state = 'qualifying' AND id <> ?").bind(id).run();
      await env.DB.prepare("UPDATE jobs SET state = 'qualifying', flow = 'v3', claimed_by = NULL WHERE id = ?").bind(id).run();
      expect((await deviceCall(d, "POST", "/queue/claim", { stage: "qualifying" })).status).toBe(200);
    };
    const q = { handoff: "# H", brief: "B", agent: "local-builder", tier: "sonnet", mode: "light", reasoning: "R" };
    const a = await job();
    await claim(a.id);
    for (const over of [{ repo: "milosanokklis-debug/ops-hub" }, { repo: "milosanokklis-debug/ops-hub", related_repos: ["milosanokklis-debug/ops-controller"] }]) {
      const r = await deviceCall(d, "POST", `/queue/${a.id}/qualify`, { ...q, ...over });
      expect(r.status).toBe(422);
      expect(await r.text()).toContain("a workspace job has no repo");
    }
    expect(((await (await personCall("GET", `/jobs/${a.id}`)).json()) as Job).repo).toBeNull();
    const ok = await deviceCall(d, "POST", `/queue/${a.id}/qualify`, q);
    expect(ok.status, await ok.clone().text()).toBe(200);
    expect(((await ok.json()) as Job).repo).toBeNull();

    for (const agent of ["local-builder", "ops-builder"]) {
      const b = await job();
      await env.DB.prepare("UPDATE jobs SET state = 'awaiting_approval', agent = ?, tier = 'sonnet', mode = 'light', handoff = 'h', repo = 'milosanokklis-debug/ops-hub' WHERE id = ?").bind(agent, b.id).run();
      const r = await personCall("POST", `/jobs/${b.id}/approve`, {});
      expect(r.status).toBe(409);
      expect(await r.text()).toContain("a workspace job runs on local-builder with no repo");
    }
  });

  it("a console turn on a workspace creates repo-less jobs; a repo is 422", async () => {
    const w = await makeDevice("work");
    const ws = (await (await personCall("POST", "/projects", body({ kind: "workspace", repos: [] }))).json()) as Project;
    const { terminal } = (await (await personCall("GET", `/projects/${ws.id}/console`)).json()) as { terminal: number };
    await personCall("POST", `/consoles/work/messages?terminal=${terminal}`, { text: "go" });
    const claim = await deviceCall(w, "POST", "/console/claim", { terminal });
    const token = ((await claim.json()) as { token: string }).token;
    const send = async (extra: Record<string, unknown>) => {
      const req = await deviceReq(w, "POST", "/console/jobs", { lane: "work", path: "-", title: "Look up", prompt: "x", idempotency_key: `wsc-${crypto.randomUUID()}`, ...extra });
      req.headers.set("X-Console-Token", token);
      return call(req);
    };
    expect(await errorOf(await send({ repo: "o/main" }))).toBe("bad_body");
    const made = await send({});
    expect(made.status).toBe(201);
    expect((await made.json()) as Job).toMatchObject({ repo: null, project_id: ws.id, project_role: "change" });
  });
});

describe("GET /projects/:id reads in one round trip", () => {
  it("sectionsQuery returns the rows loadSections does", async () => {
    const p = await newProject();
    await putSections(p.id, [sec("a"), sec("b", ["a"])]);
    const { results } = await sectionsQuery(env.DB, [p.id]).all();
    expect(results).toHaveLength(2);
    expect(results).toEqual(await loadSections(env.DB, [p.id]));
  });

  it("returns sections, jobs, changes and usage from a single db.batch", async () => {
    const p = await newProject();
    await putSections(p.id, [sec("a"), sec("b", ["a"])]);
    const jid = await startSection(p.id, "a", "done");
    const d = await makeDevice("work");
    await env.DB.prepare("INSERT INTO agent_runs (device_id, lane, run_key, role, job_id, started_at, cost_usd, input_tokens, output_tokens, updated_at) VALUES (?, 'work', 'r1', 'builder', ?, '2026-12-01T00:00:00.000Z', 1.5, 10, 20, '2026-12-01T00:00:00.000Z')").bind(d.id, jid).run();
    for (const t of ["first", "second"]) await env.DB.prepare("INSERT INTO project_changes (project_id, kind, text, actor, created_at) VALUES (?, 'note', ?, 'test', '2026-12-01T00:00:00.000Z')").bind(p.id, t).run();
    const batch = vi.spyOn(env.DB, "batch");
    const all = vi.fn();
    const prepare = env.DB.prepare.bind(env.DB);
    const spyPrepare = vi.spyOn(env.DB, "prepare").mockImplementation((q: string) => {
      const st = prepare(q);
      const orig = st.all.bind(st);
      st.all = ((...a: []) => (all(), orig(...a))) as typeof st.all;
      return st;
    });
    const got = await getProject(p.id);
    const batches = batch.mock.calls.map((c) => c[0].length);
    batch.mockRestore();
    spyPrepare.mockRestore();
    expect(batches).toEqual([5]);
    expect(all).not.toHaveBeenCalled();
    expect(got.sections.map((s) => [s.key, s.state])).toEqual([["a", "done"], ["b", "ready"]]);
    expect(got.jobs.map((j) => [j.id, j.project_role, (j as unknown as { section_key: string | null }).section_key]).sort()).toEqual(
      [[jid, "section", "a"], ...got.jobs.filter((j) => j.id !== jid).map((j) => [j.id, j.project_role, null])].sort(),
    );
    for (const j of got.jobs) expect(j).toMatchObject({ flags: expect.any(Array) });
    expect(got.changes.filter((c) => c.kind === "note").map((c) => c.text)).toEqual(["first", "second"]);
    expect((got as unknown as { estimate: unknown }).estimate).toBeNull();
    expect(got.usage).toEqual({ runs: 1, cost_usd: 1.5, input_tokens: 10, output_tokens: 20 });
    expect(got.usage_manual).toEqual({ runs: 0, cost_usd: 0, input_tokens: 0, output_tokens: 0 });
  });
});

describe("26666eca: the project job counter on GET /projects rows", () => {
  type Row = { id: string; jobs: { total: number; done: number } };
  const listRow = async (id: string) => ((await (await personCall("GET", "/projects?lane=work")).json()) as Row[]).find((x) => x.id === id)!;

  it("project jobs counter counts change jobs", async () => {
    await resetConsoles();
    const w = await makeDevice("work");
    const p = await newProject();
    await putSections(p.id, [sec("a")]);
    await startSection(p.id, "a", "building");
    const { terminal } = (await (await personCall("POST", `/projects/${p.id}/console`, {})).json()) as { terminal: number };
    await personCall("POST", `/consoles/work/messages?terminal=${terminal}`, { text: "a job please" });
    const { token } = (await (await consoleCall(w, "POST", "/console/claim", { terminal })).json()) as { token: string };
    const made = await consoleCall(w, "POST", "/console/jobs", { lane: "work", repo: "o/main", path: "-", title: "Change", prompt: "x", idempotency_key: `jc-${crypto.randomUUID()}` }, token);
    expect(made.status).toBe(201);
    const change = (await made.json()) as { id: string; project_role: string };
    expect(change.project_role).toBe("change");

    expect((await listRow(p.id)).jobs).toEqual({ total: 2, done: 0 });
    const counted = (await getProject(p.id)).jobs.filter((j) => j.project_role !== "plan");
    expect(counted.map((j) => j.state === "done")).toEqual([false, false]);

    await setJobState(change.id, "done");
    await setJobState(p.jobs[0].id, "done");
    expect((await listRow(p.id)).jobs).toEqual({ total: 2, done: 1 });
    expect((await getProject(p.id)).jobs.filter((j) => j.project_role !== "plan" && j.state === "done").length).toBe(1);
  });
});
