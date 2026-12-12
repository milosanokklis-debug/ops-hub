import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { canonicalString, deviceClient, generateDeviceKeys, personClient, verifySignature } from "../src/index.js";

interface Seen { method: string; url: string; headers: Headers; body: string }

function fakeFetch() {
  const seen: Seen[] = [];
  const f = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init);
    seen.push({ method: req.method, url: req.url, headers: req.headers, body: await req.text() });
    return Response.json({ ok: 1 });
  }) as typeof fetch;
  return { f, seen };
}

const BASE = "https://hub.example";
const line = (s: Seen) => `${s.method} ${new URL(s.url).pathname}${new URL(s.url).search}`;
const bodyOf = (s: Seen) => (s.body ? JSON.parse(s.body) : undefined);

describe("contract v2 calls", () => {
  it("AC-2.1 device client sends every v2 device call signed, with the contract path and body", async () => {
    const keys = await generateDeviceKeys();
    const { f, seen } = fakeFetch();
    const c = deviceClient({ baseUrl: BASE, deviceId: "dev-1", privateKey: keys.privateKey, fetch: f });
    await c.taskProgress("t 1", { answer: "partly", minutes_left: 30 });
    await c.quickToday();
    await c.quickNext();
    await c.quickDue();
    await c.intake();
    await c.registerPush({ token: "tok", platform: "android", name: "phone" });
    await c.unregisterPush("tok");
    await c.getSettings();
    await c.setUsage({ state: "near_limit", ttl_min: 60 });
    await c.getUsage();
    await c.getSchedule({ from: "2026-11-25T00:00:00Z", to: "2026-11-26T00:00:00Z" });
    await c.createProposal({ kind: "move", title: "Move study", detail: { event_id: "e1" } });
    await c.listProposals({ state: "pending" });
    await c.listNotifications({ state: "sent" });
    await c.getNotification("n1");
    expect(seen.map(line)).toEqual([
      "POST /d/v1/tasks/t%201/progress",
      "GET /d/v1/quick/today",
      "GET /d/v1/quick/next",
      "GET /d/v1/quick/due",
      "GET /d/v1/intake",
      "POST /d/v1/push/register",
      "POST /d/v1/push/unregister",
      "GET /d/v1/settings",
      "PUT /d/v1/usage",
      "GET /d/v1/usage",
      "GET /d/v1/schedule?from=2026-11-25T00%3A00%3A00Z&to=2026-11-26T00%3A00%3A00Z",
      "POST /d/v1/proposals",
      "GET /d/v1/proposals?state=pending",
      "GET /d/v1/notifications?state=sent",
      "GET /d/v1/notifications/n1",
    ]);
    expect(bodyOf(seen[0])).toEqual({ answer: "partly", minutes_left: 30 });
    expect(bodyOf(seen[5])).toEqual({ token: "tok", platform: "android", name: "phone" });
    expect(bodyOf(seen[6])).toEqual({ token: "tok" });
    expect(bodyOf(seen[8])).toEqual({ state: "near_limit", ttl_min: 60 });
    expect(bodyOf(seen[11])).toEqual({ kind: "move", title: "Move study", detail: { event_id: "e1" } });
    for (const s of seen) {
      expect(s.headers.get("X-Device-Id")).toBe("dev-1");
      const u = new URL(s.url);
      const msg = await canonicalString(s.method, u.pathname + u.search, s.headers.get("X-Timestamp")!, new TextEncoder().encode(s.body));
      expect(await verifySignature(keys.publicKey, s.headers.get("X-Signature")!, msg)).toBe(true);
    }
  });

  it("AC-2.2 person client sends every v2 person call under /v1 with the contract body", async () => {
    const { f, seen } = fakeFetch();
    const c = personClient({ baseUrl: BASE, headers: { "CF-Access-Client-Id": "id" }, fetch: f });
    await c.taskProgress("t1", { answer: "done" });
    await c.quickToday();
    await c.quickNext();
    await c.quickDue();
    await c.intake();
    await c.registerPush({ token: "tok", platform: "web" });
    await c.unregisterPush("tok");
    await c.getSettings();
    await c.putSettings({ summary_time: "07:00", quiet_hours: { start: "23:00", end: "06:30" } });
    await c.setUsage({ lane: "work", state: "ok" });
    await c.getUsage();
    const sched = { from: "2026-11-25T00:00:00Z", to: "2026-11-26T00:00:00Z", blocks: [{ id: "b1", start_at: "2026-11-25T14:00:00Z", end_at: "2026-11-25T15:00:00Z", title: "Study", task_ids: ["t1"], job_id: null }], events: [] };
    await c.putSchedule(sched);
    await c.getSchedule({ from: sched.from, to: sched.to });
    await c.createProposal({ kind: "add", title: "Add gym" });
    await c.listProposals();
    await c.decideProposal("p1", "reject");
    await c.listNotifications({ since: "2026-11-25T00:00:00Z" });
    await c.getNotification("n1");
    await c.listEvents({ type: "replan.requested", since: "42" });
    expect(seen.map(line)).toEqual([
      "POST /v1/tasks/t1/progress",
      "GET /v1/quick/today",
      "GET /v1/quick/next",
      "GET /v1/quick/due",
      "GET /v1/intake",
      "POST /v1/push/register",
      "POST /v1/push/unregister",
      "GET /v1/settings",
      "PUT /v1/settings",
      "PUT /v1/usage",
      "GET /v1/usage",
      "PUT /v1/schedule",
      "GET /v1/schedule?from=2026-11-25T00%3A00%3A00Z&to=2026-11-26T00%3A00%3A00Z",
      "POST /v1/proposals",
      "GET /v1/proposals",
      "POST /v1/proposals/p1/decide",
      "GET /v1/notifications?since=2026-11-25T00%3A00%3A00Z",
      "GET /v1/notifications/n1",
      "GET /v1/events?type=replan.requested&since=42",
    ]);
    expect(bodyOf(seen[0])).toEqual({ answer: "done" });
    expect(bodyOf(seen[8])).toEqual({ summary_time: "07:00", quiet_hours: { start: "23:00", end: "06:30" } });
    expect(bodyOf(seen[9])).toEqual({ lane: "work", state: "ok" });
    expect(bodyOf(seen[11])).toEqual(sched);
    expect(bodyOf(seen[15])).toEqual({ decision: "reject" });
    for (const s of seen) expect(s.headers.get("CF-Access-Client-Id")).toBe("id");
  });

  it("AC-6.3 AC-2.2 the package version is 0.23.0 (contract v3.32)", () => {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    expect(pkg.version).toBe("0.23.0");
  });
});
