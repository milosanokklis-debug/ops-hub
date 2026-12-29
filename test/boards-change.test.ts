import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import worker from "../src/index";
import { changedBefore, consoleCall, consoleTurn, resetConsoles } from "./console-helpers";
import { countRows, deviceCall, deviceReq, makeDevice, personCall, personReq, type TestDevice } from "./helpers";
import { newProject } from "./project-helpers";

const db = env.DB;
const OLD = "2026-12-10T10:00:00.000Z";
let work: TestDevice;
let n = 0;

interface Row { state: string; priority: number; project_id: string | null; project_role: string | null; standing_board: string | null; updated_at: string }
const row = (id: string) => db.prepare("SELECT state, priority, project_id, project_role, standing_board, updated_at FROM jobs WHERE id = ?").bind(id).first<Row>();

/** A work job straight in D1: on project `project` with `role`, else on standing board `board`. */
async function job(s: { state?: string; note?: string; project?: string; role?: string; board?: string; lane?: string } = {}): Promise<string> {
  const id = `bc-${++n}`;
  await db.prepare(
    `INSERT INTO jobs (id, lane, repo, path, title, prompt, idempotency_key, drive, state, note, created_at, updated_at, flow, project_id, project_role, standing_board)
     VALUES (?1, ?2, 'o/r', '.', 'T', 'p', ?1, 'auto', ?3, ?4, ?5, ?5, 'v3', ?6, ?7, ?8)`,
  ).bind(id, s.lane ?? "work", s.state ?? "building", s.note ?? null, OLD, s.project ?? null, s.project ? s.role ?? "change" : null, s.project ? null : s.board ?? `general-${s.lane ?? "work"}`).run();
  return id;
}
const managed = (extra: Record<string, unknown> = {}) => newProject({ mode: "managed", goal: "G", ...extra });
const audit = async (id: string) => (await db.prepare("SELECT actor, text FROM job_progress WHERE job_id = ? ORDER BY rowid").bind(id).all<{ actor: string; text: string }>()).results;
const events = async (id: string) => (await db.prepare("SELECT type, actor FROM events WHERE subject_id = ? ORDER BY id").bind(id).all<{ type: string; actor: string }>()).results;
const changes = async (projectId: string, jobId: string) =>
  (await db.prepare("SELECT kind, actor, text FROM project_changes WHERE project_id = ? AND job_id = ? ORDER BY seq").bind(projectId, jobId).all<{ kind: string; actor: string; text: string }>()).results;
const refusal = async (r: Response) => [r.status, ((await r.json()) as { error: string }).error];
const priority = (id: string, p: unknown) => personCall("POST", `/jobs/${id}/priority`, { priority: p });
const move = (id: string, board: unknown) => personCall("POST", `/jobs/${id}/board`, { board_id: board });
const PERSON = expect.stringMatching(/^person:/);

/** A live owner turn on project `id`'s console. */
async function projectTurn(id: string): Promise<string> {
  await resetConsoles();
  const { terminal } = (await (await personCall("POST", `/projects/${id}/console`, {})).json()) as { terminal: number };
  await personCall("POST", `/consoles/work/messages?terminal=${terminal}`, { text: "go" });
  return ((await (await consoleCall(work, "POST", "/console/claim", { terminal })).json()) as { token: string }).token;
}

beforeAll(async () => {
  work = await makeDevice("work");
});

