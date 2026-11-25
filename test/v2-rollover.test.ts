import { env } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { call, deviceCall, makeDevice, personCall } from "./helpers";
import { fakeFcm, serviceAccount, tick } from "./loop-helpers";

afterEach(() => vi.restoreAllMocks());
const iso = (ms: number) => new Date(ms).toISOString();
const M = 60_000;
const hhmm = (ms: number) => new Intl.DateTimeFormat("en-GB", { timeZone: "America/New_York", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(ms);

describe("evening check-in roll forward", () => {
  it("AC-8.3 a task answered Not started rolls to the evening check-in with a rollover replan", async () => {
    await env.DB.prepare("DELETE FROM runs").run();
    const d = await makeDevice("personal");
    const token = `fcm-${crypto.randomUUID()}`;
    await deviceCall(d, "POST", "/push/register", { token, platform: "android" });
    const fcm = fakeFcm();
    const sa = await serviceAccount();
    const now = Date.now();
    await personCall("PUT", "/settings", { quiet_hours: { start: "00:00", end: "00:00" }, summary_time: hhmm(now + 12 * 60 * M), checkin_time: hhmm(now + 2 * M) });
    const t = (await (await personCall("POST", "/tasks/upsert", { source: "manual", source_id: crypto.randomUUID(), lane: "personal", kind: "homework", title: "Not started yet", url: null, due_at: null, estimate_min: 30, status: "open", important: false, meta: {} })).json()) as { id: string };
    await personCall("PUT", "/schedule", { from: iso(now - 7200_000), to: iso(now), events: [], blocks: [{ id: crypto.randomUUID(), start_at: iso(now - 60 * M), end_at: iso(now - M), title: "Block NS", task_ids: [t.id], job_id: null }] });
    await tick(now, { FCM_SERVICE_ACCOUNT: sa });
    const p = fcm.to(token).find((m) => m.data.kind === "progress" && m.data.title.includes("Block NS"))!;
    const ns = (JSON.parse(p.data.items) as { actions: { label: string; url: string }[] }[])[0].actions.find((a) => a.label === "Not started")!.url;
    expect((await call(new Request(ns, { method: "POST" }))).status).toBe(200);
    await tick(now + 2 * M, { FCM_SERVICE_ACCOUNT: sa });
    const check = fcm.to(token).filter((m) => m.data.kind === "checkin");
    expect(check.length).toBe(1);
    expect((JSON.parse(check[0].data.items) as { task_id: string }[]).map((i) => i.task_id)).toEqual([t.id]);
    const replans = (await (await personCall("GET", "/events?type=replan.requested")).json()) as { subject_id: string; data: { reason: string } }[];
    expect(replans.filter((e) => e.subject_id === t.id).map((e) => e.data.reason)).toEqual(["rollover"]);
  });
});
