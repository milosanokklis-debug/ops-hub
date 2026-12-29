import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { expireLeases } from "../src/lease";
import { projectsLoop } from "../src/projects";
import { raiseWaiting } from "../src/queue-level";
import { scheduledLoop } from "../src/loops/scheduled";
import { consoleCall, consoleTurn } from "./console-helpers";
import { countRows, deviceCall, makeDevice, personCall, type TestDevice } from "./helpers";
import { tick } from "./loop-helpers";
import { newProject } from "./project-helpers";

const db = env.DB;
const HOUR = 3_600_000;
const T0 = Date.parse("2026-12-01T10:00:00.000Z");
const at = (h: number) => new Date(T0 + h * HOUR).toISOString();
let d: TestDevice;
let n = 0;

interface Row { state: string; priority: number; queue_rise: number; queue_restarted: number; waiting_since: string | null; updated_at: string }
const row = async (id: string) => (await db.prepare("SELECT state, priority, queue_rise, queue_restarted, waiting_since, updated_at FROM jobs WHERE id = ?").bind(id).first<Row>())!;
const level = async (id: string) => (await db.prepare("SELECT MAX(MIN(priority, 1), priority - queue_rise) AS l FROM jobs WHERE id = ?").bind(id).first<number>("l"))!;
const queue = async (id: string) => { const r = await row(id); return [r.state, r.queue_rise, r.queue_restarted]; };

interface Seed { priority?: number; rise?: number; restarted?: number; claimed?: string; lease?: string; handoff?: string | null; flow?: string; agent?: string; project?: string; drive?: string; since?: string }
async function seed(state: string, s: Seed = {}): Promise<string> {
  const id = `qr-${++n}`;
  await db.prepare(
    `INSERT INTO jobs (id, lane, repo, path, title, prompt, idempotency_key, state, attempts, created_at, updated_at, flow, agent, tier, mode, priority, queue_rise, queue_restarted, claimed_by, lease_expires_at, handoff, standing_board, project_id, project_role, drive, waiting_since)
     VALUES (?1, 'work', ?1, '.', 't', 'p', ?1, ?2, 0, ?3, ?3, ?4, ?5, 'opus', 'light', ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16)`,
  ).bind(id, state, at(0), s.flow ?? "v3", s.agent ?? "ops-builder", s.priority ?? 3, s.rise ?? 0, s.restarted ?? 0, s.claimed ?? null, s.lease ?? null, s.handoff === undefined ? "h" : s.handoff,
    s.project ? null : "general-work", s.project ?? null, s.project ? "change" : null, s.drive ?? "auto", s.since ?? null).run();
  return id;
}
async function autoProject() {
  const p = await newProject();
  await db.prepare("UPDATE projects SET state = 'active', drive = 'auto' WHERE id = ?").bind(p.id).run();
  return p;
}
const ask = (job: string, audience: string) => db.prepare("INSERT INTO questions (id, job_id, text, asked_at, wtoken, audience) VALUES (?1, ?2, 'q', ?3, 'w', ?4)").bind(`q-${job}`, job, at(0), audience).run();
const ok = async (r: Promise<Response>) => { const x = await r; expect(x.status, await x.clone().text()).toBeLessThan(300); };

beforeAll(async () => { d = await makeDevice("work"); });