describe("POST /jobs/:id/priority (v3.104)", () => {
  it("a person changes it: the job, an event, the log with old, new and actor, and the project's change log", async () => {
    const p = await managed();
    const id = await job({ project: p.id });
    const r = await priority(id, 0);
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ id, priority: 0, board_id: p.id, state: "building" });
    expect(await row(id)).toMatchObject({ priority: 0, state: "building" });
    expect((await row(id))!.updated_at > OLD).toBe(true);
    expect(await events(id)).toEqual([{ type: "job.priority", actor: PERSON }]);
    const [entry] = await audit(id);
    expect(entry).toEqual({ actor: PERSON, text: `priority 2 -> 0 by ${entry.actor}` });
    expect(await changes(p.id, id)).toEqual([{ kind: "job", actor: PERSON, text: `job ${id} priority 2 -> 0` }]);
  });

  it("the same value answers 200 and writes nothing", async () => {
    const id = await job();
    expect((await priority(id, 2)).status).toBe(200);
    expect(await row(id)).toMatchObject({ priority: 2, updated_at: OLD });
    expect([await events(id), await audit(id)]).toEqual([[], []]);
  });

  it("a done, failed or cancelled job is 409, a dead one may change; a bad value is 422, an unknown job 404", async () => {
    for (const s of [{ state: "done" }, { state: "failed" }, { state: "failed", note: "cancelled: no" }]) {
      const id = await job(s);
      expect(await refusal(await priority(id, 1)), JSON.stringify(s)).toEqual([409, "bad_state"]);
      expect(await row(id)).toMatchObject({ priority: 2, updated_at: OLD });
    }
    expect((await priority(await job({ state: "dead" }), 1)).status).toBe(200);
    for (const bad of [4, "1", null, undefined]) expect((await priority(await job(), bad)).status).toBe(422);
    expect((await priority("nope", 1)).status).toBe(404);
  });
});

describe("POST /jobs/:id/board (v3.104)", () => {
  it("a person moves a job between a standing board and two projects; each project logs it and the job runs on", async () => {
    const [a, b] = [await managed(), await newProject()];
    const id = await job();
    const r = await move(id, a.id);
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ id, board_id: a.id, project_id: a.id, project_role: "change", state: "building" });
    expect(await row(id)).toMatchObject({ state: "building", project_id: a.id, project_role: "change", standing_board: null });
    expect((await row(id))!.updated_at > OLD).toBe(true);

    expect((await move(id, b.id)).status).toBe(200);
    expect((await move(id, "general-work")).status).toBe(200);
    expect(await row(id)).toMatchObject({ state: "building", project_id: null, project_role: null, standing_board: "general-work" });

    const steps = [["general-work", a.id], [a.id, b.id], [b.id, "general-work"]].map(([from, to]) => `${from} -> ${to}`);
    const log = await audit(id);
    expect(log).toEqual(steps.map((s) => ({ actor: PERSON, text: `board ${s} by ${log[0].actor}` })));
    expect((await events(id)).map((e) => e.type)).toEqual(["job.moved", "job.moved", "job.moved"]);
    const logged = async (p: string) => (await changes(p, id)).map((c) => c.text);
    expect(await logged(a.id)).toEqual([`job ${id} moved: board ${steps[0]}`, `job ${id} moved: board ${steps[1]}`]);
    expect(await logged(b.id)).toEqual([`job ${id} moved: board ${steps[1]}`, `job ${id} moved: board ${steps[2]}`]);
  });

  it("a running job keeps its holder and its lease", async () => {
    const id = await job();
    const lease = () => db.prepare("SELECT claimed_by, lease_expires_at, attempts FROM jobs WHERE id = ?").bind(id).first();
    await db.prepare("UPDATE jobs SET claimed_by = ?, lease_expires_at = '2099-01-01T00:00:00.000Z' WHERE id = ?").bind(work.id, id).run();
    const before = await lease();
    expect((await move(id, (await managed()).id)).status).toBe(200);
    expect((await priority(id, 0)).status).toBe(200);
    expect(await lease()).toEqual(before);
  });

  it("the same board answers 200 and writes nothing", async () => {
    const p = await managed();
    for (const [id, board] of [[await job(), "general-work"], [await job({ project: p.id, role: "section" }), p.id]]) {
      const before = await row(id);
      expect((await move(id, board)).status).toBe(200);
      expect(await row(id)).toEqual(before);
      expect([await events(id), await audit(id)]).toEqual([[], []]);
    }
  });

  it("a board of another lane is 403 wrong_lane, an unknown job or board 404, a bad body 422", async () => {
    const id = await job();
    for (const target of ["hub-fixes", (await newProject({ lane: "personal" })).id]) {
      expect(await refusal(await move(id, target))).toEqual([403, "wrong_lane"]);
    }
    expect((await move(id, "nope")).status).toBe(404);
    expect((await move("nope", "general-work")).status).toBe(404);
    expect((await move(id, undefined)).status).toBe(422);
    expect(await row(id)).toMatchObject({ standing_board: "general-work", updated_at: OLD });
  });

  it("409 for a plan or section job, a closed job, a workspace project and a done or archived target", async () => {
    const p = await managed();
    const space = await newProject({ kind: "workspace", repos: [] });
    const [done, archived] = [await managed(), await managed()];
    await db.batch([
      db.prepare("UPDATE projects SET state = 'done' WHERE id = ?").bind(done.id),
      db.prepare("UPDATE projects SET state = 'archived' WHERE id = ?").bind(archived.id),
    ]);
    const cases: [string, string][] = [
      [await job({ project: p.id, role: "plan" }), "general-work"],
      [await job({ project: p.id, role: "section" }), "general-work"],
      [await job({ project: space.id }), "general-work"],
      [await job(), space.id],
      [await job(), done.id],
      [await job(), archived.id],
    ];
    for (const state of ["done", "failed", "dead"]) cases.push([await job({ state }), p.id]);
    for (const [i, [id, target]] of cases.entries()) {
      const before = await row(id);
      expect(await refusal(await move(id, target)), `case ${i}`).toEqual([409, "bad_state"]);
      expect(await row(id)).toEqual(before);
      expect(await audit(id)).toEqual([]);
    }
  });
});

