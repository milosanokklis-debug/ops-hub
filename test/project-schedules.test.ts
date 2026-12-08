import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { scheduledLoop } from "../src/loops/scheduled";
import { countRows, makeDevice, personCall } from "./helpers";
import { consoleCall, consoleTurn } from "./console-helpers";
import { newProject } from "./project-helpers";

const db = env.DB;
/** 09:00 Eastern on Tuesday 2026-12-08. */
const T = Date.parse("2026-12-08T14:00:00.000Z");
interface Sched { id: string; project_id: string; cadence: string; at_hhmm: string; weekday: string | null; title: string; prompt: string; next_run_at: string; ended_at: string | null }

const daily = { cadence: "daily", at_hhmm: "09:00", title: "Daily check", prompt: "Check the thing" };
const add = async (pid: string, b: Record<string, unknown> = daily) => personCall("POST", `/projects/${pid}/schedules`, b);
const dueNow = (sid: string) => db.prepare("UPDATE project_schedules SET next_run_at = ? WHERE id = ?").bind(new Date(T).toISOString(), sid).run();
const sched = (sid: string) => db.prepare("SELECT * FROM project_schedules WHERE id = ?").bind(sid).first<Sched>();
const changeJobs = (pid: string) => countRows("jobs", "project_id = ? AND project_role = 'change'", pid);
const activeProject = async (extra: Record<string, unknown> = {}) => {
  const p = await newProject(extra);
  await db.prepare("UPDATE projects SET state = 'active' WHERE id = ?").bind(p.id).run();
  return p;
};

