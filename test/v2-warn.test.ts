import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deviceCall, makeDevice, personCall } from "./helpers";
import { fakeFcm, serviceAccount, tick } from "./loop-helpers";

const iso = (ms: number) => new Date(ms).toISOString();
const M = 60_000;
const H = 60 * M;
/** The warning loop runs on 5-minute marks: the next one from now. */
const mark = () => Math.ceil(Date.now() / (5 * M)) * 5 * M;
const hhmm = (ms: number) => new Intl.DateTimeFormat("en-GB", { timeZone: "America/New_York", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(ms);

beforeEach(async () => {
  await personCall("PUT", "/settings", { quiet_hours: { start: "00:00", end: "00:00" }, summary_time: "00:00", checkin_time: "00:00" });
  await env.DB.prepare("UPDATE tasks SET status = 'dropped'").run();
  await env.DB.prepare("DELETE FROM blocks").run();
  await env.DB.prepare("DELETE FROM calendar_events").run();
});
afterEach(() => vi.restoreAllMocks());

async function phone() {
  const d = await makeDevice("personal");
  const token = `fcm-${crypto.randomUUID()}`;
  await deviceCall(d, "POST", "/push/register", { token, platform: "android" });
  return token;
}

async function upsert(over: Record<string, unknown>) {
  const body = { source: "canvas", source_id: crypto.randomUUID(), lane: "personal", kind: "homework", title: "T", url: null, due_at: null, estimate_min: null, status: "open", important: false, meta: {}, ...over };
  return (await (await personCall("POST", "/tasks/upsert", body)).json()) as { id: string; title: string; due_at: string };
}

const warnings = (fcm: ReturnType<typeof fakeFcm>, token: string) => fcm.to(token).filter((m) => m.data.kind === "warning");

describe("missed-deadline warning", () => {
  it("AC-9.1 homework due in 20 h with no progress warns with the deadline and next free slot; an email task does not", async () => {
    const token = await phone();
    const fcm = fakeFcm();
    const now = mark();
    const due = now + 20 * H;
    await upsert({ title: "Lab 5 writeup", due_at: iso(due) });
    await upsert({ title: "Reply to advisor", kind: "email", source: "gmail", due_at: iso(due) });
    await personCall("PUT", "/schedule", {
      from: iso(now - H), to: iso(now + H), events: [],
      blocks: [{ id: crypto.randomUUID(), start_at: iso(now - 5 * M), end_at: iso(now + 60 * M), title: "Busy", task_ids: [], job_id: null }],
    });
    await tick(now, { FCM_SERVICE_ACCOUNT: await serviceAccount() });
    const w = warnings(fcm, token);
    expect(w.length).toBe(1);
    expect(w[0].data.title).toContain("Lab 5 writeup");
    expect(w[0].data.body).toContain("Lab 5 writeup");
    expect(w[0].data.body).toContain(hhmm(due));
    expect(w[0].data.body).toContain("Due within 24 hours with no progress.");
    const slot = Math.ceil((now + 60 * M) / (15 * M)) * 15 * M;
    expect(w[0].data.body).toContain(`Next free slot: `);
    expect(w[0].data.body).toMatch(new RegExp(`Next free slot: .*${hhmm(slot)}\\.`));
    expect(fcm.to(token).some((m) => m.data.body.includes("Reply to advisor"))).toBe(false);
  });

  it("AC-9.2 too little time left for the estimate warns; enough time with progress does not", async () => {
    const token = await phone();
    const fcm = fakeFcm();
    const now = mark();
    await upsert({ title: "Big project", due_at: iso(now + 3 * H), estimate_min: 240 });
    const ok = await upsert({ title: "Small quiz", due_at: iso(now + 3 * H), estimate_min: 60 });
    expect((await personCall("POST", `/tasks/${ok.id}/progress`, { answer: "partly", minutes_left: 30 })).status).toBe(200);
    await tick(now, { FCM_SERVICE_ACCOUNT: await serviceAccount() });
    const w = warnings(fcm, token);
    expect(w.map((m) => m.data.title.includes("Big project"))).toEqual([true]);
    expect(w[0].data.body).toContain("About 3 hours left and about 4 hours of work.");
  });

  it("an overdue task's warning says the deadline has passed, not time left", async () => {
    const token = await phone();
    const fcm = fakeFcm();
    const now = mark();
    await upsert({ title: "Late essay", due_at: iso(now - 2 * M), estimate_min: 60 });
    await tick(now, { FCM_SERVICE_ACCOUNT: await serviceAccount() });
    const w = warnings(fcm, token);
    expect(w.length).toBe(1);
    expect(w[0].data.body).toContain("deadline has passed");
    expect(w[0].data.body).not.toContain("left");
  });

  it("overdue tasks are warned only as before: no estimate and in progress is skipped; no estimate and open without progress is warned", async () => {
    const token = await phone();
    const fcm = fakeFcm();
    const now = mark();
    await upsert({ title: "Busy one", status: "in_progress", due_at: iso(now - 2 * M) });
    await upsert({ title: "Idle one", due_at: iso(now - 2 * M) });
    await tick(now, { FCM_SERVICE_ACCOUNT: await serviceAccount() });
    const w = warnings(fcm, token);
    expect(w.map((m) => m.data.title)).toEqual(["Deadline at risk: Idle one"]);
    expect(w[0].data.body).toContain("deadline has passed");
  });

  it("AC-9.3 a warning is sent once per task and deadline", async () => {
    const token = await phone();
    const fcm = fakeFcm();
    const now = mark();
    const t = await upsert({ title: "Once only", due_at: iso(now + 10 * H) });
    const sa = await serviceAccount();
    await tick(now, { FCM_SERVICE_ACCOUNT: sa });
    await tick(now + 5 * M, { FCM_SERVICE_ACCOUNT: sa });
    expect(warnings(fcm, token).length).toBe(1);
    // A moved deadline is a new deadline.
    await personCall("PATCH", `/tasks/${t.id}`, { due_at: iso(now + 9 * H) });
    await tick(now + 10 * M, { FCM_SERVICE_ACCOUNT: sa });
    expect(warnings(fcm, token).length).toBe(2);
  });

  it("AC-2.2 the loop runs every 5 minutes; a task due between two runs still warns once", async () => {
    const token = await phone();
    const fcm = fakeFcm();
    const sa = await serviceAccount();
    const t0 = mark();
    await tick(t0, { FCM_SERVICE_ACCOUNT: sa });
    await upsert({ title: "Due in the gap", due_at: iso(t0 + 3 * M) });
    await tick(t0 + 2 * M, { FCM_SERVICE_ACCOUNT: sa });
    expect(warnings(fcm, token).length).toBe(0);
    await tick(t0 + 5 * M, { FCM_SERVICE_ACCOUNT: sa });
    await tick(t0 + 10 * M, { FCM_SERVICE_ACCOUNT: sa });
    expect(warnings(fcm, token).map((m) => m.data.title)).toEqual(["Deadline at risk: Due in the gap"]);
  });
});
