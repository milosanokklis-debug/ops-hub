import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { deviceCall, makeDevice, personCall, type TestDevice } from "./helpers";
import { newProject } from "./project-helpers";

const db = env.DB;
const T = Date.parse("2026-12-10T10:00:00.000Z");
const at = (min: number) => new Date(T + min * 60_000).toISOString();
let work: TestDevice;
let hub: TestDevice;

interface JobSeed { state?: string; priority?: number; created?: number; closed?: string; note?: string; project?: string; role?: string; board?: string; lane?: string; title?: string; pr?: string }
/** A job straight in D1, on project `project` or standing board `board`. */
async function job(id: string, s: JobSeed): Promise<void> {
  const created = at(s.created ?? 0);
  await db.prepare(
    `INSERT INTO jobs (id, lane, repo, path, title, prompt, idempotency_key, state, note, priority, created_at, updated_at, closed_at, flow, project_id, project_role, standing_board, pr_url, pr_urls)
     VALUES (?1, ?2, 'o/r', '.', ?3, 'p', ?1, ?4, ?5, ?6, ?7, ?7, ?8, 'v3', ?9, ?10, ?11, ?12, json_array(?12))`,
  ).bind(id, s.lane ?? "work", s.title ?? `T ${id}`, s.state ?? "building", s.note ?? null, s.priority ?? 2, created, s.closed ?? null, s.project ?? null, s.project ? s.role ?? "change" : null, s.board ?? null, s.pr ?? "https://github.com/o/r/pull/1").run();
}
const question = (id: string, jobId: string, audience: string, answer: string | null = null) =>
  db.prepare("INSERT INTO questions (id, job_id, text, asked_at, audience, answer) VALUES (?, ?, 'q?', ?, ?, ?)").bind(id, jobId, at(1), audience, answer).run();
const flag = (id: string, jobId: string, kind: string, cleared: string | null = null) =>
  db.prepare("INSERT INTO job_flags (id, job_id, kind, reason, set_by, set_at, cleared_at) VALUES (?, ?, ?, 'r', 'x', ?, ?)").bind(id, jobId, kind, at(2), cleared).run();

type BoardJob = Record<string, unknown> & { id: string; state: string };
interface Board { board: Record<string, unknown>; jobs: Record<string, BoardJob[]> }
const ids = (b: Board) => Object.fromEntries(Object.entries(b.jobs).map(([state, jobs]) => [state, jobs.map((j) => j.id)]));
const read = async (r: Response) => {
  expect(r.status).toBe(200);
  return (await r.json()) as Board;
};

beforeAll(async () => {
  work = await makeDevice("work");
  hub = await makeDevice("hub");
});