describe("the hourly pass raises waiting jobs", () => {
  it("a P3 is level 3, 2 after 24 hours, 1 after 48 and still 1 after 30 days; its set priority and updated_at stay", async () => {
    const id = await seed("approved");
    for (const [h, want] of [[23.9, 3], [24, 2], [47.9, 2], [48, 1], [720, 1]]) {
      await raiseWaiting(db, T0 + h * HOUR);
      expect(await level(id), `after ${h} hours`).toBe(want);
    }
    expect(await row(id)).toMatchObject({ priority: 3, updated_at: at(0) });
  });

  it("a P2 rises once, a P1 and a P0 never", async () => {
    const [p2, p1, p0] = [await seed("approved", { priority: 2 }), await seed("qualifying", { priority: 1 }), await seed("approved", { priority: 0 })];
    await raiseWaiting(db, T0 + 720 * HOUR);
    expect([await level(p2), await level(p1), await level(p0)]).toEqual([1, 1, 0]);
  });

  it("says whether a job rose, and rises each job once per level", async () => {
    await seed("approved", { priority: 2 });
    expect(await raiseWaiting(db, T0 + 25 * HOUR)).toBe(true);
    expect(await raiseWaiting(db, T0 + 25 * HOUR)).toBe(false);
    expect(await raiseWaiting(db, T0 + 72 * HOUR), "a P2 at level 1 has no level left").toBe(false);
  });

  it("never lowers a rise", async () => {
    const id = await seed("approved", { rise: 2, since: at(100) });
    await raiseWaiting(db, T0 + 101 * HOUR);
    expect((await row(id)).queue_rise).toBe(2);
  });

  it("time in draft, needs_answers, awaiting_approval, review or with a holder adds nothing", async () => {
    const ids = [];
    for (const state of ["draft", "needs_answers", "awaiting_approval", "building", "review"]) ids.push(await seed(state));
    ids.push(await seed("qualifying", { claimed: "x", lease: at(9999) }));
    await raiseWaiting(db, T0 + 120 * HOUR);
    for (const id of ids) expect((await row(id)).queue_rise).toBe(0);
  });

  it("the wait counts from the approval, not from the 5 days before it", async () => {
    const id = await seed("awaiting_approval");
    await ok(personCall("POST", `/jobs/${id}/approve`, {}));
    const r = await row(id);
    expect([r.state, r.queue_rise, r.queue_restarted]).toEqual(["approved", 0, 0]);
    const since = Date.parse(r.waiting_since!);
    expect(since).toBeGreaterThan(Date.now() - 60_000);
    await raiseWaiting(db, since + 23 * HOUR);
    expect((await row(id)).queue_rise).toBe(0);
    await raiseWaiting(db, since + 24 * HOUR);
    expect((await row(id)).queue_rise).toBe(1);
  });

  it("the cron runs it at minute 0 and bumps the change stamp only when a job rose", async () => {
    const stamp = () => db.prepare("SELECT value FROM kv WHERE key = 'change_seq'").first<string>("value");
    const hour = Math.ceil(Date.now() / HOUR) * HOUR;
    await tick(hour);
    const quiet = await stamp();
    await tick(hour + HOUR);
    expect(await stamp()).toBe(quiet);
    const id = await seed("approved", { priority: 2, since: new Date(hour - 23 * HOUR).toISOString() });
    await tick(hour + HOUR + 60_000);
    expect((await row(id)).queue_rise).toBe(0);
    await tick(hour + 2 * HOUR);
    expect((await row(id)).queue_rise).toBe(1);
    expect(await stamp()).not.toBe(quiet);
  });
});

