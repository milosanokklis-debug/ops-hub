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
      lease_expires_at: null, estimate: null, priority: 1, board_id: p.id, open_questions: 2, flags: ["helpmee"], created_at: at(1), state_since: at(7), project_role: "section",
    });
    expect(b.jobs.building[1].state_since).toBe(at(3));
    expect(await read(await deviceCall(work, "GET", `/boards/${p.id}`))).toEqual(b);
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
