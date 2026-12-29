import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { personCall } from "./helpers";
import { tick } from "./loop-helpers";
import { projectsLoop } from "../src/projects";
import { newProject, sec, type Project } from "./project-helpers";

interface Job { id: string; state: string; title: string; prompt: string; drive: string; project_role: string; section_key: string; created_by: string; repo: string; lane: string }

const getProject = async (id: string) => (await (await personCall("GET", `/projects/${id}`)).json()) as Project;
const sectionJobs = async (id: string) => (await getProject(id)).jobs.filter((j) => j.project_role === "section");
const job = async (id: string) => (await (await personCall("GET", `/jobs/${id}`)).json()) as Job;
const setJob = (id: string, state: string, note: string | null = null) => env.DB.prepare("UPDATE jobs SET state = ?, note = ? WHERE id = ?").bind(state, note, id).run();
const logged = (p: Project, text: string) => p.changes.filter((c) => c.text.startsWith(text)).length;
const t0 = Date.parse("2026-12-02T12:00:00.000Z");
/** v3.43: the projects loop runs every 5 minutes. */
const TICK = 5 * 60_000;

async function activeProject(sections: unknown[]) {
  const p = await newProject();
  expect((await personCall("PUT", `/projects/${p.id}/sections`, { sections })).status).toBe(200);
  expect((await personCall("POST", `/projects/${p.id}/state`, { state: "active" })).status).toBe(200);
  return p;
}

describe("v3.27 project ordering loop", () => {
  it("step 5: starts one section at a time in dependency order, logs each finish once, and then asks for the final check", async () => {
    const p = await activeProject([sec("a"), sec("b", ["a"]), sec("c")]);
    const manual = await personCall("POST", `/projects/${p.id}/jobs`, { title: "Manual", prompt: "p", idempotency_key: `man-${p.id}` });
    expect(manual.status).toBe(201);
    await tick(t0);
    await tick(t0 + 1000);
    const first = await sectionJobs(p.id);
    expect(first).toHaveLength(1);
    const a = await job(first[0].id);
    expect(a).toMatchObject({ state: "qualifying", project_role: "section", section_key: "a", title: `${p.title}: T a`, drive: "auto", created_by: "service:hub", lane: "work", repo: "o/main" });
    expect(a.prompt).toContain("Do a");
    expect(a.prompt).toContain(`Project: ${p.id}`);
    expect(a.prompt).toContain("Section: a");
    expect(logged(await getProject(p.id), "section a started as job")).toBe(1);

    await setJob(a.id, "done");
    await tick(t0 + TICK);
    const second = await sectionJobs(p.id);
    expect(second).toHaveLength(2);
    await tick(t0 + 2 * TICK);
    await tick(t0 + 3 * TICK);
    let got = await getProject(p.id);
    expect(logged(got, "section a done")).toBe(1);
    expect(await sectionJobs(p.id)).toHaveLength(2);

    for (const j of second) await setJob(j.id, "done");
    await tick(t0 + 4 * TICK);
    for (const j of await sectionJobs(p.id)) await setJob(j.id, "done");
    await tick(t0 + 5 * TICK);
    await tick(t0 + 6 * TICK);
    got = await getProject(p.id);
    expect(got.sections.map((s) => s.state)).toEqual(["done", "done", "done"]);
    expect(got).toMatchObject({ state: "active", verify_requested_at: expect.any(String) });
    expect(await sectionJobs(p.id)).toHaveLength(3);
    expect(got.changes.filter((c) => c.kind === "scope" && c.text.includes("final verification"))).toHaveLength(1);
  });

  it("step 5: a cancelled section never starts its dependents until retry or skip", async () => {
    const p = await activeProject([sec("a"), sec("b", ["a"])]);
    await tick(t0);
    const started = await sectionJobs(p.id);
    expect(started).toHaveLength(1);
    const [a] = started;
    await setJob(a.id, "failed", "cancelled");
    await tick(t0 + TICK);
    await tick(t0 + 2 * TICK);
    let got = await getProject(p.id);
    expect(got.sections.map((s) => s.state)).toEqual(["failed", "blocked"]);
    expect(await sectionJobs(p.id)).toHaveLength(1);
    expect(logged(got, "section a failed")).toBe(1);

    expect((await personCall("POST", `/projects/${p.id}/sections/a/retry`, {})).status).toBe(200);
    await tick(t0 + 3 * TICK);
    const again = (await sectionJobs(p.id)).filter((j) => j.id !== a.id);
    expect(again).toHaveLength(1);
    expect((await job(again[0].id)).section_key).toBe("a");
    await setJob(again[0].id, "failed");
    await tick(t0 + 4 * TICK);
    expect((await personCall("POST", `/projects/${p.id}/sections/a/skip`, {})).status).toBe(200);
    await tick(t0 + 5 * TICK);
    got = await getProject(p.id);
    expect(got.sections.map((s) => s.state)).toEqual(["skipped", "active"]);
  });

  it("step 5: a paused or planning project starts nothing", async () => {
    const p = await activeProject([sec("a")]);
    await personCall("POST", `/projects/${p.id}/state`, { state: "paused" });
    await tick(t0);
    expect(await sectionJobs(p.id)).toHaveLength(0);
  });
});

