import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { countRows, deviceCall, makeDevice, personCall, type TestDevice } from "./helpers";
import { newProject } from "./project-helpers";

interface Entry {
  seq: number; board_id: string; board_name?: string; at: string; source: string; job_id: string | null; text: string; actor: string | null; step: string | null; event: string | null;
  kind: string | null; outcome: string | null; started_at: string | null; acted: boolean | null; read_at: string | null; reply_to: number | null; proposal: unknown;
}
interface Health { state: Record<string, unknown> | null; reported_at: string | null; device_seen_at: string | null; last_run: Record<string, unknown> | null }
interface Log { board: { id: string }; health: Health; entries: Entry[]; older: string | null; newest: string }
interface LaneLog { lane: string; boards: { id: string; name: string; kind: string; health: Health }[]; entries: Entry[]; older: string | null; newest: string }
let work: TestDevice;
let hub: TestDevice;

beforeAll(async () => {
  work = await makeDevice("work");
  hub = await makeDevice("hub");
});

/** A time today, `sec` seconds after a fixed point one hour ago. */
const BASE = Date.now() - 3_600_000;
const at = (sec: number) => new Date(BASE + sec * 1000).toISOString();
const managed = () => newProject({ mode: "managed", goal: "Ship it" });
const standing = async (lane: "work" | "hub" = "work") => {
  const id = `s-${crypto.randomUUID().slice(0, 8)}`;
  await env.DB.prepare("INSERT INTO standing_boards (id, lane, name) VALUES (?, ?, ?)").bind(id, lane, `Board ${id}`).run();
  return id;
};
const step = (s: string, sec: number, extra: Record<string, unknown> = {}) => ({ step: s, event: "failed:j1", kind: "failed", line: "Job j1 failed.", job_id: "j1", at: at(sec), ...extra });
const queued = (sec: number, extra = {}) => step("queued", sec, extra);
const started = (sec: number, extra = {}) => step("started", sec, { run_key: "pm-1", ...extra });
const ended = (sec: number, since: number, extra = {}) => step("ended", sec, { run_key: "pm-1", started_at: at(since), outcome: "done", ...extra });
const state = (sec: number, extra: Record<string, unknown> = {}) => ({ at: at(sec), running: null, waiting: null, runs: 0, runs_day: null, limit: 20, hold: null, ...extra });
const report = (board: string, b: unknown, d = work) => deviceCall(d, "POST", `/boards/${board}/pm-log`, b);
const ok = async (r: Response) => {
  expect(r.status, await r.clone().text()).toBe(200);
  return r.json();
};
const log = async (board: string, q = "") => (await ok(await personCall("GET", `/boards/${board}/pm-log${q}`))) as Log;
const laneLog = async (q: string) => (await ok(await personCall("GET", `/pm-log${q}`))) as LaneLog;
/** A manager entry, an owner message or a reply at a made-up time. */
const entry = async (board: string, source: "action" | "message" | "reply", sec: number, text: string, project = false) => {
  if (source === "action" && project) await env.DB.prepare("INSERT INTO project_changes (project_id, kind, job_id, text, actor, created_at) VALUES (?, 'job', 'j1', ?, 'device:x', ?)").bind(board, text, at(sec)).run();
  else await env.DB.prepare("INSERT INTO board_entries (board_id, kind, job_id, text, actor, created_at, reply_to) VALUES (?, ?, ?, ?, 'x', ?, ?)")
    .bind(board, source === "message" ? "message" : "log", source === "action" ? "j1" : null, text, at(sec), source === "reply" ? 1 : null).run();
};

