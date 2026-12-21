import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { makeDevice, personCall, type TestDevice } from "./helpers";
import { consoleCall, consoleTurn, resetConsoles } from "./console-helpers";
import { newProject, type Project } from "./project-helpers";

interface View { lane: string; terminal: number; name: string; project_id: string | null; pending: { owner: boolean } }

const hubProject = (extra: Record<string, unknown> = {}) => newProject({ lane: "hub", repos: ["milosanokklis-debug/ops-hub"], ...extra });

beforeEach(async () => {
  await resetConsoles();
});

describe("project console terminals (v3.76)", () => {
  it("opens once per project above the lane terminals, outside the lane's list and cap", async () => {
    for (let i = 0; i < 2; i++) expect((await personCall("POST", "/consoles/hub/terminals", {})).status).toBe(201);
    const p: Project = await hubProject({ title: "A project with a rather long title that goes past forty" });
    expect((await personCall("GET", `/projects/${p.id}/console`)).status).toBe(404);
    const a = await personCall("POST", `/projects/${p.id}/console`, {});
    expect(a.status).toBe(201);
    const first = (await a.json()) as View;
    const b = await personCall("POST", `/projects/${p.id}/console`, {});
    expect(b.status).toBe(200);
    const again = (await b.json()) as View;
    expect(again.terminal).toBe(first.terminal);
    expect(first).toMatchObject({ lane: "hub", terminal: 4, project_id: p.id, name: "A project with a rather long title that " });
    expect(((await (await personCall("GET", `/projects/${p.id}/console`)).json()) as View).terminal).toBe(4);

    const list = (await (await personCall("GET", "/consoles/hub/terminals")).json()) as View[];
    expect(list.map((t) => t.terminal)).toEqual([1, 2, 3]);
    expect((await personCall("POST", "/consoles/hub/terminals", {})).status).toBe(409);

    expect((await personCall("POST", `/consoles/hub/messages?terminal=4`, { text: "hi" })).status).toBe(201);
    const row = await env.DB.prepare("SELECT owner_waiting_at FROM consoles WHERE lane = 'hub' AND terminal = 4").first<{ owner_waiting_at: string | null }>();
    expect(row?.owner_waiting_at).not.toBeNull();
    const close = await personCall("POST", "/consoles/hub/terminals/4/close", {});
    expect(close.status).toBe(409);
    expect(((await close.json()) as { error: string }).error).toBe("project_console");
  });

  it("an unknown project is 404", async () => {
    expect((await personCall("POST", "/projects/nope/console", {})).status).toBe(404);
  });
});

/** A live owner turn on project `id`'s console, claimed by device `d`. */
async function projectTurn(d: TestDevice, id: string): Promise<{ token: string; terminal: number; claim: Record<string, unknown> }> {
  const { terminal } = (await (await personCall("POST", `/projects/${id}/console`, {})).json()) as View;
  await personCall("POST", `/consoles/${d.lane}/messages?terminal=${terminal}`, { text: "go" });
  const r = await consoleCall(d, "POST", "/console/claim", { terminal });
  expect(r.status).toBe(200);
  const claim = (await r.json()) as { token: string };
  return { token: claim.token, terminal, claim };
}

let k = 0;
const jobBody = (extra: Record<string, unknown> = {}) => ({ lane: "work", path: "-", title: "From the console", prompt: "Do it", idempotency_key: `pc-${++k}-${crypto.randomUUID()}`, ...extra });