describe("v3.27 project ordering loop, overlapping runs", () => {
  it("step 5: two loop runs over the same snapshot start one job and log each finish once", async () => {
    const p = await activeProject([sec("a"), sec("b", ["a"])]);
    await Promise.all([projectsLoop(env.DB, t0), projectsLoop(env.DB, t0)]);
    const first = await sectionJobs(p.id);
    expect(first).toHaveLength(1);
    await setJob(first[0].id, "done");
    await Promise.all([projectsLoop(env.DB, t0 + 60_000), projectsLoop(env.DB, t0 + 60_000)]);
    const got = await getProject(p.id);
    expect(logged(got, "section a done")).toBe(1);
    expect(logged(got, "section b started as job")).toBe(1);
    expect(await sectionJobs(p.id)).toHaveLength(2);
  });
});

describe("v3.39 sections marked to start together", () => {
  const mark = (pid: string, keys: string[]) =>
    env.DB.prepare("UPDATE project_sections SET start_requested_at = ? WHERE project_id = ? AND key IN (SELECT value FROM json_each(?))")
      .bind("2026-12-02T11:00:00.000Z", pid, JSON.stringify(keys)).run();
  const marked = async (pid: string) =>
    (await env.DB.prepare("SELECT key FROM project_sections WHERE project_id = ? AND start_requested_at IS NOT NULL ORDER BY key").bind(pid).all<{ key: string }>()).results.map((r) => r.key);

  it("step 1: starts every marked ready section beside an active one, and no unmarked one", async () => {
    const p = await activeProject([sec("a"), sec("b"), sec("c"), sec("d")]);
    await tick(t0);
    expect(await sectionJobs(p.id)).toHaveLength(1);
    await mark(p.id, ["b", "c"]);
    await tick(t0 + TICK);
    await tick(t0 + 2 * TICK);
    const got = await getProject(p.id);
    expect(got.sections.map((s) => s.state)).toEqual(["active", "active", "active", "ready"]);
    expect(await sectionJobs(p.id)).toHaveLength(3);
    expect(logged(got, "section b started as job")).toBe(1);
    expect(logged(got, "section c started as job")).toBe(1);
    expect(await marked(p.id)).toEqual([]);
  });

  it("step 1: with nothing marked the tick still starts one ready section", async () => {
    const p = await activeProject([sec("a"), sec("b"), sec("c")]);
    await tick(t0);
    await tick(t0 + TICK);
    expect(await sectionJobs(p.id)).toHaveLength(1);
  });

  it("step 1: a marked section that is blocked waits for its dependency", async () => {
    const p = await activeProject([sec("a"), sec("b", ["a"])]);
    await mark(p.id, ["a", "b"]);
    await tick(t0);
    const got = await getProject(p.id);
    expect(got.sections.map((s) => s.state)).toEqual(["active", "blocked"]);
    expect(await marked(p.id)).toEqual(["b"]);
  });
});

