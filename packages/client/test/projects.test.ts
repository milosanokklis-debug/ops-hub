import { describe, expect, it } from "vitest";
import { deviceClient, generateDeviceKeys, personClient } from "../src/index.js";
import type { Project, ProjectSummary } from "../src/types.js";

interface Seen { method: string; url: string; body: string }

function fakeFetch() {
  const seen: Seen[] = [];
  const f = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init);
    seen.push({ method: req.method, url: req.url, body: await req.text() });
    return Response.json({ ok: 1 });
  }) as typeof fetch;
  return { f, seen };
}

const BASE = "https://hub.example";
const call = (s: Seen) => [`${s.method} ${new URL(s.url).pathname}${new URL(s.url).search}`, s.body ? JSON.parse(s.body) : undefined];
const SECTION = { key: "a", title: "A", summary: "Do A", repo: "o/r", depends_on: [] };

describe("v3.27 project calls", () => {
  it("step 7: the person client sends every project call with the contract method, path and body", async () => {
    const { f, seen } = fakeFetch();
    const c = personClient({ baseUrl: BASE, fetch: f });
    await c.createProject({ lane: "work", title: "P", proposal: "Build", repos: ["o/r"], idempotency_key: "k" });
    await c.listProjects();
    await c.listProjects({ lane: "work", state: "active" });
    await c.getProject("p 1");
    await c.putProjectDoc("p1", { doc: "# D", base_version: 3, note: "n" });
    await c.setProjectSections("p1", [SECTION]);
    await c.setProjectState("p1", "paused");
    await c.retrySection("p1", "a");
    await c.skipSection("p1", "b");
    await c.createProjectJob("p1", { title: "Fix", prompt: "p", idempotency_key: "m1" });
    await c.addProjectChange("p1", { kind: "job", text: "merged", job_id: "j1" });
    expect(seen.map(call)).toEqual([
      ["POST /v1/projects", { lane: "work", title: "P", proposal: "Build", repos: ["o/r"], idempotency_key: "k" }],
      ["GET /v1/projects", undefined],
      ["GET /v1/projects?lane=work&state=active", undefined],
      ["GET /v1/projects/p%201", undefined],
      ["PUT /v1/projects/p1/doc", { doc: "# D", base_version: 3, note: "n" }],
      ["PUT /v1/projects/p1/sections", { sections: [SECTION] }],
      ["POST /v1/projects/p1/state", { state: "paused" }],
      ["POST /v1/projects/p1/sections/a/retry", {}],
      ["POST /v1/projects/p1/sections/b/skip", {}],
      ["POST /v1/projects/p1/jobs", { title: "Fix", prompt: "p", idempotency_key: "m1" }],
      ["POST /v1/projects/p1/changes", { kind: "job", text: "merged", job_id: "j1" }],
    ]);
  });

  it("step 9: no client changes a project's drive", () => {
    expect(personClient({ baseUrl: BASE, fetch: fakeFetch().f })).not.toHaveProperty("setProjectDrive");
  });

  it("step 7: the device client sends the project calls under /d/v1", async () => {
    const keys = await generateDeviceKeys();
    const { f, seen } = fakeFetch();
    const c = deviceClient({ baseUrl: BASE, deviceId: "dev-1", privateKey: keys.privateKey, fetch: f });
    await c.getProject("p1");
    await c.putProjectDoc("p1", { doc: "# D", base_version: 0 });
    await c.setProjectState("p1", "active");
    await c.addProjectChange("p1", { kind: "note", text: "hi" });
    expect(seen.map(call)).toEqual([
      ["GET /d/v1/projects/p1", undefined],
      ["PUT /d/v1/projects/p1/doc", { doc: "# D", base_version: 0 }],
      ["POST /d/v1/projects/p1/state", { state: "active" }],
      ["POST /d/v1/projects/p1/changes", { kind: "note", text: "hi" }],
    ]);
  });
});

describe("v3.39 start sections", () => {
  it("step 3: startSections posts the keys to /projects/:id/sections/start", async () => {
    const { f, seen } = fakeFetch();
    await personClient({ baseUrl: BASE, fetch: f }).startSections("p1", ["a", "b"]);
    expect(seen.map(call)).toEqual([["POST /v1/projects/p1/sections/start", { keys: ["a", "b"] }]]);
  });
});

describe("v3.87 project label", () => {
  it("setProjectLabel sends PATCH /projects/:id with only the label", async () => {
    const { f, seen } = fakeFetch();
    const c = personClient({ baseUrl: BASE, fetch: f });
    await c.setProjectLabel("p1", "done");
    await c.setProjectLabel("p 2", null);
    expect(seen.map(call)).toEqual([
      ["PATCH /v1/projects/p1", { label: "done" }],
      ["PATCH /v1/projects/p%202", { label: null }],
    ]);
  });
});

describe("v3.77 the done gate", () => {
  it("step 2: finishProject POSTs the proof to /projects/:id/finish; Project carries verify_requested_at and verified_at", async () => {
    const keys = await generateDeviceKeys();
    const { f, seen } = fakeFetch();
    const c = deviceClient({ baseUrl: BASE, deviceId: "dev-1", privateKey: keys.privateKey, fetch: f });
    await c.finishProject("p 1", "all green");
    expect(seen.map(call)).toEqual([["POST /d/v1/projects/p%201/finish", { proof: "all green" }]]);
    const gate: Pick<Project, "verify_requested_at" | "verified_at"> & Pick<ProjectSummary, "verify_requested_at" | "verified_at"> = { verify_requested_at: null, verified_at: "2026-12-19T00:00:00.000Z" };
    expect(gate.verified_at).toBe("2026-12-19T00:00:00.000Z");
  });
});

describe("v3.76 project consoles and workspaces", () => {
  it("the person client opens and reads a project's console; the turn reads its project and logs a note", async () => {
    const { f, seen } = fakeFetch();
    const c = personClient({ baseUrl: BASE, fetch: f });
    await c.createProject({ lane: "hub", kind: "workspace", title: "W", proposal: "Research", idempotency_key: "w" });
    await c.getProjectConsole("p 1");
    await c.openProjectConsole("p1");
    const d = deviceClient({ baseUrl: BASE, deviceId: "d1", privateKey: (await generateDeviceKeys()).privateKey, fetch: f }).consoleTurn("tok");
    await d.project();
    await d.projectNote("found it");
    expect(seen.map(call)).toEqual([
      ["POST /v1/projects", { lane: "hub", kind: "workspace", title: "W", proposal: "Research", idempotency_key: "w" }],
      ["GET /v1/projects/p%201/console", undefined],
      ["POST /v1/projects/p1/console", {}],
      ["GET /d/v1/console/project", undefined],
      ["POST /d/v1/console/project/changes", { text: "found it" }],
    ]);
  });
});