describe("the listener's report (POST /boards/:id/pm-log)", () => {
  it("AC-1.1: a queued, started and ended step are stored once, also when the same post is sent twice", async () => {
    const p = await managed();
    const b = { steps: [queued(1), started(2), ended(9, 2)] };
    expect(await ok(await report(p.id, b))).toEqual({ stored: 3 });
    expect(await ok(await report(p.id, b))).toEqual({ stored: 0 });
    expect(await ok(await report(p.id, { steps: [ended(12, 2)] })), "the same run cannot end twice").toEqual({ stored: 0 });
    expect(await countRows("pm_log", "board_id = ? AND source = 'event'", p.id)).toBe(3);
    expect(await ok(await report(p.id, { steps: [queued(20)] })), "the event came again").toEqual({ stored: 1 });
  });

  it("AC-1.1: the steps of an event that is about no job, as the listener sends them, are stored beside those of a job", async () => {
    const b = await standing();
    const message = { event: "message:b1:7", kind: "message", line: "The owner wrote to board b1.", job_id: null };
    expect(await ok(await report(b, { steps: [queued(1, message), started(2, message), queued(3), ended(9, 2, message)] }))).toEqual({ stored: 4 });
    const l = await log(b);
    expect(l.entries.filter((e) => e.kind === "message").map((e) => [e.step, e.job_id])).toEqual([["ended", null], ["started", null], ["queued", null]]);
    expect(l.health.last_run).toMatchObject({ ended_at: at(9), outcome: "done" });
  });

  it("AC-1.2: a device of another lane gets 403, an unknown board 404, a person no route", async () => {
    const p = await managed();
    expect((await report(p.id, { steps: [queued(1)] }, hub)).status).toBe(403);
    expect((await report("nope", { steps: [queued(1)] })).status).toBe(404);
    expect((await personCall("POST", `/boards/${p.id}/pm-log`, { steps: [queued(1)] })).status).toBe(404);
    expect((await log(p.id)).entries).toEqual([]);
  });

  it("AC-1.3: unknown or too long fields, a wrong outcome and a time in the future are refused, and nothing of that post is stored", async () => {
    const p = await managed();
    const bad: unknown[] = [
      {}, { steps: [] }, { steps: "x" }, { steps: Array.from({ length: 21 }, (_, i) => queued(i)) }, { steps: [queued(1)], more: 1 },
      { steps: [queued(1), queued(2, { text: "the job's own text" })] }, { steps: [queued(1, { line: "x".repeat(301) })] }, { steps: [queued(1, { event: "x".repeat(201) })] },
      { steps: [step("begun", 1)] }, { steps: [queued(1, { outcome: "done" })] }, { steps: [ended(2, 1, { outcome: "gone" })] }, { steps: [ended(2, 1, { outcome: undefined })] }, { steps: [ended(2, 3)] },
      { steps: [started(1, { run_key: "/home/x/run.log" })] }, { steps: [queued(1, { at: "yesterday" })] }, { steps: [queued(2 * 3600)] },
      { state: state(2 * 3600) }, { state: state(1, { hold: "x" }) }, { state: state(1, { runs: -1 }) }, { state: state(1, { runs_day: "today" }) }, { state: state(1, { log: "/x" }) },
      { state: state(1, { running: { line: "x" } }) }, { state: state(1, { waiting: { count: 0, kind: "failed", line: "x", since: at(1) } }) },
    ];
    for (const b of bad) expect((await report(p.id, b)).status, JSON.stringify(b)).toBe(422);
    expect(await countRows("pm_log", "board_id = ?", p.id)).toBe(0);
    expect((await log(p.id)).health.state).toBeNull();
  });

  it("AC-1.4: an older state never replaces a newer one", async () => {
    const p = await managed();
    const running = { event: "failed:j1", kind: "failed", line: "Job j1 failed.", job_id: "j1", since: at(5) };
    await ok(await report(p.id, { state: state(10, { running, runs: 2, runs_day: at(5).slice(0, 10) }) }));
    await ok(await report(p.id, { state: state(9) }));
    const h = (await log(p.id)).health;
    expect(h.state).toEqual({ running, waiting: null, runs: 2, runs_day: at(5).slice(0, 10), limit: 20, hold: null });
    expect(h.reported_at).toBe(at(10));
    await ok(await report(p.id, { state: state(11, { waiting: { count: 2, kind: "message", line: "The owner wrote.", since: null }, hold: "usage" }) }));
    expect((await log(p.id)).health.state).toMatchObject({ running: null, waiting: { count: 2, since: null }, hold: "usage" });
  });
});