describe("v3.40 jobs of an AUTO project are auto-approved", () => {
  const waiting = (id: string, agent: string | null = "ops-builder") =>
    env.DB.prepare("UPDATE jobs SET state = 'awaiting_approval', agent = ?, tier = 'sonnet', mode = 'light' WHERE id = ?").bind(agent, id).run();
  const approvals = async (id: string) =>
    (await env.DB.prepare("SELECT actor FROM events WHERE type = 'job.approved' AND subject_id = ?").bind(id).all<{ actor: string }>()).results;
  const changeJob = async (pid: string) => {
    const res = await personCall("POST", `/projects/${pid}/jobs`, { title: "Change", prompt: "p", idempotency_key: crypto.randomUUID() });
    expect(res.status).toBe(201);
    return ((await res.json()) as { id: string }).id;
  };

  it("step 1: approves an awaiting section job of an active AUTO project, with a note and a service:hub event", async () => {
    const p = await activeProject([sec("a")]);
    await tick(t0);
    const [a] = await sectionJobs(p.id);
    await waiting(a.id);
    await tick(t0 + TICK);
    const got = (await job(a.id)) as Job & { decision_note: string };
    expect(got.state).toBe("approved");
    expect(got.decision_note).toBe(`auto-approved: project ${p.id} runs in AUTO drive`);
    expect(await approvals(a.id)).toEqual([{ actor: "service:hub" }]);
  });

  it("step 2: leaves a project left in PLAN, a job left in PLAN, the planning job, invalid handoffs and standalone jobs alone", async () => {
    const plan = await activeProject([sec("a")]);
    await tick(t0);
    const [planSec] = await sectionJobs(plan.id);
    await waiting(planSec.id);
    await env.DB.prepare("UPDATE projects SET drive = 'plan' WHERE id = ?").bind(plan.id).run();

    const auto = await activeProject([sec("a")]);
    const planChange = await changeJob(auto.id);
    await waiting(planChange);
    await env.DB.prepare("UPDATE jobs SET drive = 'plan' WHERE id = ?").bind(planChange).run();
    const planJob = (await getProject(auto.id)).jobs.find((j) => j.project_role === "plan")!;
    await waiting(planJob.id);
    await env.DB.prepare("UPDATE jobs SET drive = 'auto' WHERE id = ?").bind(planJob.id).run();
    await tick(t0 + 1000);
    const [noAgent] = await sectionJobs(auto.id);
    await waiting(noAgent.id, null);

    const solo = await personCall("POST", "/jobs", { lane: "work", repo: "o/main", path: ".", title: "Solo", prompt: "p", idempotency_key: crypto.randomUUID(), flow: "v3", drive: "auto" });
    expect(solo.status).toBe(201);
    const soloId = ((await solo.json()) as { id: string }).id;
    await waiting(soloId);

    await tick(t0 + TICK);
    for (const id of [planSec.id, planChange, planJob.id, noAgent.id, soloId]) {
      expect((await job(id)).state, id).toBe("awaiting_approval");
      expect(await approvals(id)).toEqual([]);
    }
  });

  it("v3.58: a change job without a repo stays awaiting_approval", async () => {
    const p = await activeProject([sec("a")]);
    const id = await changeJob(p.id);
    await waiting(id);
    await env.DB.prepare("UPDATE jobs SET repo = '' WHERE id = ?").bind(id).run();
    await tick(t0 + TICK);
    expect((await job(id)).state).toBe("awaiting_approval");
    expect(await approvals(id)).toEqual([]);
  });

  it("step 3: logs the auto-approval once on the project and approves once over later ticks", async () => {
    const p = await activeProject([sec("a")]);
    await tick(t0);
    const [a] = await sectionJobs(p.id);
    await waiting(a.id);
    await tick(t0 + TICK);
    await tick(t0 + 2 * TICK);
    await tick(t0 + 3 * TICK);
    const log = (await getProject(p.id)).changes.filter((c) => c.text.includes("auto-approved"));
    expect(log).toEqual([expect.objectContaining({ text: `job ${a.id} auto-approved (project AUTO)`, job_id: a.id })]);
    expect(await approvals(a.id)).toHaveLength(1);
  });

  it("step 2: a change job of a project in planning is AUTO and waits; it is approved once the owner starts the project", async () => {
    const p = await newProject();
    expect((await personCall("PUT", `/projects/${p.id}/sections`, { sections: [sec("a")] })).status).toBe(200);
    const id = await changeJob(p.id);
    expect((await job(id)).drive).toBe("auto");
    await waiting(id);
    await tick(t0);
    expect((await job(id)).state).toBe("awaiting_approval");
    expect(await sectionJobs(p.id)).toEqual([]);
    expect((await personCall("POST", `/projects/${p.id}/state`, { state: "active" })).status).toBe(200);
    await tick(t0 + TICK);
    expect((await job(id)).state).toBe("approved");
  });
});

