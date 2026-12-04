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

async function activeProject(sections: unknown[]) {
  const p = await newProject();
  expect((await personCall("PUT", `/projects/${p.id}/sections`, { sections })).status).toBe(200);
  expect((await personCall("POST", `/projects/${p.id}/state`, { state: "active" })).status).toBe(200);
  return p;
}

describe("v3.27 project ordering loop", () => {
  it("step 5: starts one section at a time in dependency order, logs each finish once, and finishes the project", async () => {
    const p = await activeProject([sec("a"), sec("b", ["a"]), sec("c")]);
    const manual = await personCall("POST", `/projects/${p.id}/jobs`, { title: "Manual", prompt: "p", idempotency_key: `man-${p.id}` });
    expect(manual.status).toBe(201);
    await tick(t0);
    await tick(t0 + 1000);
    const first = await sectionJobs(p.id);
    expect(first).toHaveLength(1);
    const a = await job(first[0].id);
    expect(a).toMatchObject({ state: "qualifying", project_role: "section", section_key: "a", title: `${p.title}: T a`, drive: "plan", created_by: "service:hub", lane: "work", repo: "o/main" });
    expect(a.prompt).toContain("Do a");
    expect(a.prompt).toContain(`Project: ${p.id}`);
    expect(a.prompt).toContain("Section: a");
    expect(logged(await getProject(p.id), "section a started as job")).toBe(1);

    await setJob(a.id, "done");
    await tick(t0 + 60_000);
    const second = await sectionJobs(p.id);
    expect(second).toHaveLength(2);
    await tick(t0 + 120_000);
    await tick(t0 + 180_000);
    let got = await getProject(p.id);
    expect(logged(got, "section a done")).toBe(1);
    expect(await sectionJobs(p.id)).toHaveLength(2);

    for (const j of second) await setJob(j.id, "done");
    await tick(t0 + 240_000);
    for (const j of await sectionJobs(p.id)) await setJob(j.id, "done");
    await tick(t0 + 300_000);
    await tick(t0 + 360_000);
    got = await getProject(p.id);
    expect(got.sections.map((s) => s.state)).toEqual(["done", "done", "done"]);
    expect(got.state).toBe("done");
    expect(await sectionJobs(p.id)).toHaveLength(3);
    expect(got.changes.filter((c) => c.kind === "scope" && c.text.includes("done"))).toHaveLength(1);
  });

  it("step 5: a cancelled section never starts its dependents until retry or skip", async () => {
    const p = await activeProject([sec("a"), sec("b", ["a"])]);
    await tick(t0);
    const started = await sectionJobs(p.id);
    expect(started).toHaveLength(1);
    const [a] = started;
    await setJob(a.id, "failed", "cancelled");
    await tick(t0 + 60_000);
    await tick(t0 + 120_000);
    let got = await getProject(p.id);
    expect(got.sections.map((s) => s.state)).toEqual(["failed", "blocked"]);
    expect(await sectionJobs(p.id)).toHaveLength(1);
    expect(logged(got, "section a failed")).toBe(1);

    expect((await personCall("POST", `/projects/${p.id}/sections/a/retry`, {})).status).toBe(200);
    await tick(t0 + 180_000);
    const again = (await sectionJobs(p.id)).filter((j) => j.id !== a.id);
    expect(again).toHaveLength(1);
    expect((await job(again[0].id)).section_key).toBe("a");
    await setJob(again[0].id, "failed");
    await tick(t0 + 240_000);
    expect((await personCall("POST", `/projects/${p.id}/sections/a/skip`, {})).status).toBe(200);
    await tick(t0 + 300_000);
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
    await tick(t0 + 60_000);
    await tick(t0 + 120_000);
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
    await tick(t0 + 60_000);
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
