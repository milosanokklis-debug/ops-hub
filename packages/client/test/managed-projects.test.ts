import { expect, it } from "vitest";
import { deviceClient, generateDeviceKeys, personClient, type Job, type Project } from "../src/index.js";

const BASE = "https://hub.example";

/** A hub that answers each call with the next of `answers`. */
function hub(...answers: unknown[]) {
  const seen: [string, unknown][] = [];
  const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const r = new Request(input, init);
    const text = await r.text();
    seen.push([`${r.method} ${new URL(r.url).pathname}`, text ? JSON.parse(text) : undefined]);
    return Response.json(answers.shift());
  }) as typeof globalThis.fetch;
  return { fetch, seen };
}

it("v3.103 sends mode, goal and priority and reads them back", async () => {
  const h = hub({ id: "p1", mode: "managed", goal: "Ship it" }, { id: "p1", mode: "classic", goal: "Ship it" }, { id: "j1", priority: 0, board_id: "hub-fixes" }, { id: "j2", priority: 1, board_id: "p1" }, { id: "p1", goal: "New" });
  const me = personClient({ baseUrl: BASE, fetch: h.fetch });
  const project = { lane: "hub" as const, title: "T", proposal: "P", idempotency_key: "k", mode: "managed" as const, goal: "Ship it" };
  const job = { lane: "hub" as const, path: ".", title: "T", prompt: "P", idempotency_key: "k", priority: 0 as const };
  const projectJob = { title: "T", prompt: "P", idempotency_key: "k", priority: 1 as const };

  expect(await me.createProject(project)).toMatchObject({ mode: "managed", goal: "Ship it" });
  expect(await me.patchProject("p 1", { mode: "classic" })).toMatchObject({ mode: "classic" });
  expect(await me.createJob(job)).toMatchObject({ priority: 0, board_id: "hub-fixes" });
  expect(await me.createProjectJob("p1", projectJob)).toMatchObject({ priority: 1, board_id: "p1" });
  const { privateKey } = await generateDeviceKeys();
  expect(await deviceClient({ baseUrl: BASE, deviceId: "d1", privateKey, fetch: h.fetch }).patchProject("p1", { goal: "New" })).toMatchObject({ goal: "New" });
  expect(h.seen).toEqual([
    ["POST /v1/projects", project],
    ["PATCH /v1/projects/p%201", { mode: "classic" }],
    ["POST /v1/jobs", job],
    ["POST /v1/projects/p1/jobs", projectJob],
    ["PATCH /d/v1/projects/p1", { goal: "New" }],
  ]);
});

it("v3.103 a project and a job of an older hub lack the new fields", async () => {
  const me = personClient({ baseUrl: BASE, fetch: hub({ id: "p1", title: "T" }, { id: "j1", title: "T" }).fetch });
  const p: Project = await me.getProject("p1");
  const j: Job = await me.getJob("j1");
  expect([p.title, p.mode, p.goal, j.title, j.priority, j.board_id]).toEqual(["T", undefined, undefined, "T", undefined, undefined]);
});