describe("who may change a job's priority or board (v3.104)", () => {
  it("a device: standing boards and managed projects of its own lane, never a classic project or another lane", async () => {
    const [m, classic] = [await managed(), await newProject()];
    const set = (id: string, d = work) => deviceCall(d, "POST", `/jobs/${id}/priority`, { priority: 1 });
    const go = (id: string, board: string, d = work) => deviceCall(d, "POST", `/jobs/${id}/board`, { board_id: board });
    const [loose, own, old] = [await job(), await job({ project: m.id }), await job({ project: classic.id })];

    expect((await set(loose)).status).toBe(200);
    expect((await audit(loose))[0]).toEqual({ actor: `device:${work.id}`, text: `priority 2 -> 1 by device:${work.id}` });
    expect((await set(own)).status).toBe(200);
    expect((await go(loose, m.id)).status).toBe(200);
    expect((await go(loose, "general-work")).status).toBe(200);

    expect(await refusal(await set(old))).toEqual([403, "forbidden"]);
    expect(await refusal(await go(old, "general-work"))).toEqual([403, "forbidden"]);
    expect(await refusal(await go(loose, classic.id))).toEqual([403, "forbidden"]);
    const other = await makeDevice("personal");
    expect(await refusal(await set(loose, other))).toEqual([403, "wrong_lane"]);
    expect(await refusal(await go(loose, "general-personal", other))).toEqual([403, "wrong_lane"]);
    expect(await row(old)).toMatchObject({ priority: 2, project_id: classic.id, updated_at: OLD });
    expect(await row(loose)).toMatchObject({ priority: 1, standing_board: "general-work" });
  });

  it("a device cannot move a job the owner has not approved yet into an AUTO project, which would approve it", async () => {
    const [auto, plan] = [await managed(), await managed()];
    await db.prepare("UPDATE projects SET state = 'active', drive = 'auto' WHERE id = ?").bind(auto.id).run();
    const go = (id: string, board: string) => deviceCall(work, "POST", `/jobs/${id}/board`, { board_id: board });
    for (const state of ["draft", "qualifying", "needs_answers", "awaiting_approval"]) {
      const waiting = await job({ state });
      expect(await refusal(await go(waiting, auto.id)), state).toEqual([403, "forbidden"]);
      expect(await row(waiting)).toMatchObject({ standing_board: "general-work", updated_at: OLD });
      expect((await go(waiting, plan.id)).status, state).toBe(200);
    }
    expect((await go(await job(), auto.id)).status).toBe(200);
    expect((await move(await job({ state: "awaiting_approval" }), auto.id)).status).toBe(200);
  });

  it("the lane console: only in an owner turn, on any job of its lane", async () => {
    const classic = await newProject();
    const id = await job({ project: classic.id });
    const both = async (token: string) => [
      await consoleCall(work, "POST", `/console/jobs/${id}/priority`, { priority: 0 }, token),
      await consoleCall(work, "POST", `/console/jobs/${id}/board`, { board_id: "general-work" }, token),
    ];
    for (const r of await both(await consoleTurn(work, "event"))) expect(await refusal(r)).toEqual([403, "forbidden"]);
    expect(await row(id)).toMatchObject({ priority: 2, project_id: classic.id, updated_at: OLD });

    const owner = await consoleTurn(work);
    for (const r of await both(owner)) expect(r.status).toBe(200);
    expect(await row(id)).toMatchObject({ priority: 0, standing_board: "general-work" });
    expect((await audit(id)).map((a) => a.actor)).toEqual(["console:work", "console:work"]);
    const personal = await job({ lane: "personal" });
    expect(await refusal(await consoleCall(work, "POST", `/console/jobs/${personal}/board`, { board_id: "general-personal" }, owner))).toEqual([403, "wrong_lane"]);
  });

  it("the lane console cannot move a job the owner has not approved yet into a project that approves itself (v3.112)", async () => {
    const [auto, started, limited] = [await newProject(), await managed(), await managed()];
    await db.batch([
      db.prepare("UPDATE projects SET state = 'active', drive = 'auto' WHERE id = ?").bind(auto.id),
      db.prepare("UPDATE projects SET state = 'active' WHERE id = ?").bind(started.id),
      db.prepare("UPDATE projects SET limits = '{\"version\":1,\"rules\":{},\"notes\":[]}' WHERE id = ?").bind(limited.id),
    ]);
    const token = await consoleTurn(work);
    const go = (id: string, board: string) => consoleCall(work, "POST", `/console/jobs/${id}/board`, { board_id: board }, token);
    for (const state of ["draft", "qualifying", "needs_answers", "awaiting_approval"]) {
      for (const target of [auto, started, limited]) {
        const id = await job({ state });
        const before = await row(id);
        const r = await go(id, target.id);
        expect(r.status, state).toBe(403);
        const e = (await r.json()) as { error: string; detail: string };
        expect(e.error).toBe("forbidden");
        expect(e.detail).toMatch(/drive plan.*approve it outside the project.*then move it/);
        expect(await row(id)).toEqual(before);
        expect([await events(id), await audit(id), await changes(target.id, id)]).toEqual([[], [], []]);
      }
      const plan = await job({ state });
      await db.prepare("UPDATE jobs SET drive = 'plan' WHERE id = ?").bind(plan).run();
      expect((await go(plan, auto.id)).status, state).toBe(200);
      expect(await row(plan)).toMatchObject({ state, project_id: auto.id });
      expect((await go(await job({ state }), (await newProject()).id)).status, state).toBe(200);
      expect((await go(await job({ state }), "general-work")).status, state).toBe(200);
      expect((await go(await job({ state, project: auto.id }), "general-work")).status, state).toBe(200);
    }
    for (const state of ["approved", "building"]) expect((await go(await job({ state }), auto.id)).status, state).toBe(200);
  });

  it("the lane console's move holds only while the target still does not approve itself; a person's holds (v3.112)", async () => {
    const start = (id: string) => db.prepare("UPDATE projects SET drive = 'auto' WHERE id = ?").bind(id).run();
    const token = await consoleTurn(work);
    const race = async (change: () => Promise<unknown>, req: Request) => {
      const ctx = createExecutionContext();
      const r = await worker.fetch(req, { ...env, DB: changedBefore(/^UPDATE jobs SET project_id/, change) }, ctx);
      await waitOnExecutionContext(ctx);
      return r;
    };
    const [a, b] = [await newProject(), await newProject()];
    const [mine, his, plan] = [await job({ state: "awaiting_approval" }), await job({ state: "awaiting_approval" }), await job({ state: "awaiting_approval" })];
    const consoleMove = async (id: string) => {
      const req = await deviceReq(work, "POST", `/console/jobs/${id}/board`, { board_id: a.id });
      req.headers.set("X-Console-Token", token);
      return req;
    };
    expect(await refusal(await race(() => start(a.id), await consoleMove(mine)))).toEqual([409, "bad_state"]);
    expect(await row(mine)).toMatchObject({ project_id: null, standing_board: "general-work", updated_at: OLD });
    // A PLAN job may enter the project, which now approves itself, but not when it turns AUTO on the way.
    const drive = (d: string) => db.prepare("UPDATE jobs SET drive = ? WHERE id = ?").bind(d, plan).run();
    await drive("plan");
    expect(await refusal(await race(() => drive("auto"), await consoleMove(plan)))).toEqual([409, "bad_state"]);
    expect(await row(plan)).toMatchObject({ project_id: null, updated_at: OLD });
    expect((await race(() => start(b.id), await personReq("POST", `/jobs/${his}/board`, { board_id: b.id }))).status).toBe(200);
  });

  it("the lane console's move: 409 for a done, archived or workspace project, 403 in an event turn or to another lane (v3.112)", async () => {
    const [done, archived, space] = [await managed(), await newProject(), await newProject({ kind: "workspace", repos: [] })];
    await db.batch([
      db.prepare("UPDATE projects SET state = 'done' WHERE id = ?").bind(done.id),
      db.prepare("UPDATE projects SET state = 'archived' WHERE id = ?").bind(archived.id),
    ]);
    const id = await job();
    const go = async (board: string, token: string) => refusal(await consoleCall(work, "POST", `/console/jobs/${id}/board`, { board_id: board }, token));
    expect(await go((await newProject()).id, await consoleTurn(work, "event"))).toEqual([403, "forbidden"]);
    const token = await consoleTurn(work);
    for (const p of [done, archived, space]) expect(await go(p.id, token)).toEqual([409, "bad_state"]);
    expect(await go((await newProject({ lane: "personal" })).id, token)).toEqual([403, "wrong_lane"]);
    expect(await row(id)).toMatchObject({ standing_board: "general-work", updated_at: OLD });
  });

  it("a project console sets the priority of its own project's jobs and moves none", async () => {
    const p = await managed();
    const [own, loose] = [await job({ project: p.id }), await job()];
    const token = await projectTurn(p.id);
    expect((await consoleCall(work, "POST", `/console/jobs/${own}/priority`, { priority: 1 }, token)).status).toBe(200);
    expect(await refusal(await consoleCall(work, "POST", `/console/jobs/${loose}/priority`, { priority: 1 }, token))).toEqual([403, "wrong_project"]);
    for (const [id, board] of [[own, "general-work"], [loose, p.id]]) {
      expect(await refusal(await consoleCall(work, "POST", `/console/jobs/${id}/board`, { board_id: board }, token))).toEqual([403, "wrong_project"]);
    }
    expect(await row(own)).toMatchObject({ project_id: p.id });
  });
});