describe("project schedules (step 4)", () => {
  it("creates a daily schedule due at the next 09:00 Eastern, lists it, and refuses a bad one", async () => {
    const p = await newProject();
    const r = await add(p.id);
    expect(r.status).toBe(201);
    const s = (await r.json()) as Sched;
    expect(s).toMatchObject({ project_id: p.id, cadence: "daily", at_hhmm: "09:00", weekday: null, ended_at: null });
    expect(Date.parse(s.next_run_at)).toBeGreaterThan(Date.now());
    const list = (await (await personCall("GET", `/projects/${p.id}/schedules`)).json()) as Sched[];
    expect(list.map((x) => x.id)).toEqual([s.id]);
    expect((await add(p.id, { ...daily, at_hhmm: "9am" })).status).toBe(422);
    expect((await add(p.id, { ...daily, cadence: "weekly" })).status).toBe(422);
    expect((await add(p.id, { ...daily, cadence: "hourly" })).status).toBe(422);
    expect((await add(p.id, { ...daily, cadence: "weekly", weekday: "mon" })).status).toBe(201);
  });

  it("adds exactly one change job per due run and moves next_run_at to tomorrow 09:00 Eastern", async () => {
    const p = await activeProject();
    const s = (await (await add(p.id)).json()) as Sched;
    await dueNow(s.id);
    await scheduledLoop(db, T);
    await scheduledLoop(db, T + 5 * 60_000);
    expect(await changeJobs(p.id)).toBe(1);
    const j = await db.prepare("SELECT state, title, prompt, lane, repo, idempotency_key FROM jobs WHERE project_id = ? AND project_role = 'change'").bind(p.id).first<Record<string, string>>();
    expect(j).toMatchObject({ state: "qualifying", title: "Daily check", lane: "work", repo: "o/main", idempotency_key: `sched:${s.id}:${new Date(T).toISOString()}` });
    expect(j!.prompt).toContain("Check the thing");
    expect((await sched(s.id))!.next_run_at).toBe("2026-12-09T14:00:00.000Z");
    expect(await countRows("project_changes", "project_id = ? AND kind = 'job' AND text LIKE ?", p.id, `%schedule ${s.id}%`)).toBe(1);
  });

  it("makes no job while the project is planning or paused, and moves to the next run", async () => {
    for (const state of ["planning", "paused"]) {
      const p = await newProject();
      const s = (await (await add(p.id)).json()) as Sched;
      await dueNow(s.id);
      await db.prepare("UPDATE projects SET state = ? WHERE id = ?").bind(state, p.id).run();
      await scheduledLoop(db, T);
      expect(await changeJobs(p.id), state).toBe(0);
      expect(await sched(s.id), state).toMatchObject({ next_run_at: "2026-12-09T14:00:00.000Z", ended_at: null });
    }
  });

  it("ends the schedule instead of running it once the project is done or archived", async () => {
    for (const state of ["done", "archived"]) {
      const p = await newProject();
      const s = (await (await add(p.id)).json()) as Sched;
      await dueNow(s.id);
      await db.prepare("UPDATE projects SET state = ? WHERE id = ?").bind(state, p.id).run();
      await scheduledLoop(db, T);
      expect(await changeJobs(p.id), state).toBe(0);
      expect((await sched(s.id))!.ended_at, state).toBe(new Date(T).toISOString());
    }
  });

  it("changes and stops a schedule; a stopped one never runs and cannot change", async () => {
    const p = await newProject();
    const s = (await (await add(p.id)).json()) as Sched;
    const patched = await personCall("PATCH", `/projects/${p.id}/schedules/${s.id}`, { cadence: "weekly", weekday: "fri", at_hhmm: "07:30", title: "Weekly" });
    expect(patched.status).toBe(200);
    expect(await patched.json()).toMatchObject({ cadence: "weekly", weekday: "fri", at_hhmm: "07:30", title: "Weekly" });
    const stopped = await personCall("DELETE", `/projects/${p.id}/schedules/${s.id}`);
    expect(stopped.status).toBe(200);
    expect(((await stopped.json()) as Sched).ended_at).not.toBeNull();
    await dueNow(s.id);
    await scheduledLoop(db, T);
    expect(await changeJobs(p.id)).toBe(0);
    expect((await personCall("PATCH", `/projects/${p.id}/schedules/${s.id}`, { title: "x" })).status).toBe(409);
  });

  it("is on the console project routes, lane-checked", async () => {
    const d = await makeDevice("work");
    const t = await consoleTurn(d);
    const p = await newProject();
    const r = await consoleCall(d, "POST", `/console/projects/${p.id}/schedules`, daily, t);
    expect(r.status).toBe(201);
    const s = (await r.json()) as Sched;
    expect(((await (await consoleCall(d, "GET", `/console/projects/${p.id}/schedules`, undefined, t)).json()) as Sched[]).map((x) => x.id)).toEqual([s.id]);
    expect((await consoleCall(d, "PATCH", `/console/projects/${p.id}/schedules/${s.id}`, { title: "y" }, t)).status).toBe(200);
    expect((await consoleCall(d, "DELETE", `/console/projects/${p.id}/schedules/${s.id}`, undefined, t)).status).toBe(200);
    const other = await makeDevice("personal");
    const ot = await consoleTurn(other);
    expect((await consoleCall(other, "POST", `/console/projects/${p.id}/schedules`, daily, ot)).status).toBe(403);
  });

  it("applies the hub repo rules on each run: a repo no longer in hub_repos makes no job", async () => {
    const p = await activeProject({ lane: "hub", repos: ["milosanokklis-debug/ops-hub"] });
    const s = (await (await add(p.id)).json()) as Sched;
    await dueNow(s.id);
    await db.prepare("INSERT INTO kv (key, value) VALUES ('hub_repos', '[\"milosanokklis-debug/ops-controller\"]') ON CONFLICT (key) DO UPDATE SET value = excluded.value").run();
    try {
      await scheduledLoop(db, T);
    } finally {
      await db.prepare("DELETE FROM kv WHERE key = 'hub_repos'").run();
    }
    expect(await changeJobs(p.id)).toBe(0);
    expect((await sched(s.id))!.next_run_at).toBe("2026-12-09T14:00:00.000Z");
  });

  it("v3.58: a due run on a hub project without a repo adds a change job with no repo, qualifying, and moves next_run_at", async () => {
    const p = await activeProject({ lane: "hub", repos: [] });
    const s = (await (await add(p.id)).json()) as Sched;
    await dueNow(s.id);
    await scheduledLoop(db, T);
    const j = await db.prepare("SELECT state, repo FROM jobs WHERE project_id = ? AND project_role = 'change'").bind(p.id).first<Record<string, string>>();
    expect(j).toEqual({ state: "qualifying", repo: "" });
    expect((await sched(s.id))!.next_run_at).toBe("2026-12-09T14:00:00.000Z");
  });
});