describe("project-scoped console turns (v3.76)", () => {
  let w: TestDevice;
  beforeEach(async () => {
    w = await makeDevice("work");
  });

  it("pending names the project; a turn creates jobs in its project, schedules it, and is refused on other jobs", async () => {
    const a = await newProject();
    const b = await newProject();
    const { token, terminal, claim } = await projectTurn(w, a.id);
    expect(claim).toMatchObject({ project_id: a.id, project_title: a.title });
    const pend = (await (await consoleCall(w, "GET", "/console/pending")).json()) as { terminals: { terminal: number; project_id: string | null }[] };
    expect(pend.terminals.find((t) => t.terminal === 1)?.project_id).toBeNull();
    expect(pend.terminals.find((t) => t.terminal === terminal)?.project_id).toBe(a.id);

    const made = await consoleCall(w, "POST", "/console/jobs", jobBody({ repo: "o/main" }), token);
    expect(made.status).toBe(201);
    const job = (await made.json()) as { id: string; project_id: string; project_role: string; created_by: string };
    expect(job).toMatchObject({ project_id: a.id, project_role: "change", created_by: "console:work" });

    const other = (await (await personCall("POST", `/projects/${b.id}/jobs`, { title: "B job", prompt: "x", idempotency_key: `b-${k}` })).json()) as { id: string };
    const cancel = await consoleCall(w, "POST", `/console/jobs/${other.id}/cancel`, {}, token);
    expect(cancel.status).toBe(403);
    expect(((await cancel.json()) as { error: string }).error).toBe("wrong_project");
    expect((await consoleCall(w, "POST", `/console/jobs/${job.id}/cancel`, {}, token)).status).toBe(200);

    const loose = (await (await personCall("POST", "/jobs", { ...jobBody(), repo: "o/main" })).json()) as { id: string };
    expect((await consoleCall(w, "GET", `/console/jobs/${loose.id}`, undefined, token)).status).toBe(403);

    const sched = { cadence: "daily", at_hhmm: "08:00", title: "Daily check", prompt: "Look" };
    expect((await consoleCall(w, "POST", `/console/projects/${a.id}/schedules`, sched, token)).status).toBe(201);
    expect((await consoleCall(w, "POST", `/console/projects/${b.id}/schedules`, sched, token)).status).toBe(403);
    const rows = await env.DB.prepare("SELECT title FROM project_schedules WHERE project_id = ?").bind(a.id).all();
    expect(rows.results).toEqual([{ title: "Daily check" }]);
  });

  it("a turn lists only its project's jobs and project, and makes no other project or job outside it", async () => {
    const a = await newProject();
    const b = await newProject();
    await personCall("POST", `/projects/${b.id}/jobs`, { title: "B job", prompt: "x", idempotency_key: `bl-${++k}` });
    const { token } = await projectTurn(w, a.id);
    const made = (await (await consoleCall(w, "POST", "/console/jobs", jobBody({ repo: "o/main" }), token)).json()) as { id: string };

    const jobs = (await (await consoleCall(w, "GET", "/console/jobs", undefined, token)).json()) as { id: string; project_id: string | null }[];
    expect(jobs.map((j) => j.id)).toContain(made.id);
    expect(jobs.every((j) => j.project_id === a.id)).toBe(true);
    const projects = (await (await consoleCall(w, "GET", "/console/projects", undefined, token)).json()) as { id: string }[];
    expect(projects.map((p) => p.id)).toEqual([a.id]);

    const np = await consoleCall(w, "POST", "/console/projects", { lane: "work", title: "New", proposal: "x", idempotency_key: `np-${k}` }, token);
    expect(np.status).toBe(403);
    expect(((await np.json()) as { error: string }).error).toBe("wrong_project");
    const audit = await consoleCall(w, "POST", "/admin/auditors/hub-improver/test", { all: true }, token);
    expect(audit.status).toBe(403);
    expect(((await audit.json()) as { error: string }).error).toBe("wrong_project");
  });

  it("pending lists a project console only while it is busy (owner waiting or a turn), so idle ones read no rows", async () => {
    const a = await newProject();
    const { terminal } = (await (await personCall("POST", `/projects/${a.id}/console`, {})).json()) as View;
    const listed = async () => ((await (await consoleCall(w, "GET", "/console/pending")).json()) as { terminals: { terminal: number }[] }).terminals.map((t) => t.terminal);
    expect(await listed()).toEqual([1]);
    await personCall("POST", `/consoles/work/messages?terminal=${terminal}`, { text: "go" });
    expect(await listed()).toEqual([1, terminal]);
  });

  it("GET /console/project reads the turn's project and POST /console/project/changes logs a note; a lane turn is 409", async () => {
    const a = await newProject();
    const { token } = await projectTurn(w, a.id);
    const note = await consoleCall(w, "POST", "/console/project/changes", { text: "found https://x.test/doc" }, token);
    expect(note.status).toBe(201);
    const r = await consoleCall(w, "GET", "/console/project", undefined, token);
    expect(r.status).toBe(200);
    const p = (await r.json()) as Project & { schedules: unknown[] };
    expect(p.id).toBe(a.id);
    expect(p.schedules).toEqual([]);
    expect(p.changes.at(-1)).toMatchObject({ kind: "note", text: "found https://x.test/doc", actor: "console:work" });

    const lt = await consoleTurn(w);
    expect((await consoleCall(w, "GET", "/console/project", undefined, lt)).status).toBe(409);
    expect((await consoleCall(w, "POST", "/console/project/changes", { text: "x" }, lt)).status).toBe(409);
  });
});

