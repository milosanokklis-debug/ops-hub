import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { countRows, deviceCall, makeDevice, personCall } from "./helpers";

const DEFAULTS = {
  timezone: "America/New_York",
  summary_time: "07:30",
  checkin_time: "21:00",
  quiet_hours: { start: "22:00", end: "07:00" },
  warn_due_within_hours: 24,
  intake_stale_hours: 12,
  heartbeat_stale_min: 5,
  replan_url: null,
  email_to: null,
  device_answer_personal: false,
  device_self_approve: false,
  device_answer_work: false,
  device_self_approve_work: false,
  project_usage_cap_pct: 50,
  project_usage_cap_pct_work: 50,
  device_answer_hub: false,
  device_self_approve_hub: false,
  project_usage_cap_pct_hub: 50,
  d1_daily_read_limit: 500_000_000,
  d1_guard_pct: 80,
  taskmaster_daily: 24,
  report_times: { personal: "08:00", work: "08:00", hub: "08:00", concierge: "08:00" },
};

let seq = 0;
const task = (over: Record<string, unknown> = {}) => ({
  source: "canvas", source_id: `b-${++seq}-${crypto.randomUUID().slice(0, 6)}`, lane: "personal", kind: "homework", title: "Essay",
  url: null, due_at: null, estimate_min: 60, status: "open", important: false, meta: {}, ...over,
});

describe("settings", () => {
  it("AC-3.1 defaults, partial PUT, and 422 on a bad time", async () => {
    const r0 = await personCall("GET", "/settings");
    expect(r0.status).toBe(200);
    expect(await r0.json()).toEqual(DEFAULTS);
    const d = await makeDevice("personal");
    // v3.13: a personal device reads everything except the work-lane permission switches.
    const { device_answer_work: _a, device_self_approve_work: _s, device_answer_hub: _ah, device_self_approve_hub: _sh, ...personalView } = DEFAULTS;
    expect(await (await deviceCall(d, "GET", "/settings")).json()).toEqual(personalView);

    const r1 = await personCall("PUT", "/settings", { summary_time: "06:45", quiet_hours: { start: "23:00", end: "06:30" } });
    expect(r1.status).toBe(200);
    expect(await r1.json()).toEqual({ ...DEFAULTS, summary_time: "06:45", quiet_hours: { start: "23:00", end: "06:30" } });
    const r2 = await personCall("PUT", "/settings", { checkin_time: "20:15" });
    expect(await r2.json()).toEqual({ ...DEFAULTS, summary_time: "06:45", checkin_time: "20:15", quiet_hours: { start: "23:00", end: "06:30" } });

    for (const bad of [{ summary_time: "7:30" }, { checkin_time: "24:00" }, { timezone: "Mars/Base" }, { quiet_hours: { start: "22:00" } }, { replan_url: "http://x" }, { nope: 1 }]) {
      const r = await personCall("PUT", "/settings", bad);
      expect(r.status, JSON.stringify(bad)).toBe(422);
    }
    // A device cannot change settings (person-only route under /d/v1 is 404).
    expect((await deviceCall(d, "PUT", "/settings", { checkin_time: "20:00" })).status).toBe(404);
    expect(((await (await personCall("GET", "/settings")).json()) as { checkin_time: string }).checkin_time).toBe("20:15");
  });
});

describe("usage flag", () => {
  it("AC-3.2 near_limit makes claim 204 while upserts still work; ok lifts it", async () => {
    const w = await makeDevice("work");
    const key = crypto.randomUUID();
    const job = { lane: "work", repo: `o/r-${key}`, path: ".", title: "J", prompt: "p", idempotency_key: key, flow: "v1" };
    expect((await personCall("POST", "/jobs", job)).status).toBe(201);

    const set = await deviceCall(w, "PUT", "/usage", { state: "near_limit" });
    expect(set.status).toBe(200);
    const u = (await set.json()) as { lane: string; state: string; set_at: string; expires_at: string };
    expect(u.lane).toBe("work");
    expect(u.state).toBe("near_limit");
    expect(Date.parse(u.expires_at) - Date.parse(u.set_at)).toBe(300 * 60_000);

    expect((await deviceCall(w, "POST", "/queue/claim")).status).toBe(204);
    const up = await deviceCall(w, "POST", "/tasks/upsert", task({ lane: "work", source: "manual" }));
    expect(up.status).toBe(200);
    // The other lane is not paused.
    const p = await makeDevice("personal");
    const mine = (await (await deviceCall(p, "GET", "/usage")).json()) as { lane: string; state: string }[];
    expect(mine.every((x) => x.lane === "personal")).toBe(true);

    expect((await deviceCall(w, "PUT", "/usage", { state: "ok" })).status).toBe(200);
    const c = await deviceCall(w, "POST", "/queue/claim");
    expect(c.status).toBe(200);
    expect(((await c.json()) as { idempotency_key: string }).idempotency_key).toBe(key);
  });

  it("AC-3.2 a person sets either lane; an expired flag no longer pauses claim", async () => {
    const r = await personCall("PUT", "/usage", { lane: "work", state: "near_limit", ttl_min: 1 });
    expect(r.status).toBe(200);
    expect((await personCall("PUT", "/usage", { state: "near_limit" })).status).toBe(422);
    const all = (await (await personCall("GET", "/usage")).json()) as { lane: string; state: string }[];
    expect(all.find((x) => x.lane === "work")?.state).toBe("near_limit");
    await env.DB.prepare("UPDATE usage_state SET expires_at = ? WHERE lane = 'work'").bind(new Date(Date.now() - 1000).toISOString()).run();
    const w = await makeDevice("work");
    const key = crypto.randomUUID();
    await personCall("POST", "/jobs", { lane: "work", repo: `o/r-${key}`, path: ".", title: "J", prompt: "p", idempotency_key: key, flow: "v1" });
    expect((await deviceCall(w, "POST", "/queue/claim")).status).toBe(200);
  });
});