describe("one board's log (GET /boards/:id/pm-log)", () => {
  it.each(["project", "standing"] as const)("AC-2.1: a %s board shows every kind once, newest first, and the device reads the same", async (kind) => {
    const project = kind === "project";
    const id = project ? (await managed()).id : await standing();
    await entry(id, "message", 1, "Do the login first");
    await ok(await report(id, { steps: [queued(2), started(3), ended(9, 3), step("dropped", 10, { event: "dead:j2", outcome: "gone" })] }));
    await entry(id, "action", 5, "manager: retry: flaky network", project);
    await entry(id, "reply", 6, "The login runs first now.");
    if (project) await env.DB.prepare("INSERT INTO project_changes (project_id, kind, text, actor, created_at) VALUES (?, 'job', 'job started', 'x', ?)").bind(id, at(7)).run();
    const l = await log(id);
    expect(l.entries.map((e) => [e.at, e.source, e.step, e.text, e.job_id])).toEqual([
      [at(10), "event", "dropped", "Job j1 failed.", "j1"],
      [at(9), "event", "ended", "Job j1 failed.", "j1"],
      [at(6), "reply", null, "The login runs first now.", null],
      [at(5), "action", null, "manager: retry: flaky network", "j1"],
      [at(3), "event", "started", "Job j1 failed.", "j1"],
      [at(2), "event", "queued", "Job j1 failed.", "j1"],
      [at(1), "message", null, "Do the login first", null],
    ]);
    expect(l.older).toBeNull();
    expect(l.board.id).toBe(id);
    expect(await (await deviceCall(work, "GET", `/boards/${id}/pm-log`)).json()).toEqual(l);
    expect((await deviceCall(hub, "GET", `/boards/${id}/pm-log`)).status).toBe(403);
    expect((await personCall("GET", "/boards/nope/pm-log")).status).toBe(404);
  });

  it("AC-2.2: walking every page gives no gap and no double, also with equal times, while new entries arrive", async () => {
    const id = await standing();
    for (let i = 0; i < 40; i++) await entry(id, i % 2 ? "action" : "message", 1 + Math.floor(i / 8), `manager: note: ${i}`);
    for (let i = 0; i < 40; i += 20) await ok(await report(id, { steps: Array.from({ length: 20 }, (_, k) => queued(1 + Math.floor((i + k) / 8), { event: `failed:e${i + k}` })) }));
    const seen: Entry[] = [];
    let page = await log(id);
    for (let n = 0; ; n++) {
      expect(page.entries.length).toBeLessThanOrEqual(30);
      seen.push(...page.entries);
      if (!page.older) break;
      await entry(id, "message", 100 + n, "new");
      page = await log(id, `?before=${page.older}`);
    }
    expect(seen).toHaveLength(80);
    expect(new Set(seen.map((e) => e.seq)).size).toBe(80);
    expect(seen.map((e) => e.at)).toEqual(seen.map((e) => e.at).sort().reverse());
  });

  it("AC-2.3: a read after the newest entry gives only what was stored since, a late report included", async () => {
    const id = await standing();
    await entry(id, "message", 50, "first");
    const first = await log(id);
    expect(await log(id, `?after=${first.newest}`)).toMatchObject({ entries: [], newest: first.newest });
    await ok(await report(id, { steps: [queued(10)] }));
    await entry(id, "message", 60, "second");
    const next = await log(id, `?after=${first.newest}`);
    expect(next.entries.map((e) => e.text)).toEqual(["second", "Job j1 failed."]);
    expect((await log(id, `?after=${next.newest}`)).entries).toEqual([]);
    const empty = await log(await standing());
    expect(empty.entries).toEqual([]);
    expect(empty.newest).toMatch(/^\d+$/);
    for (const q of ["?before=x", "?after=-1", "?after=1&before=1-1", "?limit=9"]) expect((await personCall("GET", `/boards/${id}/pm-log${q}`)).status, q).toBe(422);
  });

  it("AC-2.3: more new entries than one read gives come with the next reads, none lost", async () => {
    const id = await standing();
    let after = (await log(id)).newest;
    await env.DB.prepare("INSERT INTO board_entries (board_id, kind, text, actor, created_at) SELECT ?, 'message', 'm' || value, 'x', ? FROM json_each(?)")
      .bind(id, at(1), JSON.stringify(Array.from({ length: 130 }, (_, i) => i))).run();
    const got: number[] = [];
    for (const size of [100, 30, 0]) {
      const next = await log(id, `?after=${after}`);
      expect(next.entries).toHaveLength(size);
      got.push(...next.entries.map((e) => e.seq));
      after = next.newest;
    }
    expect(new Set(got).size).toBe(130);
  });

  it("AC-2.4: an ended run says whether the manager acted in it; a failed run is marked", async () => {
    const id = await standing();
    await entry(id, "action", 2, "manager: note: before any run");
    await ok(await report(id, { steps: [started(3, { run_key: "a" }), ended(9, 3, { run_key: "a" }), started(10, { run_key: "b" }), ended(19, 10, { run_key: "b" }), started(20, { run_key: "c" }), ended(29, 20, { run_key: "c", outcome: "failed" }), ended(39, 30, { run_key: "d", outcome: "unknown", started_at: undefined })] }));
    await entry(id, "action", 5, "manager: retry: x");
    await entry(id, "message", 15, "hello");
    const runs = (await log(id)).entries.filter((e) => e.step === "ended").map((e) => [e.outcome, e.acted]);
    expect(runs).toEqual([["unknown", null], ["failed", false], ["done", false], ["done", true]]);
    expect((await log(id)).entries.filter((e) => e.step !== "ended").every((e) => e.acted === null)).toBe(true);
  });

  it("AC-2.5: the health facts are the state, the reporting device's last contact and the last run; null when never recorded", async () => {
    const id = await standing();
    expect((await log(id)).health).toEqual({ state: null, reported_at: null, device_seen_at: null, last_run: null });
    await ok(await report(id, { steps: [started(3)], state: state(4, { runs: 1, runs_day: at(3).slice(0, 10) }) }));
    await env.DB.prepare("UPDATE devices SET last_seen_at = ? WHERE id = ?").bind(at(50), work.id).run();
    expect((await log(id)).health).toMatchObject({ state: { runs: 1 }, reported_at: at(4), device_seen_at: at(50), last_run: { started_at: at(3), ended_at: null, outcome: null } });
    await ok(await report(id, { steps: [ended(9, 3, { outcome: "failed" })] }));
    expect((await log(id)).health.last_run).toEqual({ started_at: at(3), ended_at: at(9), outcome: "failed" });
  });
});

