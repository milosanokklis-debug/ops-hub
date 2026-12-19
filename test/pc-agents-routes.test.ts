import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { deviceCall, makeDevice, personCall, type TestDevice } from "./helpers";

const EMAIL = {
  senders_include: [], senders_exclude: [], labels: [], subject_keywords: [], keywords: [],
  importance_rule: "rule", lookback_days: 7, max_threads: 500, reply_window_days: 30, context_notes: "", context_links: [],
};
const V1 = { settings: EMAIL, schedule: { days: [], times: ["06:00", "12:00"] }, paused: false };

interface Version { version: number; settings: Record<string, unknown>; schedule: { days: string[]; times: string[] }; paused: boolean; changed_by: string; changed_at: string; note: string | null }

async function seeded(): Promise<TestDevice> {
  const d = await makeDevice("personal");
  await env.DB.prepare(
    "INSERT INTO pc_agent_settings (device_id, agent, version, settings, schedule, paused, changed_by, changed_at, note) VALUES (?, 'email', 1, ?, ?, 0, ?, ?, 'defaults')",
  ).bind(d.id, JSON.stringify(V1.settings), JSON.stringify(V1.schedule), `device:${d.id}`, "2026-12-01T00:00:00.000Z").run();
  await env.DB.prepare("INSERT INTO pc_agent_status (device_id, agent) VALUES (?, 'email')").bind(d.id).run();
  return d;
}

const put = (d: TestDevice, body: unknown) => personCall("PUT", `/pc-agents/${d.id}/email`, body);