it("a classic project and its jobs read as before when other jobs change (v3.104)", async () => {
  const p = await newProject();
  await job({ project: p.id });
  const reads = async () => {
    const all = [];
    for (const path of [`/projects/${p.id}`, "/projects?lane=work", `/jobs/${p.jobs[0].id}`]) all.push(await (await personCall("GET", path)).json());
    return [all[0], (all[1] as { id: string }[]).find((x) => x.id === p.id), all[2]];
  };
  const before = await reads();
  const total = await countRows("project_changes", "project_id = ?", p.id);
  const id = await job();
  await priority(id, 0);
  await move(id, (await managed()).id);
  expect(await reads()).toEqual(before);
  expect(await countRows("project_changes", "project_id = ?", p.id)).toBe(total);
});

describe("a new job has a board its lane's PM can work on", () => {
  it.each([
    ["personal", undefined, "general-personal"], ["work", undefined, "general-work"], ["hub", undefined, "general-hub"],
    ["hub", 0, "hub-fixes"], ["hub", 1, "hub-fixes"], ["hub", 2, "general-hub"], ["hub", 3, "agent-improvement"],
  ] as const)("%s, priority %s: on %s, and a device of the lane reads the board with the job and logs on it", async (lane, p, board) => {
    const made = await personCall("POST", "/jobs", {
      lane, repo: "milosanokklis-debug/ops-hub", path: ".", title: "T", prompt: "P", idempotency_key: `new-${++n}`, ...(p === undefined ? {} : { priority: p }),
    });
    expect(made.status).toBe(201);
    const { id, board_id } = (await made.json()) as { id: string; board_id: string };
    expect(board_id).toBe(board);
    const d = await makeDevice(lane);
    const view = (await (await deviceCall(d, "GET", `/boards/${board}`)).json()) as { board: { lane: string }; jobs: Record<string, { id: string }[]> };
    expect(view.board.lane).toBe(lane);
    expect(Object.values(view.jobs).flat().map((j) => j.id)).toContain(id);
    expect((await deviceCall(d, "POST", `/boards/${board}/log`, { text: "manager: note: seen" })).status).toBe(201);
  });
});
