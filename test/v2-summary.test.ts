import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deviceCall, makeDevice, personCall } from "./helpers";
import { fakeFcm, serviceAccount, tick, fiveMinTick } from "./loop-helpers";

const iso = (ms: number) => new Date(ms).toISOString();
const M = 60_000;
const H = 60 * M;
const hhmm = (ms: number) => new Intl.DateTimeFormat("en-GB", { timeZone: "America/New_York", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(ms);

interface Sent { from: string; to: string; raw: string }
function fakeMail() {
  const sent: Sent[] = [];
  const MAIL = { send: async (m: Record<string, unknown>) => void sent.push({ from: m.from as string, to: m.to as string, raw: String(m["EmailMessage::raw"] ?? m.raw) }) };
  return { sent, MAIL: MAIL as unknown as SendEmail };
}

beforeEach(async () => {
  await personCall("PUT", "/settings", { quiet_hours: { start: "00:00", end: "00:00" }, email_to: "owner@example.edu" });
  await env.DB.prepare("DELETE FROM runs").run();
});
afterEach(() => vi.restoreAllMocks());

async function phone() {
  const d = await makeDevice("personal");
  const token = `fcm-${crypto.randomUUID()}`;
  await deviceCall(d, "POST", "/push/register", { token, platform: "android" });
  return token;
}

async function upsert(over: Record<string, unknown>) {
  const body = { source: "canvas", source_id: crypto.randomUUID(), lane: "personal", kind: "homework", title: "T", url: null, due_at: null, estimate_min: 60, status: "open", important: false, meta: {}, ...over };
  return (await (await personCall("POST", "/tasks/upsert", body)).json()) as { id: string; title: string };
}

const sections = (body: string) => body.split("\n").filter((l) => l && !l.startsWith("- "));

describe("morning summary", () => {
  it("AC-8.1 at summary_time one push and one email with only Today, Canvas and Important email, personal lane only; no second one that day", async () => {
    const token = await phone();
    const fcm = fakeFcm();
    const mail = fakeMail();
    const now = Date.now();
    await personCall("PUT", "/settings", { summary_time: hhmm(now) });
    await upsert({ title: "Calc HW 7", due_at: iso(now + 20 * H) });
    await upsert({ title: "Old canvas thing", due_at: iso(now + 20 * 24 * H) });
    await upsert({ title: "Scholarship reply", source: "gmail", kind: "email", important: true });
    await upsert({ title: "Newsletter", source: "gmail", kind: "email", important: false });
    await upsert({ title: "Work ticket 42", source: "manual", lane: "work", kind: "personal", due_at: iso(now + 5 * H) });
    await personCall("PUT", "/schedule", {
      from: iso(now - M), to: iso(now + 10 * M), events: [{ start_at: iso(now + 2 * M), end_at: iso(now + 3 * M), title: "Dentist" }],
      blocks: [
        { id: crypto.randomUUID(), start_at: iso(now + 4 * M), end_at: iso(now + 5 * M), title: "Study calc", task_ids: [], job_id: null },
        { id: crypto.randomUUID(), start_at: iso(now + 6 * M), end_at: iso(now + 7 * M), title: "Job: fix CI", task_ids: [], job_id: "job-9" },
      ],
    });
    const over = { FCM_SERVICE_ACCOUNT: await serviceAccount(), MAIL: mail.MAIL, EMAIL_FROM: "hub@example.com" };
    await tick(now, over);
    const pushes = fcm.to(token).filter((m) => m.data.kind === "summary");
    expect(pushes.length).toBe(1);
    const body = pushes[0].data.body;
    expect(sections(body)).toEqual(["Today", "Canvas", "Important email"]);
    expect(body).toContain(`- ${hhmm(now + 2 * M)}–${hhmm(now + 3 * M)} Dentist`);
    expect(body).toContain(`- ${hhmm(now + 4 * M)}–${hhmm(now + 5 * M)} Study calc`);
    expect(body).toContain("Calc HW 7");
    expect(body).toContain("Scholarship reply");
    expect(body).not.toContain("Newsletter");
    expect(body).not.toContain("Old canvas thing");
    expect(body).not.toContain("Job: fix CI");
    expect(body).not.toContain("Work ticket 42");
    expect(mail.sent.length).toBe(1);
    expect(mail.sent[0].from).toBe("hub@example.com");
    expect(mail.sent[0].to).toBe("owner@example.edu");
    expect(mail.sent[0].raw).toMatch(/^Subject: Morning summary/m);
    expect(mail.sent[0].raw.replace(/\r\n/g, "\n")).toContain(body);

    await tick(now + M, over);
    expect(fcm.to(token).filter((m) => m.data.kind === "summary").length).toBe(1);
    expect(mail.sent.length).toBe(1);
  });

  it("AC-8.2 stale intake is named with its age", async () => {
    const token = await phone();
    const fcm = fakeFcm();
    const now = Date.now();
    await personCall("PUT", "/settings", { summary_time: hhmm(now), intake_stale_hours: 12 });
    await upsert({ title: "Essay" });
    await env.DB.prepare("UPDATE intake_seen SET last_seen_at = ? WHERE source = 'canvas'").bind(iso(now - 30 * H)).run();
    await tick(now, { FCM_SERVICE_ACCOUNT: await serviceAccount() });
    const body = fcm.to(token).find((m) => m.data.kind === "summary")!.data.body;
    expect(body).toContain("- Canvas data is 30 hours old.");
    expect(sections(body)).toEqual(["Today", "Canvas", "Important email"]);
  });

  it("AC-8.4 without a MAIL binding the push still goes and email.skipped is logged", async () => {
    const token = await phone();
    const fcm = fakeFcm();
    const now = Date.now();
    await personCall("PUT", "/settings", { summary_time: hhmm(now) });
    await tick(now, { FCM_SERVICE_ACCOUNT: await serviceAccount(), MAIL: undefined });
    expect(fcm.to(token).filter((m) => m.data.kind === "summary").length).toBe(1);
    const ev = (await (await personCall("GET", "/events?type=email.skipped")).json()) as { at: string; data: { result: string } }[];
    expect(ev.filter((e) => e.at === iso(now) && e.data.result === "skipped:no_binding").length).toBe(1);
  });

  it("AC-8.4 with MAIL bound but no email_to the push still goes, no email is sent and email.skipped is logged", async () => {
    const token = await phone();
    const fcm = fakeFcm();
    const mail = fakeMail();
    const now = Date.now();
    await personCall("PUT", "/settings", { summary_time: hhmm(now), email_to: null });
    await tick(now, { FCM_SERVICE_ACCOUNT: await serviceAccount(), MAIL: mail.MAIL, EMAIL_FROM: "hub@example.com" });
    expect(fcm.to(token).filter((m) => m.data.kind === "summary").length).toBe(1);
    expect(mail.sent.length).toBe(0);
    const ev = (await (await personCall("GET", "/events?type=email.skipped")).json()) as { at: string; data: { result: string } }[];
    expect(ev.filter((e) => e.at === iso(now) && e.data.result === "skipped:no_email_to").length).toBe(1);
  });
});

describe("evening check-in", () => {
  it("AC-8.3 one checklist of unanswered progress items; they are rolled forward with a rollover replan and not listed again", async () => {
    const token = await phone();
    const fcm = fakeFcm();
    const sa = await serviceAccount();
    const now = fiveMinTick();
    await personCall("PUT", "/settings", { summary_time: hhmm(now + 12 * H), checkin_time: hhmm(now + 2 * M) });
    const a = await upsert({ title: "Unanswered A", source: "manual" });
    const b = await upsert({ title: "Answered B", source: "manual" });
    await personCall("PUT", "/schedule", {
      from: iso(now - 2 * H), to: iso(now), events: [],
      blocks: [{ id: crypto.randomUUID(), start_at: iso(now - H), end_at: iso(now - M), title: "Evening study", task_ids: [a.id, b.id], job_id: null }],
    });
    await tick(now, { FCM_SERVICE_ACCOUNT: sa });
    expect((await personCall("POST", `/tasks/${b.id}/progress`, { answer: "done" })).status).toBe(200);
    await tick(now + 2 * M, { FCM_SERVICE_ACCOUNT: sa });
    const checks = fcm.to(token).filter((m) => m.data.kind === "checkin");
    expect(checks.length).toBe(1);
    const items = JSON.parse(checks[0].data.items) as { task_id: string; actions: { label: string }[] }[];
    expect(items.map((i) => i.task_id)).toEqual([a.id]);
    expect(items[0].actions.map((x) => x.label)).toEqual(["Done", "Partly", "Not started"]);
    expect(checks[0].data.title).toBe("Evening check-in");
    const rolled = await env.DB.prepare("SELECT rolled_at FROM notification_items i JOIN notifications n ON n.id = i.notification_id WHERE n.kind = 'progress' AND i.task_id = ?").bind(a.id).first<{ rolled_at: string | null }>();
    expect(rolled!.rolled_at).not.toBeNull();
    const replans = (await (await personCall("GET", "/events?type=replan.requested")).json()) as { subject_id: string; data: { reason: string } }[];
    expect(replans.filter((e) => e.subject_id === a.id).map((e) => e.data.reason)).toEqual(["rollover"]);
    await tick(now + 3 * M, { FCM_SERVICE_ACCOUNT: sa });
    expect(fcm.to(token).filter((m) => m.data.kind === "checkin").length).toBe(1);
    // Next day's check-in does not list it again.
    await env.DB.prepare("DELETE FROM runs").run();
    await tick(now + 2 * M, { FCM_SERVICE_ACCOUNT: sa });
    const later = fcm.to(token).filter((m) => m.data.kind === "checkin");
    expect(later.length).toBe(1);
  });

  it("AC-8.6 with phone push off (no FCM_SERVICE_ACCOUNT) prompts are on GET /v1/notifications and the check-in still rolls unanswered items", async () => {
    // A later 5-minute mark than the test above: a check-in at the same time would share its dedupe key.
    const now = fiveMinTick(Date.now() + 5 * M);
    await personCall("PUT", "/settings", { summary_time: hhmm(now + 12 * H), checkin_time: hhmm(now + 2 * M) });
    const a = await upsert({ title: "Web only A", source: "manual" });
    await personCall("PUT", "/schedule", {
      from: iso(now - 2 * H), to: iso(now), events: [],
      blocks: [{ id: crypto.randomUUID(), start_at: iso(now - H), end_at: iso(now - M), title: "Web study", task_ids: [a.id], job_id: null }],
    });
    const off = { FCM_SERVICE_ACCOUNT: undefined };
    await tick(now, off);
    type N = { kind: string; state: string; items: { task_id: string }[] };
    const list = async () => (await (await personCall("GET", `/notifications?since=${encodeURIComponent(iso(now - H))}`)).json()) as N[];
    expect((await list()).some((n) => n.kind === "progress" && n.items.some((i) => i.task_id === a.id))).toBe(true);
    await tick(now + 2 * M, off);
    const checks = (await list()).filter((n) => n.kind === "checkin" && n.items.some((i) => i.task_id === a.id));
    expect(checks.length).toBe(1);
    const replans = (await (await personCall("GET", "/events?type=replan.requested")).json()) as { subject_id: string; data: { reason: string } }[];
    expect(replans.filter((e) => e.subject_id === a.id).map((e) => e.data.reason)).toEqual(["rollover"]);
  });
});
