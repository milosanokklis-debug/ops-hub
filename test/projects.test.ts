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