describe("one lane's log (GET /pm-log)", () => {
  it("AC-2.6: holds only the lane's boards, each entry names its board, and pages work", async () => {
    const [mine, theirs] = [await standing("hub"), await standing("work")];
    const [classic, project] = [await newProject({ lane: "hub", repos: [] }), await newProject({ lane: "hub", repos: [], mode: "managed", goal: "g" })];
    await entry(mine, "message", 3000, "for the hub");
    await entry(theirs, "message", 3000, "for work");
    await ok(await report(project.id, { steps: [started(3001)], state: state(3001) }, hub));
    const l = await laneLog("?lane=hub");
    expect(l.lane).toBe("hub");
    expect(l.boards.map((b) => b.id)).toEqual(expect.arrayContaining([mine, project.id, "general-hub"]));
    expect(l.boards.map((b) => b.id)).not.toContain(classic.id);
    expect(l.boards.find((b) => b.id === project.id)).toMatchObject({ name: project.title, kind: "project", health: { state: { runs: 0 }, last_run: { started_at: at(3001) } } });
    const lanes = await env.DB.prepare("SELECT id FROM standing_boards WHERE lane = 'hub' UNION SELECT id FROM projects WHERE lane = 'hub'").all<{ id: string }>();
    const own = new Set(lanes.results.map((b) => b.id));
    expect([...l.boards.map((b) => b.id), ...l.entries.map((e) => e.board_id)].filter((id) => !own.has(id))).toEqual([]);
    expect(l.entries[0]).toMatchObject({ board_id: project.id, board_name: project.title });
    expect(l.entries[1]).toMatchObject({ board_id: mine, board_name: `Board ${mine}`, text: "for the hub" });

    for (let i = 0; i < 35; i++) await entry(mine, "message", 3002, `m${i}`);
    const first = await laneLog("?lane=hub");
    const second = await laneLog(`?lane=hub&before=${first.older}`);
    expect(first.entries).toHaveLength(30);
    expect(second.entries.filter((e) => first.entries.some((x) => x.seq === e.seq))).toEqual([]);
    expect(second.entries.slice(0, 5).map((e) => e.text)).toEqual(["m4", "m3", "m2", "m1", "m0"]);
    expect((await laneLog(`?lane=hub&after=${l.newest}`)).entries).toHaveLength(35);
  });

  it("AC-2.7: a person names the lane; a device gets its own and 403 for another", async () => {
    expect((await personCall("GET", "/pm-log")).status).toBe(422);
    expect((await personCall("GET", "/pm-log?lane=x")).status).toBe(422);
    expect(((await ok(await deviceCall(hub, "GET", "/pm-log"))) as LaneLog).lane).toBe("hub");
    expect((await deviceCall(hub, "GET", "/pm-log?lane=work")).status).toBe(403);
  });
});