describe("push register", () => {
  it("AC-3.3 register is idempotent per token; unregister removes it; work devices get 403", async () => {
    const d = await makeDevice("personal");
    const token = `fcm-${crypto.randomUUID()}`;
    const r1 = await deviceCall(d, "POST", "/push/register", { token, platform: "android", name: "pixel" });
    expect(r1.status).toBe(200);
    const b1 = (await r1.json()) as { id: string; platform: string; name: string };
    expect(b1.platform).toBe("android");
    expect(b1.name).toBe("pixel");
    const r2 = await deviceCall(d, "POST", "/push/register", { token, platform: "android", name: "pixel" });
    expect(((await r2.json()) as { id: string }).id).toBe(b1.id);
    expect(await countRows("push_tokens", "token = ?", token)).toBe(1);
    expect((await deviceCall(d, "POST", "/push/register", { token, platform: "pager" })).status).toBe(422);

    expect((await deviceCall(d, "POST", "/push/unregister", { token })).status).toBe(200);
    expect(await countRows("push_tokens", "token = ?", token)).toBe(0);
    expect((await deviceCall(d, "POST", "/push/unregister", { token })).status).toBe(200);

    const w = await makeDevice("work");
    expect((await deviceCall(w, "POST", "/push/register", { token, platform: "android" })).status).toBe(403);
  });
});

describe("upsert status rule (v2.1)", () => {
  it("AC-3.4 a re-sync with status open does not reopen a done task; other fields still update", async () => {
    const d = await makeDevice("personal");
    const body = task();
    const t = (await (await deviceCall(d, "POST", "/tasks/upsert", body)).json()) as { id: string };
    expect((await personCall("PATCH", `/tasks/${t.id}`, { status: "done" })).status).toBe(200);
    const r = await deviceCall(d, "POST", "/tasks/upsert", { ...body, title: "Essay (edited)" });
    const after = (await r.json()) as { status: string; title: string };
    expect(after.status).toBe("done");
    expect(after.title).toBe("Essay (edited)");
    const again = (await (await deviceCall(d, "POST", "/tasks/upsert", { ...body, title: "Essay (edited)", status: "in_progress" })).json()) as { status: string };
    expect(again.status).toBe("done");
    // PATCH still reopens.
    expect(((await (await personCall("PATCH", `/tasks/${t.id}`, { status: "open" })).json()) as { status: string }).status).toBe("open");
  });
});

describe("upsert status rule (v2.1), closed to closed", () => {
  it("AC-3.4 a feed may still move a task between done and dropped", async () => {
    const d = await makeDevice("personal");
    const body = task({ status: "dropped" });
    await deviceCall(d, "POST", "/tasks/upsert", body);
    const done = (await (await deviceCall(d, "POST", "/tasks/upsert", { ...body, status: "done" })).json()) as { status: string };
    expect(done.status).toBe("done");
    const dropped = (await (await deviceCall(d, "POST", "/tasks/upsert", { ...body, status: "dropped" })).json()) as { status: string };
    expect(dropped.status).toBe("dropped");
  });
});

describe("events type filter", () => {
  it("AC-3.5 GET /events?type= returns only that type", async () => {
    const d = await makeDevice("personal");
    await deviceCall(d, "POST", "/tasks/upsert", task());
    await personCall("PUT", "/settings", { intake_stale_hours: 13 });
    const r = await personCall("GET", "/events?type=task.upserted");
    expect(r.status).toBe(200);
    const evs = (await r.json()) as { type: string }[];
    expect(evs.length).toBeGreaterThan(0);
    const all = (await (await personCall("GET", "/events")).json()) as { type: string }[];
    expect(all.some((e) => e.type !== "task.upserted")).toBe(true);
    expect(evs.every((e) => e.type === "task.upserted")).toBe(true);
    const s = (await (await personCall("GET", "/events?type=settings.changed&since=0")).json()) as { type: string }[];
    expect(s.length).toBeGreaterThan(0);
    expect(s.every((e) => e.type === "settings.changed")).toBe(true);
  });
});

describe("upsert url scheme", () => {
  it("AC-1 a non-http(s) url is 422 bad_body and stores no task", async () => {
    const d = await makeDevice("personal");
    for (const url of ["javascript:alert(1)", "data:text/html,x", "not a url", "mailto:a@b.example"]) {
      const body = task({ url });
      const r = await deviceCall(d, "POST", "/tasks/upsert", body);
      expect(r.status).toBe(422);
      expect(((await r.json()) as { error: string }).error).toBe("bad_body");
      expect(await countRows("tasks", "source_id = ?", body.source_id)).toBe(0);
    }
  });

  it("AC-1 http and https urls are stored; null or no url still works", async () => {
    const d = await makeDevice("personal");
    for (const url of ["https://canvas.example/a", "http://x.example/"]) {
      const r = await deviceCall(d, "POST", "/tasks/upsert", task({ url }));
      expect(r.status).toBe(200);
      expect(((await r.json()) as { url: string }).url).toBe(url);
    }
    const noUrl: Record<string, unknown> = task();
    delete noUrl.url;
    for (const body of [task({ url: null }), noUrl]) {
      const r = await deviceCall(d, "POST", "/tasks/upsert", body);
      expect(r.status).toBe(200);
      expect(((await r.json()) as { url: string | null }).url).toBeNull();
    }
  });
});