describe("7deb91f6: a project console's create is always linked to its project", () => {
  let w: TestDevice;
  beforeEach(async () => {
    w = await makeDevice("work");
  });
  const row = (id: string) => env.DB.prepare("SELECT project_id, project_role, title FROM jobs WHERE id = ?").bind(id).first<{ project_id: string | null; project_role: string | null; title: string }>();
  type Job = { id: string; project_id: string | null; project_role: string | null };

  it("links the job on every turn, also a second turn after a reset", async () => {
    const p = await newProject();
    const first = await projectTurn(w, p.id);
    const a = await consoleCall(w, "POST", "/console/jobs", jobBody({ repo: "o/main" }), first.token);
    expect(a.status).toBe(201);
    const ja = (await a.json()) as Job;
    expect(ja).toMatchObject({ project_id: p.id, project_role: "change" });
    expect(await row(ja.id)).toMatchObject({ project_id: p.id, project_role: "change" });
    expect((await consoleCall(w, "POST", "/console/finish", { outcome: "done" }, first.token)).status).toBe(200);
    expect((await personCall("POST", `/consoles/work/reset?terminal=${first.terminal}`, {})).status).toBe(200);

    const second = await projectTurn(w, p.id);
    expect(second.terminal).toBe(first.terminal);
    const b = await consoleCall(w, "POST", "/console/jobs", jobBody({ repo: "o/main" }), second.token);
    expect(b.status).toBe(201);
    const jb = (await b.json()) as Job;
    expect(await row(jb.id)).toMatchObject({ project_id: p.id, project_role: "change" });
  });

  it("answers 409 idempotency_conflict when the key belongs to a job outside the project, and changes nothing", async () => {
    const p = await newProject();
    const body = jobBody({ repo: "o/main" });
    const lane = await consoleCall(w, "POST", "/console/jobs", body, await consoleTurn(w));
    expect(lane.status).toBe(201);
    const laneJob = (await lane.json()) as Job;
    expect(laneJob.project_id).toBeNull();
    const before = await env.DB.prepare("SELECT COUNT(*) AS n FROM events").first<{ n: number }>();

    const { token } = await projectTurn(w, p.id);
    const r = await consoleCall(w, "POST", "/console/jobs", { ...body, title: "From the project" }, token);
    expect(r.status).toBe(409);
    expect(((await r.json()) as { error: string }).error).toBe("idempotency_conflict");
    expect(await row(laneJob.id)).toEqual({ project_id: null, project_role: null, title: body.title });
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM jobs WHERE idempotency_key = ?").bind(body.idempotency_key).first<{ n: number }>())?.n).toBe(1);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM events").first<{ n: number }>()).toEqual(before);
  });

  it("a device or lane-console retry with the same key still gets the existing row", async () => {
    const body = jobBody({ repo: "o/main" });
    const t = await consoleTurn(w);
    const a = await consoleCall(w, "POST", "/console/jobs", body, t);
    expect(a.status).toBe(201);
    const again = await consoleCall(w, "POST", "/console/jobs", body, t);
    expect(again.status).toBe(200);
    expect(((await again.json()) as Job).id).toBe(((await a.json()) as Job).id);

    const dbody = { ...jobBody({ repo: "o/main" }), flow: "v3" };
    const d1 = await consoleCall(w, "POST", "/jobs", dbody);
    expect(d1.status).toBe(201);
    const d2 = await consoleCall(w, "POST", "/jobs", dbody);
    expect(d2.status).toBe(200);
    expect(((await d2.json()) as Job).id).toBe(((await d1.json()) as Job).id);
  });

  it("still refuses project_id and project_role in the create body", async () => {
    const p = await newProject();
    const { token } = await projectTurn(w, p.id);
    for (const k of ["project_id", "project_role"]) {
      const r = await consoleCall(w, "POST", "/console/jobs", jobBody({ repo: "o/main", [k]: "x" }), token);
      expect(r.status).toBe(422);
    }
  });
});

describe("26666eca: the owner's message on a project console ends in a job of that project", () => {
  it("project console job lands in its project end to end", async () => {
    const w = await makeDevice("work");
    const p = await newProject();
    const other = await newProject();
    const { terminal } = (await (await personCall("POST", `/projects/${p.id}/console`, {})).json()) as View;
    expect((await personCall("POST", `/consoles/work/messages?terminal=${terminal}`, { text: "make a job" })).status).toBe(201);

    const pend = (await (await consoleCall(w, "GET", "/console/pending")).json()) as { terminals: { terminal: number; project_id: string | null; turn: string | null }[] };
    expect(pend.terminals.find((t) => t.terminal === terminal)).toMatchObject({ project_id: p.id, turn: "owner" });
    const claim = (await (await consoleCall(w, "POST", "/console/claim", { terminal })).json()) as { token: string; project_id: string; kind: string };
    expect(claim).toMatchObject({ project_id: p.id, kind: "owner" });

    const made = await consoleCall(w, "POST", "/console/jobs", jobBody({ repo: "o/main" }), claim.token);
    expect(made.status).toBe(201);
    const job = (await made.json()) as { id: string; project_id: string; project_role: string };
    expect(job).toMatchObject({ project_id: p.id, project_role: "change" });
    const page = (await (await personCall("GET", `/projects/${p.id}`)).json()) as { jobs: { id: string; project_role: string }[] };
    expect(page.jobs.find((j) => j.id === job.id)).toMatchObject({ project_role: "change" });

    const theirs = (await (await personCall("POST", `/projects/${other.id}/jobs`, { title: "Other", prompt: "x", idempotency_key: `o-${++k}` })).json()) as { id: string };
    const r = await consoleCall(w, "GET", `/console/jobs/${theirs.id}`, undefined, claim.token);
    expect(r.status).toBe(403);
    expect(((await r.json()) as { error: string }).error).toBe("wrong_project");
  });
});