describe("GET /boards/:id (v3.104)", () => {
  it("a project board: its jobs by read state, lowest priority then oldest first, with PR, questions, flags and times", async () => {
    const p = await newProject({ mode: "managed", goal: "Ship it", title: "Alpha" });
    await db.prepare("DELETE FROM jobs WHERE project_id = ?").bind(p.id).run();
    await job("a-late", { project: p.id, created: 3, priority: 1 });
    await job("a-early", { project: p.id, created: 1, priority: 1, role: "section" });
    await job("a-urgent", { project: p.id, created: 5, priority: 0 });
    await job("a-wait", { project: p.id, state: "awaiting_approval" });
    await job("a-done", { project: p.id, state: "done", closed: at(9) });
    await job("a-cancelled", { project: p.id, state: "failed", note: "cancelled: no", closed: at(8) });
    await job("a-dead", { project: p.id, state: "dead" });
    await job("a-other", { board: "general-work" });
    await question("q1", "a-early", "owner");
    await question("q2", "a-early", "steven");
    await question("q3", "a-early", "owner", "yes");
    await flag("f1", "a-early", "helpmee");
    await flag("f2", "a-early", "devops", at(3));
    await db.prepare("UPDATE jobs SET state = 'review', updated_at = ? WHERE id = 'a-early'").bind(at(7)).run();

    const b = await read(await personCall("GET", `/boards/${p.id}`));
    expect(b.board).toEqual({ id: p.id, lane: "work", kind: "project", name: "Alpha", mode: "managed", goal: "Ship it", state: "planning" });
    expect(ids(b)).toEqual({ building: ["a-urgent", "a-late"], review: ["a-early"], awaiting_approval: ["a-wait"], done: ["a-done"], cancelled: ["a-cancelled"], dead: ["a-dead"] });
    expect(b.jobs.review[0]).toEqual({
      id: "a-early", lane: "work", repo: "o/r", title: "T a-early", state: "review", pr_url: "https://github.com/o/r/pull/1", pr_urls: ["https://github.com/o/r/pull/1"],
      lease_expires_at: null, estimate: null, priority: 1, queue_priority: 1, queue_restarted: 0, waiting_since: null, board_id: p.id, open_questions: 2, flags: ["helpmee"], created_at: at(1), state_since: at(7), project_role: "section", scheduled: null,
    });
    expect(b.jobs.building[1].state_since).toBe(at(3));
    expect(await read(await deviceCall(work, "GET", `/boards/${p.id}`))).toEqual(b);
  });

  it("test_357b5ef1 a held draft carries its schedule, a plain draft null", async () => {
    const p = await newProject();
    await db.prepare("DELETE FROM jobs WHERE project_id = ?").bind(p.id).run();
    await job("h-first", { project: p.id, created: 1 });
    await job("h-timed", { project: p.id, state: "draft", created: 2 });
    await job("h-after", { project: p.id, state: "draft", created: 3 });
    await job("h-plain", { project: p.id, state: "draft", created: 4 });
    await db.prepare("UPDATE jobs SET start_at = ? WHERE id = 'h-timed'").bind(at(600)).run();
    await db.prepare("UPDATE jobs SET after_job_id = 'h-first', after_delay_min = 30 WHERE id = 'h-after'").run();

    const b = await read(await personCall("GET", `/boards/${p.id}`));
    const none = { start_at: null, after_job_id: null, after_delay_min: null, trigger_failed: false, released_at: null, due_at: null };
    expect(b.jobs.draft.map((j) => [j.id, j.scheduled])).toEqual([
      ["h-timed", { ...none, start_at: at(600), due_at: at(600) }],
      ["h-after", { ...none, after_job_id: "h-first", after_delay_min: 30 }],
      ["h-plain", null],
    ]);
  });

  it("a standing board: mode, goal and state are null, and only its own jobs", async () => {
    await job("s-1", { board: "hub-fixes", lane: "hub", priority: 1 });
    await job("s-2", { board: "hub-fixes", lane: "hub", priority: 0 });
    await job("s-3", { board: "general-hub", lane: "hub" });
    const b = await read(await deviceCall(hub, "GET", "/boards/hub-fixes"));
    expect(b.board).toEqual({ id: "hub-fixes", lane: "hub", kind: "standing", name: "Hub fixes", mode: null, goal: null, state: null });
    expect(ids(b)).toEqual({ building: ["s-2", "s-1"] });
    expect(b.jobs.building[0]).toMatchObject({ board_id: "hub-fixes", project_role: null, open_questions: 0, flags: [] });
  });

  it("closed jobs: only the newest 20 done and the newest 20 failed, dead or cancelled, newest first", async () => {
    const p = await newProject();
    await db.prepare("DELETE FROM jobs WHERE project_id = ?").bind(p.id).run();
    for (let i = 1; i <= 22; i++) {
      await job(`c-done-${i}`, { project: p.id, state: "done", closed: at(i) });
      await job(`c-bad-${i}`, { project: p.id, state: i % 2 ? "dead" : "failed", closed: at(i) });
    }
    const b = await read(await personCall("GET", `/boards/${p.id}`));
    expect(b.jobs.done.map((j) => j.id)).toEqual(Array.from({ length: 20 }, (_, k) => `c-done-${22 - k}`));
    expect(b.jobs.dead.length + b.jobs.failed.length).toBe(20);
    expect([b.jobs.failed[0].id, b.jobs.dead[0].id]).toEqual(["c-bad-22", "c-bad-21"]);
    expect([...b.jobs.failed, ...b.jobs.dead].map((j) => j.id)).not.toContain("c-bad-2");
  });

  it("an unknown board is 404; a device of another lane is 403 wrong_lane; an unknown query key is 422", async () => {
    expect((await personCall("GET", "/boards/nope")).status).toBe(404);
    const p = await newProject();
    for (const id of [p.id, "general-work"]) {
      const r = await deviceCall(hub, "GET", `/boards/${id}`);
      expect([r.status, ((await r.json()) as { error: string }).error]).toEqual([403, "wrong_lane"]);
    }
    expect((await personCall("GET", "/boards/general-work?x=1")).status).toBe(422);
  });
});