describe("v3.73 owner routes for PC timer agents", () => {
  it("a PUT with the current base_version writes v2 with the person as changed_by; history lists it", async () => {
    const d = await seeded();
    const r = await put(d, { ...V1, schedule: { days: ["mon", "wed"], times: ["07:15"] }, base_version: 1, note: "later" });
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ version: 2, schedule: { days: ["mon", "wed"], times: ["07:15"] }, changed_by: "person:owner@example.edu", note: "later" });
    const h = (await (await personCall("GET", `/pc-agents/${d.id}/email/history`)).json()) as Version[];
    expect(h.map((v) => v.version)).toEqual([2, 1]);
    expect(h[0].changed_by).toBe("person:owner@example.edu");
    expect(Date.parse(h[0].changed_at)).toBeGreaterThan(0);
    expect(h[1]).toMatchObject({ changed_by: `device:${d.id}`, note: "defaults" });
  });

  it("a second PUT on a stale base_version gets 409 version_conflict and writes nothing", async () => {
    const d = await seeded();
    expect((await put(d, { ...V1, base_version: 1 })).status).toBe(200);
    const r = await put(d, { ...V1, paused: true, base_version: 1 });
    expect(r.status).toBe(409);
    expect(await r.json()).toMatchObject({ error: "version_conflict" });
    const ahead = await put(d, { ...V1, base_version: 7 });
    expect(ahead.status).toBe(409);
    expect((await env.DB.prepare("SELECT MAX(version) AS v FROM pc_agent_settings WHERE device_id = ?").bind(d.id).first<{ v: number }>())!.v).toBe(2);
  });

  it("an invalid PUT is refused with 422 and the field; an unseeded agent is 404", async () => {
    const d = await seeded();
    const r = await put(d, { ...V1, schedule: { days: [], times: ["25:00"] }, base_version: 1 });
    expect(r.status).toBe(422);
    expect(await r.json()).toMatchObject({ field: "schedule.times[0]" });
    const s = await put(d, { ...V1, settings: { ...EMAIL, keywords: ["ghp_abcdefghijklmnopqrstu"] }, base_version: 1 });
    expect(s.status).toBe(422);
    expect(await s.text()).not.toContain("ghp_abc");
    expect((await put(d, { ...V1, base_version: 1, extra: 1 })).status).toBe(422);
    expect((await personCall("PUT", `/pc-agents/${d.id}/canvas`, { settings: { canvas_url: "https://x.instructure.com", context_notes: "" }, schedule: V1.schedule, paused: false, base_version: 1 })).status).toBe(404);
    expect((await personCall("PUT", `/pc-agents/${d.id}/slides`, { ...V1, base_version: 1 })).status).toBe(422);
  });

  it("revert to v1 writes v3 with v1's content; a stale base or unknown version is refused", async () => {
    const d = await seeded();
    await put(d, { ...V1, settings: { ...EMAIL, keywords: ["exam"] }, schedule: { days: ["fri"], times: ["09:00"] }, paused: true, base_version: 1 });
    const r = await personCall("POST", `/pc-agents/${d.id}/email/revert`, { version: 1, base_version: 2 });
    expect(r.status).toBe(200);
    const v3 = (await r.json()) as Version;
    expect(v3).toMatchObject({ version: 3, settings: V1.settings, schedule: V1.schedule, paused: false, changed_by: "person:owner@example.edu", note: "revert to v1" });
    expect((await personCall("POST", `/pc-agents/${d.id}/email/revert`, { version: 1, base_version: 2 })).status).toBe(409);
    expect((await personCall("POST", `/pc-agents/${d.id}/email/revert`, { version: 9, base_version: 3 })).status).toBe(404);
    const h = (await (await personCall("GET", `/pc-agents/${d.id}/email/history?limit=2`)).json()) as Version[];
    expect(h.map((v) => v.version)).toEqual([3, 2]);
  });

  it("run now makes one pending request; a second returns the same one", async () => {
    const d = await seeded();
    const a = await personCall("POST", `/pc-agents/${d.id}/email/run`);
    expect(a.status).toBe(200);
    const ra = (await a.json()) as { id: string; state: string; created_by: string };
    expect(ra).toMatchObject({ state: "pending", created_by: "person:owner@example.edu" });
    const rb = (await (await personCall("POST", `/pc-agents/${d.id}/email/run`)).json()) as { id: string };
    expect(rb.id).toBe(ra.id);
    expect((await personCall("POST", `/pc-agents/${d.id}/scholarships/run`)).status).toBe(404);
  });

  it("GET /pc-agents lists the current version with status, feed health (the last run) and the pending request", async () => {
    const d = await seeded();
    await put(d, { ...V1, paused: true, base_version: 1 });
    await personCall("POST", `/pc-agents/${d.id}/email/run`);
    await env.DB.prepare("UPDATE pc_agent_status SET applied_version = 2, next_run_at = '2026-12-02T06:00:00.000Z', timer_state = 'inactive', reported_at = '2026-12-01T00:00:00.000Z' WHERE device_id = ?").bind(d.id).run();
    await deviceCall(d, "POST", "/feeds/health", { feed: "email", last_success_at: "2026-12-01T06:01:00Z", items: 3 });
    const list = (await (await personCall("GET", "/pc-agents")).json()) as Record<string, unknown>[];
    const row = list.find((r) => r.device_id === d.id && r.agent === "email")!;
    expect(row).toMatchObject({
      device_name: d.id, version: 2, paused: true, settings: EMAIL, schedule: V1.schedule,
      status: { applied_version: 2, next_run_at: "2026-12-02T06:00:00.000Z", timer_state: "inactive" },
      feed_health: { last_success_at: "2026-12-01T06:01:00.000Z", last_error_at: null },
      run_request: { state: "pending", created_by: "person:owner@example.edu" },
    });
    expect(list.filter((r) => r.device_id === d.id)).toHaveLength(1);
  });

  it("GET /pc-agents carries the last run from runs qol:<agent> of that device; none is null", async () => {
    const d = await seeded();
    const other = await seeded();
    const none = await seeded();
    await deviceCall(d, "POST", "/runs", { run_key: `a-${d.id}`, role: "qol", agent: "qol:email", started_at: "2026-12-01T06:00:00Z", ended_at: "2026-12-01T06:01:00Z", outcome: "done" });
    await deviceCall(d, "POST", "/runs", { run_key: `b-${d.id}`, role: "qol", agent: "qol:email", started_at: "2026-12-01T12:00:00Z", ended_at: "2026-12-01T12:02:00Z", outcome: "error" });
    await deviceCall(other, "POST", "/runs", { run_key: `c-${other.id}`, role: "qol", agent: "qol:email", started_at: "2026-12-02T06:00:00Z", ended_at: null, outcome: null });
    const list = (await (await personCall("GET", "/pc-agents")).json()) as Record<string, unknown>[];
    const row = (id: string) => list.find((r) => r.device_id === id && r.agent === "email")!;
    expect(row(d.id).last_run).toEqual({ started_at: "2026-12-01T12:00:00.000Z", ended_at: "2026-12-01T12:02:00.000Z", outcome: "error" });
    expect(row(other.id).last_run).toEqual({ started_at: "2026-12-02T06:00:00.000Z", ended_at: null, outcome: null });
    expect(row(none.id).last_run).toBeNull();
  });

  it("a device caller gets 403 on the owner routes", async () => {
    const d = await seeded();
    expect((await deviceCall(d, "GET", "/pc-agents")).status).toBe(403);
    expect((await deviceCall(d, "PUT", `/pc-agents/${d.id}/email`, { ...V1, base_version: 1 })).status).toBe(403);
    expect((await deviceCall(d, "GET", `/pc-agents/${d.id}/email/history`)).status).toBe(403);
    expect((await deviceCall(d, "POST", `/pc-agents/${d.id}/email/revert`, { version: 1, base_version: 1 })).status).toBe(403);
    expect((await deviceCall(d, "POST", `/pc-agents/${d.id}/email/run`)).status).toBe(403);
  });
});