describe("limits hold in an AUTO project", () => {
  it("with approve: ask the hub approves none of its jobs; with approve: allow it does", async () => {
    for (const [approve, state] of [["ask", "awaiting_approval"], ["allow", "approved"]]) {
      const p = await activeProject([sec("a")]);
      await env.DB.prepare("UPDATE projects SET mode = 'managed', goal = 'g', limits = ? WHERE id = ?").bind(JSON.stringify({ version: 1, rules: { approve }, notes: [] }), p.id).run();
      await tick(t0);
      const [a] = await sectionJobs(p.id);
      await env.DB.prepare("UPDATE jobs SET state = 'awaiting_approval', agent = 'ops-builder', tier = 'sonnet', mode = 'light' WHERE id = ?").bind(a.id).run();
      await tick(t0 + TICK);
      expect(await job(a.id), approve).toMatchObject({ state, drive: "auto" });
    }
  });
});

describe("v3.48 dead jobs of an AUTO project are retried", () => {
  const now = Date.parse("2026-12-10T12:00:00.000Z");
  const minsAgo = (m: number) => new Date(now - m * 60_000).toISOString();
  /** The project's first section job, approved once, then dead `mins` ago after `retries` auto-retries. */
  const deadSection = async (p: Project, mins: number, retries = 0, approved = true) => {
    await projectsLoop(env.DB, now - 3 * 86_400_000);
    const [a] = await sectionJobs(p.id);
    if (approved) await env.DB.prepare("INSERT INTO events (at, actor, type, subject_id) VALUES (?, 'person:o', 'job.approved', ?)").bind(minsAgo(mins + 60), a.id).run();
    await env.DB.prepare("UPDATE jobs SET state = 'dead', agent = 'ops-builder', attempts = 3, note = 'repo clone mismatch', auto_retries = ?, updated_at = ? WHERE id = ?").bind(retries, minsAgo(mins), a.id).run();
    return a.id;
  };
  const row = (id: string) => env.DB.prepare("SELECT state, attempts, auto_retries FROM jobs WHERE id = ?").bind(id).first<{ state: string; attempts: number; auto_retries: number }>();
  const progress = async (id: string) => (await env.DB.prepare("SELECT actor, text FROM job_progress WHERE job_id = ? AND text LIKE 'auto-retry%'").bind(id).all()).results;
  const flags = async (id: string) => (await env.DB.prepare("SELECT reason, set_by FROM job_flags WHERE job_id = ? AND kind = 'helpmee'").bind(id).all<{ reason: string; set_by: string }>()).results;

  it("AC-3.1 a section job dead 20 min ago is retried to its approved stage, logged on the job and the project", async () => {
    const p = await activeProject([sec("a"), sec("b", ["a"])]);
    const id = await deadSection(p, 20);
    await projectsLoop(env.DB, now);
    expect(await row(id)).toEqual({ state: "approved", attempts: 0, auto_retries: 1 });
    const got = await getProject(p.id);
    expect(got.sections.find((s) => s.key === "a")?.state).toBe("active");
    expect(await progress(id)).toEqual([{ actor: "service:hub", text: "auto-retry 1/3 after dead: repo clone mismatch" }]);
    expect(got.changes.filter((c) => c.text === `job ${id} auto-retried (1/3)`)).toEqual([expect.objectContaining({ kind: "job", section_key: "a", job_id: id })]);
  });

  it("AC-3.2 the backoff holds a retry back: 15 min before the first, 30 before the second", async () => {
    const p = await activeProject([sec("a")]);
    const id = await deadSection(p, 10);
    await projectsLoop(env.DB, now);
    expect((await row(id))?.state).toBe("dead");
    await env.DB.prepare("UPDATE jobs SET auto_retries = 1, updated_at = ? WHERE id = ?").bind(minsAgo(20), id).run();
    await projectsLoop(env.DB, now);
    expect(await row(id)).toMatchObject({ state: "dead", auto_retries: 1 });
    await env.DB.prepare("UPDATE jobs SET updated_at = ? WHERE id = ?").bind(minsAgo(31), id).run();
    await projectsLoop(env.DB, now);
    expect(await row(id)).toMatchObject({ state: "approved", auto_retries: 2 });
  });

  it("AC-3.3 a dead job left in PLAN, a section job no longer the section's and a dead plan job are untouched", async () => {
    const plan = await activeProject([sec("a")]);
    const planDead = await deadSection(plan, 60);
    await env.DB.prepare("UPDATE jobs SET drive = 'plan' WHERE id = ?").bind(planDead).run();
    const auto = await activeProject([sec("a")]);
    const dropped = await deadSection(auto, 60);
    expect((await personCall("POST", `/projects/${auto.id}/sections/a/retry`, {})).status).toBe(200);
    const planJob = (await getProject(auto.id)).jobs.find((j) => j.project_role === "plan")!;
    await env.DB.prepare("UPDATE jobs SET state = 'dead', updated_at = ? WHERE id = ?").bind(minsAgo(60), planJob.id).run();
    await projectsLoop(env.DB, now);
    for (const id of [planDead, dropped, planJob.id]) expect(await row(id), id).toMatchObject({ state: "dead", auto_retries: 0 });
  });

  it("AC-3.4 a job dead for days with no retry yet (the 885de004 case) is retried on the first tick, to qualifying without an approval", async () => {
    const p = await activeProject([sec("a")]);
    const id = await deadSection(p, 3 * 24 * 60, 0, false);
    await projectsLoop(env.DB, now);
    expect(await row(id)).toEqual({ state: "qualifying", attempts: 0, auto_retries: 1 });
  });

  it("AC-3.5 once the retried job is done the dependent section starts", async () => {
    const p = await activeProject([sec("a"), sec("b", ["a"])]);
    const id = await deadSection(p, 20);
    await projectsLoop(env.DB, now);
    expect((await getProject(p.id)).sections.map((s) => s.state)).toEqual(["active", "blocked"]);
    await setJob(id, "done");
    await projectsLoop(env.DB, now + TICK);
    const got = await getProject(p.id);
    expect(got.sections.map((s) => s.state)).toEqual(["done", "active"]);
  });

  it("AC-3.6 at 3 retries the loop sets one HELPMEE with the last error and stops, even after the flag is cleared", async () => {
    const p = await activeProject([sec("a")]);
    const id = await deadSection(p, 600, 3);
    await projectsLoop(env.DB, now);
    expect(await row(id)).toMatchObject({ state: "dead", auto_retries: 4 });
    const set = await flags(id);
    expect(set).toEqual([{ set_by: "service:hub", reason: "auto-retry gave up after 3 retries; last error: repo clone mismatch" }]);
    await env.DB.prepare("UPDATE job_flags SET cleared_at = ?, cleared_by = 'person:o' WHERE job_id = ?").bind(minsAgo(1), id).run();
    await projectsLoop(env.DB, now + TICK);
    await projectsLoop(env.DB, now + 100 * TICK);
    expect(await flags(id)).toHaveLength(1);
    expect((await row(id))?.state).toBe("dead");
  });

  it("AC-3.7 a dead change job is retried, and two overlapping loop runs retry once", async () => {
    const p = await activeProject([sec("a")]);
    const res = await personCall("POST", `/projects/${p.id}/jobs`, { title: "Change", prompt: "p", idempotency_key: crypto.randomUUID() });
    const change = ((await res.json()) as { id: string }).id;
    await env.DB.prepare("UPDATE jobs SET state = 'dead', note = 'x', updated_at = ? WHERE id = ?").bind(minsAgo(20), change).run();
    const id = await deadSection(p, 20);
    await Promise.all([projectsLoop(env.DB, now), projectsLoop(env.DB, now)]);
    for (const j of [id, change]) {
      expect((await row(j))?.auto_retries, j).toBe(1);
      expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM events WHERE type = 'job.retried' AND subject_id = ?").bind(j).first<{ n: number }>())?.n).toBe(1);
      expect(await progress(j)).toHaveLength(1);
    }
  });
});