describe("ways into a waiting state", () => {
  const past = () => new Date(Date.now() - 60_000).toISOString();
  const live = () => new Date(Date.now() + 600_000).toISOString();

  it.each([["building", "v3", "approved"], ["qualifying", "v3", "qualifying"], ["running", "v1", "ready"]])("a lost lease of a %s job keeps its rise, marks it and restarts its clock", async (state, flow, to) => {
    const id = await seed(state, { rise: 1, claimed: d.id, lease: past(), flow });
    const now = Date.now();
    await expireLeases(db, now);
    expect(await queue(id)).toEqual([to, 1, 1]);
    expect((await row(id)).waiting_since).toBe(new Date(now).toISOString());
  });

  it("after a lost lease the next level takes 24 hours, not the hours the kept rise took", async () => {
    const id = await seed("building", { rise: 1, claimed: d.id, lease: past() });
    const now = Date.now();
    await expireLeases(db, now);
    await raiseWaiting(db, now + 23 * HOUR);
    expect(await level(id)).toBe(2);
    await raiseWaiting(db, now + 24 * HOUR);
    expect(await level(id)).toBe(1);
  });

  it("a rise kept over a lost lease ends with a new priority and with a failed run", async () => {
    const [set, failed] = [await seed("building", { rise: 1, claimed: d.id, lease: past() }), await seed("building", { rise: 1, claimed: d.id, lease: past() })];
    await expireLeases(db, Date.now());
    await ok(personCall("POST", `/jobs/${set}/priority`, { priority: 2 }));
    await db.prepare("UPDATE jobs SET state = 'building', claimed_by = ?, lease_expires_at = ? WHERE id = ?").bind(d.id, live(), failed).run();
    await ok(deviceCall(d, "POST", `/queue/${failed}/complete`, { result: "failed" }));
    await raiseWaiting(db, Date.now() + HOUR);
    expect([(await row(set)).queue_rise, (await row(failed)).queue_rise]).toEqual([0, 0]);
  });

  it.each([["building", "approved"], ["qualifying", "qualifying"]])("a failed run of a %s job resets the rise and marks it", async (state, to) => {
    const id = await seed(state, { rise: 1, claimed: d.id, lease: live() });
    await ok(deviceCall(d, "POST", `/queue/${id}/complete`, { result: "failed" }));
    expect(await queue(id)).toEqual([to, 0, 1]);
  });

  it("a Builder that waited on the owner's answer past its lease returns marked", async () => {
    const id = await seed("building", { claimed: d.id, lease: past() });
    await ask(id, "owner");
    await expireLeases(db, Date.now());
    expect(await queue(id)).toEqual(["approved", 0, 1]);
  });

  it("an answered Qualifier question marks the job", async () => {
    const id = await seed("needs_answers", { rise: 2, handoff: null });
    await ask(id, "owner");
    await ok(personCall("POST", `/questions/q-${id}/answer`, { answer: "a" }));
    expect(await queue(id)).toEqual(["qualifying", 0, 1]);
  });

  it("a chat message that sends a PLAN job back marks it", async () => {
    const id = await seed("awaiting_approval", { rise: 1, drive: "plan" });
    await ok(personCall("POST", `/jobs/${id}/chat`, { text: "change it" }));
    expect(await queue(id)).toEqual(["qualifying", 0, 1]);
  });

  it("a reject marks the job", async () => {
    const id = await seed("awaiting_approval");
    await ok(personCall("POST", `/jobs/${id}/reject`, { note: "no" }));
    expect(await queue(id)).toEqual(["qualifying", 0, 1]);
  });

  it("a retry by hand and an auto-retry mark the job", async () => {
    const id = await seed("dead", { rise: 2 });
    await ok(personCall("POST", `/jobs/${id}/retry`, {}));
    expect(await queue(id)).toEqual(["qualifying", 0, 1]);
    const p = await autoProject();
    const auto = await seed("dead", { project: p.id });
    await projectsLoop(db, T0 + 48 * HOUR);
    expect((await row(auto)).queue_restarted).toBe(1);
  });

  it("a reopened job is marked", async () => {
    const id = await seed("done");
    const url = `https://github.com/o/r/pull/${n}`;
    await db.prepare("INSERT INTO job_prs (url, job_id, repo, lane, opened_at, state) VALUES (?, ?, 'o/r', 'work', ?, 'open')").bind(url, id, at(0)).run();
    await db.prepare("INSERT INTO events (at, actor, type, subject_id, data) VALUES (?, 'person:x', 'job.approved', ?, '{}')").bind(at(0), id).run();
    await ok(deviceCall(d, "POST", `/jobs/${id}/reopen`, { reason: "r", open_prs: [url] }));
    expect(await queue(id)).toEqual(["approved", 0, 1]);
  });

  it("a normal way through has no mark: submit or release, first handoff, approval by hand or by the project", async () => {
    const id = await seed("draft", { handoff: null });
    await ok(personCall("POST", `/jobs/${id}/submit`, {}));
    expect(await queue(id)).toEqual(["qualifying", 0, 0]);
    const held = await seed("draft", { handoff: null });
    await db.prepare("UPDATE jobs SET start_at = ? WHERE id = ?").bind(at(1), held).run();
    await scheduledLoop(db, T0 + 2 * HOUR);
    expect(await queue(held)).toEqual(["qualifying", 0, 0]);
    const p = await autoProject();
    const auto = await seed("awaiting_approval", { project: p.id });
    await projectsLoop(db, T0 + HOUR);
    expect(await queue(auto)).toEqual(["approved", 0, 0]);
  });

  it("a first handoff clears the mark of its Qualifier's restarts; a later one keeps it", async () => {
    const body = { handoff: "h", brief: "b", agent: "ops-builder", tier: "opus", mode: "light", reasoning: "r" };
    const first = await seed("qualifying", { restarted: 1, handoff: null, claimed: d.id, lease: live() });
    const again = await seed("qualifying", { restarted: 1, handoff: "old", claimed: d.id, lease: live() });
    for (const id of [first, again]) {
      await ok(deviceCall(d, "POST", `/queue/${id}/qualify`, body));
      await ok(personCall("POST", `/jobs/${id}/approve`, {}));
    }
    expect([(await row(first)).queue_restarted, (await row(again)).queue_restarted]).toEqual([0, 1]);
  });

  it("the console's retry marks the job as well", async () => {
    const id = await seed("dead");
    await ok(consoleCall(d, "POST", `/console/jobs/${id}/retry`, {}, await consoleTurn(d)));
    expect((await row(id)).queue_restarted).toBe(1);
    expect(await countRows("jobs", "id = ? AND queue_rise = 0", id)).toBe(1);
  });
});
