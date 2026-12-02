import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { deviceCall, makeDevice, personCall } from "./helpers";

export interface Project {
  id: string; lane: string; title: string; drive: string; state: string; doc: string; doc_version: number; repos: string[];
  sections: { key: string; state: string; job: { id: string; state: string } | null }[];
  jobs: { id: string; state: string; project_role: string }[];
  changes: { kind: string; text: string; section_key: string | null; job_id: string | null }[];
  usage: { runs: number; cost_usd: number; input_tokens: number; output_tokens: number };
  usage_manual: { runs: number; cost_usd: number; input_tokens: number; output_tokens: number };
}
interface Job { id: string; state: string; drive: string; project_id: string; project_role: string; repo: string; related_repos: string[]; title: string; prompt: string }

let seq = 0;
const body = (extra: Record<string, unknown> = {}) => {
  const n = `${++seq}-${crypto.randomUUID().slice(0, 8)}`;
  return { lane: "work", title: `Proj ${n}`, proposal: "Build a big thing", repos: ["o/main", "o/side"], idempotency_key: `proj-${n}`, ...extra };
};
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

  it("step 2: a body with drive, an unknown key or no repos is 422", async () => {
    for (const bad of [body({ drive: "auto" }), body({ drive: "plan" }), body({ nope: 1 }), body({ repos: [] }), body({ repos: "o/r" })])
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

export const newProject = async (extra: Record<string, unknown> = {}) => (await (await personCall("POST", "/projects", body(extra))).json()) as Project;
export const sec = (key: string, depends_on: string[] = [], extra: Record<string, unknown> = {}) => ({ key, title: `T ${key}`, summary: `Do ${key}`, repo: "o/main", depends_on, ...extra });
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