describe("a manual retry makes a PLAN project job AUTO", () => {
  const TALK = "ui-tokens";
  const planJob = async (pid: string, agent: string | null) => {
    const res = await personCall("POST", `/projects/${pid}/jobs`, { title: "Old", prompt: "p", idempotency_key: crypto.randomUUID() });
    const { id } = (await res.json()) as { id: string };
    await env.DB.prepare("UPDATE jobs SET drive = 'plan', state = 'dead', requested_agent = ? WHERE id = ?").bind(agent, id).run();
    return id;
  };
  const retried = async (id: string) => {
    expect((await personCall("POST", `/jobs/${id}/retry`, {})).status).toBe(200);
    return (await job(id)).drive;
  };

  it("a section or change job turns AUTO; a talk job, an audit proposal and the plan job stay PLAN", async () => {
    const p = await activeProject([sec("a")]);
    await tick(t0);
    const [a] = await sectionJobs(p.id);
    await env.DB.prepare("UPDATE jobs SET drive = 'plan', state = 'dead' WHERE id = ?").bind(a.id).run();
    expect(await retried(a.id)).toBe("auto");
    expect(await retried(await planJob(p.id, null))).toBe("auto");
    expect(await retried(await planJob(p.id, "ops-builder"))).toBe("auto");
    expect(await retried(await planJob(p.id, TALK))).toBe("plan");
    const proposal = await planJob(p.id, null);
    await env.DB.prepare(`INSERT INTO findings (id, auditor, target, kind, fingerprint, summary, fix_job_id, created_by, created_at, updated_at)
      VALUES (?1, 'agent-audit', 'agent:x', 'cost', ?1, 's', ?2, 'person', ?3, ?3)`).bind(`f-${proposal}`, proposal, new Date(t0).toISOString()).run();
    expect(await retried(proposal)).toBe("plan");
    const plan = (await getProject(p.id)).jobs.find((j) => j.project_role === "plan")!;
    await setJob(plan.id, "dead");
    expect(await retried(plan.id)).toBe("plan");
  });
});

