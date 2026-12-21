import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { call, deviceCall, makeDevice, personCall } from "./helpers";
import { fakeFcm, serviceAccount, tick, fiveMinTick } from "./loop-helpers";

const iso = (ms: number) => new Date(ms).toISOString();
const M = 60_000;
const hhmm = (ms: number) => new Intl.DateTimeFormat("en-GB", { timeZone: "America/New_York", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(ms);

beforeEach(async () => {
  // No quiet hours unless a test sets them.
  await personCall("PUT", "/settings", { quiet_hours: { start: "00:00", end: "00:00" } });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/**
 * Pins Date to a fixed instant (2026-06-15 12:00 New York). The first test leaves a block at the real clock's next
 * 17:00 UTC minus an hour in the shared database; with a real "now" in the 40 minutes before it, the held prompts
 * waited for that block and the two AC-7.2 tests failed. A date months away keeps them apart.
 */
function freeze(): number {
  const at = Date.parse("2026-06-15T16:00:00Z");
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(at);
  return at;
}

async function phone() {
  const d = await makeDevice("personal");
  const token = `fcm-${crypto.randomUUID()}`;
  await deviceCall(d, "POST", "/push/register", { token, platform: "android" });
  return token;
}

async function newTask(title: string, status = "open") {
  const body = { source: "manual", source_id: crypto.randomUUID(), lane: "personal", kind: "homework", title, url: null, due_at: null, estimate_min: 60, status, important: false, meta: {} };
  return (await (await personCall("POST", "/tasks/upsert", body)).json()) as { id: string; title: string };
}

/** Syncs blocks (each {id, start, end, task_ids}) inside one window around them. */
async function sync(blocks: { id: string; start: number; end: number; task_ids: string[]; title?: string }[]) {
  const from = Math.min(...blocks.map((b) => b.start)) - M;
  const to = Math.max(...blocks.map((b) => b.start)) + M;
  const r = await personCall("PUT", "/schedule", {
    from: iso(from), to: iso(to), events: [],
    blocks: blocks.map((b) => ({ id: b.id, start_at: iso(b.start), end_at: iso(b.end), title: b.title ?? "Study block", task_ids: b.task_ids, job_id: null })),
  });
  expect(r.status).toBe(200);
}

const taskStatus = async (id: string) => (await env.DB.prepare("SELECT status FROM tasks WHERE id = ?").bind(id).first<{ status: string }>())!.status;

describe("progress check at block end", () => {
  it("AC-7.1 one notification lists the open tasks with Done/Partly/Not started; done tasks are left out; each button changes the task; no repeat", async () => {
    const token = await phone();
    const fcm = fakeFcm();
    const a = await newTask("Read chapter 4");
    const b = await newTask("Problem set 3");
    const c = await newTask("Already done", "done");
    // The next 17:00 UTC (midday New York): after the 21:00 check-in time the rollover also fires and adds a replan
    // event, so a run in the evening failed. Later than now keeps the signed links valid.
    const t0 = new Date();
    t0.setUTCHours(17, 0, 0, 0);
    const now = t0.getTime() > Date.now() ? t0.getTime() : t0.getTime() + 24 * 3600_000;
    const block = { id: crypto.randomUUID(), start: now - 61 * M, end: now - M, task_ids: [a.id, b.id, c.id], title: "Study block" };
    await sync([block]);
    await tick(now, { FCM_SERVICE_ACCOUNT: await serviceAccount() });
    const msgs = fcm.to(token).filter((m) => m.data.kind === "progress");
    expect(msgs.length).toBe(1);
    const items = JSON.parse(msgs[0].data.items) as { task_id: string; title: string; actions: { label: string; url: string }[] }[];
    expect(items.map((i) => i.task_id)).toEqual([a.id, b.id]);
    expect(items.map((i) => i.title)).toEqual(["Read chapter 4", "Problem set 3"]);
    for (const i of items) expect(i.actions.map((x) => x.label)).toEqual(["Done", "Partly", "Not started"]);
    expect(msgs[0].data.body).toContain("Read chapter 4");
    expect(msgs[0].data.body).toContain("Problem set 3");
    expect(msgs[0].data.body).not.toContain("Already done");

    const done = items[0].actions.find((x) => x.label === "Done")!.url;
    const partly = items[1].actions.find((x) => x.label === "Partly")!.url;
    expect((await call(new Request(done, { method: "POST" }))).status).toBe(200);
    expect((await call(new Request(partly, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ minutes_left: 15 }) }))).status).toBe(200);
    expect(await taskStatus(a.id)).toBe("done");
    expect(await taskStatus(b.id)).toBe("in_progress");
    const replans = (await (await personCall("GET", "/events?type=replan.requested")).json()) as { subject_id: string; data: { reason: string } }[];
    expect(replans.filter((e) => e.subject_id === b.id).map((e) => e.data.reason)).toEqual(["partly"]);
    const answered = await env.DB.prepare("SELECT task_id, answer FROM notification_items WHERE task_id IN (?, ?) ORDER BY task_id").bind(a.id, b.id).all<{ task_id: string; answer: string }>();
    expect(Object.fromEntries(answered.results.map((r) => [r.task_id, r.answer]))).toEqual({ [a.id]: "done", [b.id]: "partly" });

    await tick(now + M, { FCM_SERVICE_ACCOUNT: await serviceAccount() });
    expect(fcm.to(token).filter((m) => m.data.kind === "progress").length).toBe(1);
    // A re-sync of the same block does not check it again.
    await sync([block]);
    await tick(now + 2 * M, { FCM_SERVICE_ACCOUNT: await serviceAccount() });
    expect(fcm.to(token).filter((m) => m.data.kind === "progress").length).toBe(1);
  });

  it("AC-7.1 a block whose tasks are all done sends nothing", async () => {
    const token = await phone();
    const fcm = fakeFcm();
    const d = await newTask("Done before", "done");
    const now = Date.now();
    await sync([{ id: crypto.randomUUID(), start: now - 30 * M, end: now - M, task_ids: [d.id] }]);
    await tick(now, { FCM_SERVICE_ACCOUNT: await serviceAccount() });
    expect(fcm.to(token).filter((m) => m.data.kind === "progress").length).toBe(0);
  });

  it("AC-7.2 a block ending while another block runs is held until that block ends", async () => {
    const token = await phone();
    const fcm = fakeFcm();
    const t = await newTask("Held task");
    const now = freeze();
    await sync([
      { id: crypto.randomUUID(), start: now - 40 * M, end: now - M, task_ids: [t.id] },
      { id: crypto.randomUUID(), start: now - 30 * 1000, end: now + 20 * M, task_ids: [] },
    ]);
    const sa = await serviceAccount();
    await tick(now, { FCM_SERVICE_ACCOUNT: sa });
    const held = (await (await personCall("GET", "/notifications?state=held")).json()) as { kind: string; body: string; hold_until: string }[];
    const mine = held.find((n) => n.kind === "progress" && n.body.includes("Held task"))!;
    expect(mine).toBeTruthy();
    expect(Date.parse(mine.hold_until)).toBeGreaterThanOrEqual(now + 20 * M);
    expect(fcm.to(token).some((m) => m.data.kind === "progress" && m.data.body.includes("Held task"))).toBe(false);
    await tick(now + 10 * M, { FCM_SERVICE_ACCOUNT: sa });
    expect(fcm.to(token).some((m) => m.data.kind === "progress" && m.data.body.includes("Held task"))).toBe(false);
    await tick(now + 21 * M, { FCM_SERVICE_ACCOUNT: sa });
    expect(fcm.to(token).filter((m) => m.data.kind === "progress" && m.data.body.includes("Held task")).length).toBe(1);
  });

  it("AC-7.2 a block ending in quiet hours is held until they end", async () => {
    const token = await phone();
    const fcm = fakeFcm();
    const t = await newTask("Quiet task");
    const now = freeze();
    await personCall("PUT", "/settings", { quiet_hours: { start: hhmm(now - 30 * M), end: hhmm(now + 30 * M) } });
    await sync([{ id: crypto.randomUUID(), start: now - 40 * M, end: now - M, task_ids: [t.id] }]);
    const sa = await serviceAccount();
    await tick(now, { FCM_SERVICE_ACCOUNT: sa });
    expect(fcm.to(token).some((m) => m.data.kind === "progress" && m.data.body.includes("Quiet task"))).toBe(false);
    await tick(now + 32 * M, { FCM_SERVICE_ACCOUNT: sa });
    expect(fcm.to(token).filter((m) => m.data.kind === "progress" && m.data.body.includes("Quiet task")).length).toBe(1);
  });

  it("AC-7.3 a failing loop does not stop the lease timer", async () => {
    const key = crypto.randomUUID();
    const past = iso(Date.now() - 2 * M);
    await env.DB.prepare(
      `INSERT INTO jobs (id, lane, repo, path, title, prompt, idempotency_key, state, lease_expires_at, attempts, claimed_by, created_at, updated_at)
       VALUES (?, 'work', ?, '.', 'J', 'p', ?, 'claimed', ?, 0, 'dev-x', ?, ?)`,
    ).bind(key, `r-${key}`, key, past, past, past).run();
    const real = env.DB;
    const broken = new Proxy(real, {
      get(t, k) {
        if (k === "prepare") return (sql: string) => {
          if (/FROM blocks/.test(sql)) throw new Error("boom");
          return t.prepare(sql);
        };
        const v = Reflect.get(t, k);
        return typeof v === "function" ? v.bind(t) : v;
      },
    });
    const errs = vi.spyOn(console, "error").mockImplementation(() => {});
    await tick(fiveMinTick(), { DB: broken as D1Database });
    expect(errs).toHaveBeenCalled();
    const row = await real.prepare("SELECT state, attempts FROM jobs WHERE id = ?").bind(key).first<{ state: string; attempts: number }>();
    expect(row).toEqual({ state: "ready", attempts: 1 });
  });
});
