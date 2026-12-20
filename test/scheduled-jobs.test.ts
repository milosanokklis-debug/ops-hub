import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { countRows, makeDevice, personCall, type TestDevice } from "./helpers";
import { consoleCall, consoleTurn } from "./console-helpers";

const OK = "milosanokklis-debug/ops-hub";
const BAD = "someone/other";
let seq = 0;
const key = () => `sj-${++seq}-${crypto.randomUUID().slice(0, 8)}`;
const body = (lane: string, over: Record<string, unknown> = {}) => ({ lane, repo: OK, path: ".", title: "T", prompt: "P", idempotency_key: key(), ...over });
const future = () => new Date(Date.now() + 3 * 3600_000).toISOString();

interface Sched { start_at: string | null; after_job_id: string | null; after_delay_min: number | null; trigger_failed: boolean; due_at: string | null; released_at: string | null }
interface Job { id: string; state: string; scheduled: Sched | null }

const err = async (r: Response) => ((await r.json()) as { error: string }).error;

let d: TestDevice;
let t: string;
beforeEach(async () => {
  d = await makeDevice("hub");
  t = await consoleTurn(d);
});

describe("scheduled jobs: create, list, reschedule (step 2)", () => {
  it("refuses a scheduled hub-lane console create on a non-hub repo (403 not_hub_repo), storing nothing", async () => {
    const b = body("hub", { repo: BAD, start_at: future() });
    const r = await consoleCall(d, "POST", "/console/jobs", b, t);
    expect(r.status).toBe(403);
    expect(await err(r)).toBe("not_hub_repo");
    expect(await countRows("jobs", "idempotency_key = ?", b.idempotency_key)).toBe(0);
  });

  it("holds a valid scheduled console create as a draft with its due time, and lists it under scheduled=1", async () => {
    const at = future();
    const r = await consoleCall(d, "POST", "/console/jobs", body("hub", { start_at: at }), t);
    expect(r.status).toBe(201);
    const j = (await r.json()) as Job;
    expect(j.state).toBe("draft");
    expect(j.scheduled).toMatchObject({ start_at: at, after_job_id: null, trigger_failed: false, due_at: at, released_at: null });
    const list = (await (await consoleCall(d, "GET", "/console/jobs?scheduled=1", undefined, t)).json()) as Job[];
    expect(list.map((x) => x.id)).toContain(j.id);
    const plain = (await (await consoleCall(d, "POST", "/console/jobs", body("hub"), t)).json()) as Job;
    expect(plain.scheduled).toBeNull();
    expect(((await (await personCall("GET", "/jobs?scheduled=1")).json()) as Job[]).map((x) => x.id)).not.toContain(plain.id);
  });

  it("reads a bare clock time in the hub time zone as the next time it comes round", async () => {
    const j = (await (await personCall("POST", "/jobs", body("hub", { start_at: "03:00" }))).json()) as Job;
    const due = Date.parse(j.scheduled!.start_at!);
    expect(due).toBeGreaterThan(Date.now());
    expect(due - Date.now()).toBeLessThanOrEqual(25 * 3600_000);
    expect(new Intl.DateTimeFormat("en-GB", { timeZone: "America/New_York", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(due)).toBe("03:00");
  });

  it("holds a job after another one of its lane; due_at is unknown until that one is done", async () => {
    const trigger = (await (await personCall("POST", "/jobs", body("hub"))).json()) as Job;
    const j = (await (await personCall("POST", "/jobs", body("hub", { after: { job_id: trigger.id, delay_min: 120 } }))).json()) as Job;
    expect(j.scheduled).toMatchObject({ start_at: null, after_job_id: trigger.id, after_delay_min: 120, due_at: null });
    await env.DB.prepare("UPDATE jobs SET state = 'done', updated_at = '2026-12-07T10:00:00.000Z' WHERE id = ?").bind(trigger.id).run();
    const again = (await (await personCall("GET", `/jobs/${j.id}`)).json()) as Job;
    expect(again.scheduled!.due_at).toBe("2026-12-07T12:00:00.000Z");
  });

  it("refuses a time in the past (400 bad_time), both triggers, a repeat, an after-job of another lane, and an unknown one", async () => {
    const past = await personCall("POST", "/jobs", body("hub", { start_at: new Date(Date.now() - 60_000).toISOString() }));
    expect([past.status, await err(past)]).toEqual([400, "bad_time"]);
    const junk = await personCall("POST", "/jobs", body("hub", { start_at: "soon" }));
    expect([junk.status, await err(junk)]).toEqual([400, "bad_time"]);
    const trigger = (await (await personCall("POST", "/jobs", body("hub"))).json()) as Job;
    expect((await personCall("POST", "/jobs", body("hub", { start_at: future(), after: { job_id: trigger.id, delay_min: 0 } }))).status).toBe(422);
    expect((await personCall("POST", "/jobs", body("hub", { start_at: future(), repeat: "daily" }))).status).toBe(400);
    const other = (await (await personCall("POST", "/jobs", body("work", { repo: "o/r" }))).json()) as Job;
    expect((await personCall("POST", "/jobs", body("hub", { after: { job_id: other.id, delay_min: 0 } }))).status).toBe(403);
    expect((await personCall("POST", "/jobs", body("hub", { after: { job_id: "nope", delay_min: 0 } }))).status).toBe(404);
  });

  it("reschedules a held job (also from after to at, clearing trigger_failed) and refuses a released one with 409", async () => {
    const j = (await (await consoleCall(d, "POST", "/console/jobs", body("hub", { start_at: future() }), t)).json()) as Job;
    await env.DB.prepare("UPDATE jobs SET trigger_failed_at = '2026-12-07T10:00:00.000Z' WHERE id = ?").bind(j.id).run();
    const at = future();
    const r = await consoleCall(d, "PATCH", `/console/jobs/${j.id}/schedule`, { start_at: at }, t);
    expect(r.status).toBe(200);
    expect(((await r.json()) as Job).scheduled).toMatchObject({ start_at: at, trigger_failed: false });
    await env.DB.prepare("UPDATE jobs SET state = 'qualifying', released_at = ? WHERE id = ?").bind(new Date().toISOString(), j.id).run();
    const late = await personCall("PATCH", `/jobs/${j.id}/schedule`, { start_at: future() });
    expect([late.status, await err(late)]).toEqual([409, "bad_state"]);
  });

  it("refuses a reschedule that closes a wait cycle (422 bad_body), of two or three jobs, leaving the job unchanged", async () => {
    const mk = async (over: Record<string, unknown> = {}) => (await (await personCall("POST", "/jobs", body("hub", over))).json()) as Job;
    const after = (job_id: string) => ({ after: { job_id, delay_min: 0 } });
    const b = await mk();
    const a = await mk(after(b.id));
    const r = await personCall("PATCH", `/jobs/${b.id}/schedule`, after(a.id));
    expect([r.status, await err(r)]).toEqual([422, "bad_body"]);
    expect(((await (await personCall("GET", `/jobs/${b.id}`)).json()) as Job).scheduled).toBeNull();
    const c = await mk();
    const b2 = await mk(after(c.id));
    const a2 = await mk(after(b2.id));
    const r3 = await personCall("PATCH", `/jobs/${c.id}/schedule`, after(a2.id));
    expect([r3.status, await err(r3)]).toEqual([422, "bad_body"]);
    expect(((await (await personCall("GET", `/jobs/${c.id}`)).json()) as Job).scheduled).toBeNull();
  });

  it("still reschedules after a held job when that makes a plain chain", async () => {
    const mk = async (over: Record<string, unknown> = {}) => (await (await personCall("POST", "/jobs", body("hub", over))).json()) as Job;
    const b = await mk();
    const a = await mk({ after: { job_id: b.id, delay_min: 0 } });
    const c = await mk();
    const r = await personCall("PATCH", `/jobs/${c.id}/schedule`, { after: { job_id: a.id, delay_min: 0 } });
    expect(r.status).toBe(200);
    expect(((await r.json()) as Job).scheduled).toMatchObject({ after_job_id: a.id });
  });

  it("cancels a held job with the existing cancel route", async () => {
    const j = (await (await personCall("POST", "/jobs", body("hub", { start_at: future() }))).json()) as Job;
    const r = await personCall("POST", `/jobs/${j.id}/cancel`, {});
    expect(((await r.json()) as Job).state).toBe("cancelled");
    expect(((await (await personCall("GET", "/jobs?scheduled=1")).json()) as Job[]).map((x) => x.id)).not.toContain(j.id);
  });
});