describe("v3.74 Canvas sign-in requests", () => {
  async function canvasDevice(): Promise<TestDevice> {
    const d = await seeded();
    await env.DB.prepare(
      "INSERT INTO pc_agent_settings (device_id, agent, version, settings, schedule, paused, changed_by, changed_at, note) VALUES (?, 'canvas', 1, '{}', '{\"days\":[],\"times\":[\"06:00\"]}', 0, 'device:x', '2026-12-01T00:00:00.000Z', 'defaults')",
    ).bind(d.id).run();
    return d;
  }
  const login = (d: TestDevice, body: unknown) => personCall("POST", `/pc-agents/${d.id}/canvas/login`, body);
  interface Req { id: string; action: string; label: string | null; state: string; result: unknown }
  const sync = async (d: TestDevice, q = "") => ((await (await deviceCall(d, "GET", `/pc-agents/sync${q}`)).json()) as { run_requests: Req[] }).run_requests;

  it("the owner's login makes one pending login row; only a sync with ?login=1 claims it, with action and label", async () => {
    const d = await canvasDevice();
    const r = await login(d, { label: "school2" });
    expect(r.status).toBe(200);
    const row = (await r.json()) as Req;
    expect(row).toMatchObject({ action: "login", label: "school2", state: "pending", agent: "canvas" });
    expect(((await (await login(d, { label: "school2" })).json()) as Req).id).toBe(row.id);
    expect(await sync(d)).toEqual([]);
    const claimed = await sync(d, "?login=1");
    expect(claimed).toHaveLength(1);
    expect(claimed[0]).toMatchObject({ id: row.id, action: "login", label: "school2", state: "claimed" });
    const read = await personCall("GET", `/pc-agents/requests/${row.id}`);
    expect(await read.json()).toMatchObject({ id: row.id, state: "claimed", result: null });
    await deviceCall(d, "POST", `/pc-agents/runs/${row.id}/result`, { ok: true, note: "signed in" });
    expect(await (await personCall("GET", `/pc-agents/requests/${row.id}`)).json()).toMatchObject({ state: "done", result: { ok: true, note: "signed in" } });
    expect((await personCall("GET", "/pc-agents/requests/nope")).status).toBe(404);
  });

  it("a sync with ?login=1 still claims run requests", async () => {
    const d = await canvasDevice();
    const run = (await (await personCall("POST", `/pc-agents/${d.id}/email/run`)).json()) as Req;
    expect((await sync(d, "?login=1")).map((x) => [x.id, x.action])).toEqual([[run.id, "run"]]);
  });

  it("a bad label is 422, an unseeded canvas is 404, a device caller is 403", async () => {
    const d = await canvasDevice();
    for (const label of ["bad label!", "", "a".repeat(33), "-lead", "_lead", 5, undefined]) expect((await login(d, { label })).status).toBe(422);
    expect((await login(d, { label: "ok", x: 1 })).status).toBe(422);
    expect((await personCall("POST", `/pc-agents/${(await seeded()).id}/canvas/login`, { label: "school" })).status).toBe(404);
    expect((await deviceCall(d, "POST", `/pc-agents/${d.id}/canvas/login`, { label: "school" })).status).toBe(403);
    expect((await deviceCall(d, "GET", "/pc-agents/requests/x")).status).toBe(403);
  });

  it("an active canvas run or another label's login is 409 busy with the active row's action and label", async () => {
    const d = await canvasDevice();
    await personCall("POST", `/pc-agents/${d.id}/canvas/run`);
    const busy = await login(d, { label: "school" });
    expect(busy.status).toBe(409);
    expect(await busy.json()).toMatchObject({ error: "busy", action: "run", label: null });
    const e = await canvasDevice();
    await login(e, { label: "school" });
    const other = await login(e, { label: "school2" });
    expect(other.status).toBe(409);
    expect(await other.json()).toMatchObject({ error: "busy", action: "login", label: "school" });
  });
});