describe("v3.77 an AUTO project waits at the done gate", () => {
  const verifyAt = async (id: string) =>
    (await env.DB.prepare("SELECT verify_requested_at FROM projects WHERE id = ?").bind(id).first<{ verify_requested_at: string | null }>())!.verify_requested_at;

  it("step 1: an AUTO project whose last section completes stays active with verify_requested_at and one change, also when its drive was left in PLAN", async () => {
    const auto = await activeProject([sec("a")]);
    const plan = await activeProject([sec("a")]);
    await env.DB.prepare("UPDATE projects SET drive = 'plan' WHERE id = ?").bind(plan.id).run();
    await tick(t0);
    for (const p of [auto, plan]) for (const j of await sectionJobs(p.id)) await setJob(j.id, "done");
    await tick(t0 + TICK);
    await tick(t0 + 2 * TICK);
    for (const p of [auto, plan]) {
      const got = await getProject(p.id);
      expect(got.state).toBe("active");
      expect(await verifyAt(p.id)).toBe(new Date(t0 + TICK).toISOString());
      expect(got.changes.filter((c) => c.text === "all sections finished; waiting for the manager's final verification")).toHaveLength(1);
    }
  });
});

describe("v3.116 a managed project gets one Taskmaster check, at its end", () => {
  const checks = async (id: string) =>
    (await env.DB.prepare("SELECT c.job_id, c.trigger, c.state FROM job_checks c JOIN jobs j ON j.id = c.job_id WHERE j.project_id = ?").bind(id).all()).results;
  const finish = (id: string, at: number) =>
    env.DB.prepare("UPDATE jobs SET state = 'done', handoff = '# handoff', closed_at = ? WHERE id = ?").bind(new Date(at).toISOString(), id).run();
  /** A project with three finished sections; "b" finished last. */
  async function finished(mode: string) {
    const p = await activeProject([sec("a"), sec("b"), sec("c")]);
    await env.DB.prepare("UPDATE projects SET mode = ?, goal = 'g' WHERE id = ?").bind(mode, p.id).run();
    const ends: Record<string, number> = { a: t0 + 1000, b: t0 + 9000, c: t0 + 5000 };
    for (let i = 0; i < 3; i++) {
      await tick(t0 + i * TICK);
      for (const j of await sectionJobs(p.id)) if (j.state !== "done") await finish(j.id, ends[j.section_key!]);
      expect(await checks(p.id)).toEqual([]);
    }
    return p.id;
  }

  it("queues exactly one on the job that finished last, and a second loop adds none", async () => {
    const id = await finished("managed");
    await projectsLoop(env.DB, t0 + 3 * TICK);
    await projectsLoop(env.DB, t0 + 4 * TICK);
    const last = (await sectionJobs(id)).find((j) => j.section_key === "b")!;
    expect(await checks(id)).toEqual([{ job_id: last.id, trigger: "done", state: "waiting" }]);
    expect((await getProject(id)).state).toBe("active");
  });

  it("overlapping loop runs queue one", async () => {
    const id = await finished("managed");
    await Promise.all([projectsLoop(env.DB, t0 + 3 * TICK), projectsLoop(env.DB, t0 + 3 * TICK)]);
    expect(await checks(id)).toHaveLength(1);
  });

  const recheck = (jobId: string, state: string) =>
    env.DB.prepare("INSERT INTO job_checks (id, job_id, lane, round, trigger, state, queued_at) SELECT 'recheck-' || id, id, lane, 1, 'todo_ticked', ?, ? FROM jobs WHERE id = ?")
      .bind(state, new Date(t0).toISOString(), jobId).run();

  it.each([1, 3])("waits for a running recheck of a section job, then ends with its check (%i sections left)", async (left) => {
    const id = await finished("managed");
    if (left === 1) await env.DB.prepare("UPDATE project_sections SET skipped_at = ? WHERE project_id = ? AND key != 'b'").bind(new Date(t0).toISOString(), id).run();
    const b = (await sectionJobs(id)).find((j) => j.section_key === "b")!.id;
    await recheck(b, "checking");
    await projectsLoop(env.DB, t0 + 3 * TICK);
    expect(await getProject(id)).toMatchObject({ state: "active", verify_requested_at: null });
    expect(await checks(id)).toEqual([{ job_id: b, trigger: "todo_ticked", state: "checking" }]);

    await env.DB.prepare("UPDATE job_checks SET state = 'settled', outcome = 'confirmed' WHERE job_id = ?").bind(b).run();
    await projectsLoop(env.DB, t0 + 4 * TICK);
    expect((await getProject(id)).state).toBe("active");
    expect(await checks(id)).toEqual([{ job_id: b, trigger: "todo_ticked", state: "settled" }, { job_id: b, trigger: "done", state: "waiting" }]);
  });

  it("a recheck still waiting on the last job is the project's check", async () => {
    const id = await finished("managed");
    const b = (await sectionJobs(id)).find((j) => j.section_key === "b")!.id;
    await recheck(b, "waiting");
    await projectsLoop(env.DB, t0 + 3 * TICK);
    expect(await getProject(id)).toMatchObject({ verify_requested_at: new Date(t0 + 3 * TICK).toISOString() });
    expect(await checks(id)).toEqual([{ job_id: b, trigger: "todo_ticked", state: "waiting" }]);
  });

  it.each([["managed", 409], ["classic", 200]])("POST /finish before the loop saw the end: %s answers %i", async (mode, status) => {
    const id = await finished(mode);
    expect((await personCall("POST", `/projects/${id}/finish`, { proof: "ok" })).status).toBe(status);
    if (mode === "classic") return;
    await projectsLoop(env.DB, t0 + 3 * TICK);
    expect((await personCall("POST", `/projects/${id}/finish`, { proof: "ok" })).status).toBe(200);
    expect(await checks(id)).toHaveLength(1);
  });

  it("a classic project's end queues none: its jobs have their own checks", async () => {
    const id = await finished("classic");
    await projectsLoop(env.DB, t0 + 3 * TICK);
    expect(await checks(id)).toEqual([]);
  });
});