describe("GET /boards (v3.104)", () => {
  type Overview = Record<string, any> & { id: string; lane: string };
  const list = async (r: Promise<Response>) => {
    const res = await r;
    expect(res.status).toBe(200);
    return (await res.json()) as Overview[];
  };
  const one = async (id: string) => (await list(personCall("GET", "/boards"))).find((b) => b.id === id)!;
  const emptied = async (o: Parameters<typeof newProject>[0] = {}) => {
    const p = await newProject(o);
    await db.prepare("DELETE FROM jobs WHERE project_id = ?").bind(p.id).run();
    return p;
  };
  const section = (projectId: string, key: string, jobId: string | null, skipped: string | null = null) =>
    db.prepare("INSERT INTO project_sections (id, project_id, key, position, title, summary, repo, job_id, skipped_at, created_at, updated_at) VALUES (?1, ?2, ?3, 1, 't', 's', 'o/r', ?4, ?5, ?6, ?6)")
      .bind(`${projectId}-${key}`, projectId, key, jobId, skipped, at(0)).run();
  const change = (projectId: string, text: string, min: number) =>
    db.prepare("INSERT INTO project_changes (project_id, kind, text, actor, created_at) VALUES (?, 'note', ?, 'device:pm', ?)").bind(projectId, text, at(min)).run();

  it("a person sees the boards of every lane, ?lane= narrows them, a device sees only its own lane", async () => {
    const p = await emptied();
    const all = await list(personCall("GET", "/boards"));
    expect(all.map((b) => b.id)).toEqual(expect.arrayContaining([p.id, "general-work", "general-personal", "general-hub", "hub-fixes"]));
    for (const narrowed of [await list(personCall("GET", "/boards?lane=hub")), await list(deviceCall(hub, "GET", "/boards"))]) {
      expect(narrowed).toEqual(all.filter((b) => b.lane === "hub"));
    }
    const r = await deviceCall(hub, "GET", "/boards?lane=work");
    expect([r.status, ((await r.json()) as { error: string }).error]).toEqual([403, "wrong_lane"]);
    expect((await personCall("GET", "/boards?x=1")).status).toBe(422);
  });

  it("a project's progress leaves its plan jobs out and counts its sections; an archived project is left out, a classic one is not", async () => {
    const p = await emptied({ title: "Overview", goal: "G", mode: "managed" });
    await job("o-plan", { project: p.id, role: "plan", state: "done", closed: at(1) });
    await job("o-sec-done", { project: p.id, role: "section", state: "done", closed: at(1) });
    await job("o-sec-run", { project: p.id, role: "section", state: "building" });
    await job("o-wait", { project: p.id, state: "approved" });
    await job("o-failed", { project: p.id, state: "failed", closed: at(1) });
    await job("o-cancelled", { project: p.id, state: "failed", note: "cancelled: no", closed: at(1) });
    await section(p.id, "a", "o-sec-done");
    await section(p.id, "b", "o-sec-run");
    await section(p.id, "c", null, at(2));
    await section(p.id, "d", null);
    expect(await one(p.id)).toEqual({
      id: p.id, lane: "work", kind: "project", name: "Overview", mode: "managed", goal: "G", state: "planning", drive: "plan", updated_at: expect.any(String), verify_requested_at: null,
      progress: { open: 3, running: 1, done: 1, total: 5, sections: { total: 4, done: 1, active: 1, failed: 0, blocked: 0, ready: 1, skipped: 1 } },
      needs_owner: { questions: 0, helpmee: 0, approvals: 0, items: [] },
      pm: null,
    });

    const classic = await emptied({ title: "Old way" });
    expect(await one(classic.id)).toMatchObject({ mode: "classic", progress: { open: 0, running: 0, done: 0, total: 0, sections: { done: 0, total: 0 } } });
    await db.prepare("UPDATE projects SET state = 'archived' WHERE id = ?").bind(classic.id).run();
    expect(await one(classic.id)).toBeUndefined();
  });

  it("e9d46528 a project board says the same about its drive, times and section states as GET /projects; a standing board says null", async () => {
    const p = await emptied({ title: "Facts" });
    await job("f-done", { project: p.id, role: "section", state: "done", closed: at(1) });
    await job("f-failed", { project: p.id, role: "section", state: "failed", closed: at(1) });
    await job("f-cancelled", { project: p.id, role: "section", state: "failed", note: "cancelled: no", closed: at(1) });
    await job("f-dead", { project: p.id, role: "section", state: "dead" });
    await job("f-run", { project: p.id, role: "section" });
    await section(p.id, "done", "f-done");
    await section(p.id, "failed", "f-failed");
    await section(p.id, "cancelled", "f-cancelled");
    await section(p.id, "dead", "f-dead");
    await section(p.id, "run", "f-run");
    await section(p.id, "skipped", null, at(2));
    await section(p.id, "ready", null);
    await section(p.id, "blocked", null);
    const needs = (key: string, on: string[]) => db.prepare("UPDATE project_sections SET depends_on = ? WHERE id = ?").bind(JSON.stringify(on), `${p.id}-${key}`).run();
    await needs("ready", ["done", "skipped"]);
    await needs("blocked", ["done", "run"]);
    await db.prepare("UPDATE projects SET drive = 'auto', state = 'active', updated_at = ?2, verify_requested_at = ?3 WHERE id = ?1").bind(p.id, at(4), at(5)).run();

    const board = await one(p.id);
    expect(board).toMatchObject({ drive: "auto", updated_at: at(4), verify_requested_at: at(5) });
    expect(board.progress.sections).toEqual({ total: 8, done: 1, active: 1, failed: 3, blocked: 1, ready: 1, skipped: 1 });
    const project = (await list(personCall("GET", "/projects"))).find((x) => x.id === p.id)!;
    expect(board.progress.sections).toEqual(project.sections);
    expect({ drive: project.drive, updated_at: project.updated_at, verify_requested_at: project.verify_requested_at }).toEqual({ drive: "auto", updated_at: at(4), verify_requested_at: at(5) });
    expect(await one("general-work")).toMatchObject({ drive: null, updated_at: null, verify_requested_at: null });
  });

  it("a standing board's done counts only the last 7 days", async () => {
    const before = await one("general-personal");
    const daysAgo = (d: number) => new Date(Date.now() - d * 86_400_000).toISOString();
    const own = { board: "general-personal", lane: "personal" };
    await job("w-new", { ...own, state: "done", closed: daysAgo(6) });
    await job("w-old", { ...own, state: "done", closed: daysAgo(8) });
    await job("w-failed", { ...own, state: "failed", closed: daysAgo(1) });
    await job("w-run", { ...own, state: "building" });
    await job("w-queued", { ...own, state: "approved" });
    const after = await one("general-personal");
    expect(before.progress).toEqual({ open: 0, running: 0, done: 0, total: 0 });
    expect(after.progress).toEqual({ open: 2, running: 1, done: 1, total: 3 });
    expect(after).toMatchObject({ kind: "standing", name: "General", mode: null, goal: null, state: null, pm: null });
  });

  it("needs_owner: owner questions, helpmee flags (also on a done plan job) and approvals, oldest first", async () => {
    const p = await emptied();
    await job("n-plan", { project: p.id, role: "plan", state: "done", closed: at(1) });
    await job("n-ask", { project: p.id });
    await job("n-wait", { project: p.id, state: "awaiting_approval", created: 3 });
    await flag("nf1", "n-plan", "helpmee");
    await flag("nf2", "n-ask", "devops");
    await flag("nf3", "n-ask", "helpmee", at(3));
    await question("nq1", "n-ask", "owner");
    await question("nq2", "n-ask", "steven");
    await question("nq3", "n-ask", "owner", "yes");
    expect((await one(p.id)).needs_owner).toEqual({
      questions: 1, helpmee: 1, approvals: 1,
      items: [{ job_id: "n-ask", title: "T n-ask", kind: "question" }, { job_id: "n-plan", title: "T n-plan", kind: "helpmee" }, { job_id: "n-wait", title: "T n-wait", kind: "approval" }],
    });
  });

  it("needs_owner lists at most 10 items and still counts them all", async () => {
    const p = await emptied();
    for (let i = 0; i < 12; i++) await job(`m-${i}`, { project: p.id, state: "awaiting_approval", created: i });
    const { approvals, items } = (await one(p.id)).needs_owner;
    expect(approvals).toBe(12);
    expect(items.map((x: { job_id: string }) => x.job_id)).toEqual(Array.from({ length: 10 }, (_, i) => `m-${i}`));
  });

  it("pm is the project's latest change that starts with manager:", async () => {
    const p = await emptied({ mode: "managed", goal: "G" });
    await change(p.id, "manager: first", 1);
    await change(p.id, "manager: moved two jobs", 2);
    await change(p.id, "the manager: is quoted", 3);
    expect((await one(p.id)).pm).toEqual({ at: at(2), actor: "device:pm", text: "manager: moved two jobs" });
  });
});
