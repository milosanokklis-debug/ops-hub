import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { hubLoops } from "../src/tick";
import { deviceCall, makeDevice, personCall, type TestDevice } from "./helpers";

const EMAIL = {
  senders_include: [], senders_exclude: [], labels: [], subject_keywords: [], keywords: [],
  importance_rule: "rule", lookback_days: 7, max_threads: 500, reply_window_days: 30, context_notes: "", context_links: [],
};
const SEED = { agent: "email", settings: EMAIL, schedule: { days: [], times: ["06:00", "12:00"] }, paused: false };

interface Sync { lane?: string; agents: { agent: string; version: number; settings: Record<string, unknown>; schedule: unknown; paused: boolean }[]; run_requests: { id: string; agent: string; state: string }[] }

async function seededDevice(): Promise<TestDevice> {
  const d = await makeDevice("personal");
  expect((await deviceCall(d, "POST", "/pc-agents/seed", SEED)).status).toBe(200);
  return d;
}

const sync = async (d: TestDevice, q = "") => (await (await deviceCall(d, "GET", `/pc-agents/sync${q}`)).json()) as Sync;

describe("v3.73 device routes for PC timer agents", () => {
  it("seed writes v1 by the device with the note defaults; a second seed gets 409; sync returns the current version", async () => {
    const d = await makeDevice("personal");
    expect((await sync(d)).agents).toEqual([]);
    const r = await deviceCall(d, "POST", "/pc-agents/seed", SEED);
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ version: 1, changed_by: `device:${d.id}`, note: "defaults", paused: false });
    expect((await deviceCall(d, "POST", "/pc-agents/seed", SEED)).status).toBe(409);
    await personCall("PUT", `/pc-agents/${d.id}/email`, { ...SEED, agent: undefined, schedule: { days: ["mon"], times: ["07:15"] }, base_version: 1 });
    const s = await sync(d);
    expect(s.agents).toHaveLength(1);
    expect(s.agents[0]).toMatchObject({ agent: "email", version: 2, schedule: { days: ["mon"], times: ["07:15"] }, settings: EMAIL });
  });

  it("seed is validated like a PUT", async () => {
    const d = await makeDevice("personal");
    const r = await deviceCall(d, "POST", "/pc-agents/seed", { ...SEED, settings: { ...EMAIL, password: "x" } });
    expect(r.status).toBe(422);
    expect(await r.json()).toMatchObject({ field: "settings.password" });
    expect((await deviceCall(d, "POST", "/pc-agents/seed", { ...SEED, agent: "slides" })).status).toBe(422);
  });

  it("two racing syncs: exactly one claims the pending run request", async () => {
    const d = await seededDevice();
    const req = (await (await personCall("POST", `/pc-agents/${d.id}/email/run`)).json()) as { id: string };
    const [a, b] = await Promise.all([sync(d), sync(d)]);
    const claimed = [...a.run_requests, ...b.run_requests];
    expect(claimed).toHaveLength(1);
    expect(claimed[0]).toMatchObject({ id: req.id, agent: "email", state: "claimed" });
    expect((await sync(d)).run_requests).toEqual([]);
  });

  it("sync with ?agent= reads that agent's settings and claims nothing", async () => {
    const d = await seededDevice();
    await personCall("POST", `/pc-agents/${d.id}/email/run`);
    const s = await sync(d, "?agent=email");
    expect(s.agents.map((x) => x.agent)).toEqual(["email"]);
    expect(s.run_requests).toEqual([]);
    expect((await sync(d)).run_requests).toHaveLength(1);
    expect((await deviceCall(d, "GET", "/pc-agents/sync?agent=slides")).status).toBe(422);
  });

  it("v3.91: sync returns the caller's registered lane, with and without ?agent=", async () => {
    const d = await makeDevice("hub");
    expect((await sync(d)).lane).toBe("hub");
    expect((await sync(d, "?agent=canvas")).lane).toBe("hub");
    expect((await sync(await makeDevice("personal"))).lane).toBe("personal");
  });

  it("status and run results: a device reports only its own rows", async () => {
    const a = await seededDevice();
    const b = await seededDevice();
    const st = await deviceCall(a, "POST", "/pc-agents/status", { agents: [{ agent: "email", applied_version: 1, next_run_at: "2026-12-02T06:00:00Z", timer_state: "active" }] });
    expect(st.status).toBe(200);
    const list = (await (await personCall("GET", "/pc-agents")).json()) as { device_id: string; status: { applied_version: number; next_run_at: string } | null }[];
    expect(list.find((r) => r.device_id === a.id)!.status).toMatchObject({ applied_version: 1, next_run_at: "2026-12-02T06:00:00.000Z" });
    expect(list.find((r) => r.device_id === b.id)!.status).toBeNull();
    expect((await deviceCall(a, "POST", "/pc-agents/status", { agents: [{ agent: "email", applied_version: 1, next_run_at: null, timer_state: "active", x: 1 }] })).status).toBe(422);

    const req = (await (await personCall("POST", `/pc-agents/${a.id}/email/run`)).json()) as { id: string };
    expect((await sync(b)).run_requests).toEqual([]);
    expect((await sync(a)).run_requests.map((r) => r.id)).toEqual([req.id]);
    expect((await deviceCall(b, "POST", `/pc-agents/runs/${req.id}/result`, { ok: true, note: "started" })).status).toBe(403);
    const done = await deviceCall(a, "POST", `/pc-agents/runs/${req.id}/result`, { ok: false, note: "already running" });
    expect(done.status).toBe(200);
    expect(await done.json()).toMatchObject({ id: req.id, state: "done", result: { ok: false, note: "already running" } });
    expect((await deviceCall(a, "POST", `/pc-agents/runs/${req.id}/result`, { ok: true, note: "again" })).status).toBe(409);
    expect((await deviceCall(a, "POST", "/pc-agents/runs/nope/result", { ok: true, note: "x" })).status).toBe(404);
  });

  it("the five-minute tick sweeps a claimed request after 2 h and a pending one after 24 h to done with result null", async () => {
    const d = await seededDevice();
    const now = Math.floor(Date.now() / 300_000) * 300_000;
    const at = (h: number) => new Date(now - h * 3_600_000).toISOString();
    const ins = (id: string, agent: string, state: string, created: string, claimed: string | null) =>
      env.DB.prepare("INSERT INTO pc_agent_run_requests (id, device_id, agent, state, created_by, created_at, claimed_at) VALUES (?, ?, ?, ?, 'person:o', ?, ?)")
        .bind(id, d.id, agent, state, created, claimed).run();
    await ins(`c-${d.id}`, "email", "claimed", at(3), at(2.5));
    await ins(`p-${d.id}`, "canvas", "pending", at(25), null);
    await ins(`f-${d.id}`, "scholarships", "claimed", at(1.5), at(1));
    const loop = (ms: number) => hubLoops(env, ms, () => {}).find(([n]) => n === "pcagents")![1]();
    const row = (id: string) => env.DB.prepare("SELECT state, result, finished_at FROM pc_agent_run_requests WHERE id = ?").bind(id).first<{ state: string; result: string | null; finished_at: string | null }>();
    await loop(now + 60_000);
    expect(await row(`c-${d.id}`)).toMatchObject({ state: "claimed" });
    await loop(now);
    expect(await row(`c-${d.id}`)).toMatchObject({ state: "done", result: null });
    expect((await row(`c-${d.id}`))!.finished_at).not.toBeNull();
    expect(await row(`p-${d.id}`)).toMatchObject({ state: "done", result: null });
    expect(await row(`f-${d.id}`)).toMatchObject({ state: "claimed" });
  });

  it("v3.75: the sweep times out a login after 10 min pending or 20 min claimed with a note; a run of the same age stays", async () => {
    const d = await seededDevice();
    const now = Math.floor(Date.now() / 300_000) * 300_000;
    const at = (min: number) => new Date(now - min * 60_000).toISOString();
    const ins = (id: string, agent: string, action: string, state: string, created: string, claimed: string | null) =>
      env.DB.prepare("INSERT INTO pc_agent_run_requests (id, device_id, agent, action, label, state, created_by, created_at, claimed_at) VALUES (?, ?, ?, ?, ?, ?, 'person:o', ?, ?)")
        .bind(id, d.id, agent, action, action === "login" ? "school2" : null, state, created, claimed).run();
    await ins(`lp-${d.id}`, "canvas", "login", "pending", at(11), null);
    await ins(`rp-${d.id}`, "email", "run", "pending", at(11), null);
    const loop = (ms: number) => hubLoops(env, ms, () => {}).find(([n]) => n === "pcagents")![1]();
    const row = (id: string) => env.DB.prepare("SELECT state, result FROM pc_agent_run_requests WHERE id = ?").bind(id).first<{ state: string; result: string | null }>();
    await loop(now);
    const lp = (await row(`lp-${d.id}`))!;
    expect(lp.state).toBe("done");
    expect(JSON.parse(lp.result!)).toEqual({ ok: false, note: expect.stringMatching(/^timed out: the PC did not pick it up/) });
    expect(await row(`rp-${d.id}`)).toMatchObject({ state: "pending" });

    await env.DB.prepare("DELETE FROM pc_agent_run_requests WHERE device_id = ?").bind(d.id).run();
    await ins(`lc-${d.id}`, "canvas", "login", "claimed", at(25), at(21));
    await ins(`ln-${d.id}`, "scholarships", "login", "claimed", at(25), at(19));
    await loop(now);
    expect(JSON.parse((await row(`lc-${d.id}`))!.result!)).toEqual({ ok: false, note: expect.stringMatching(/^timed out: nobody finished the sign-in/) });
    expect(await row(`ln-${d.id}`)).toMatchObject({ state: "claimed" });
  });

  it("a person cannot call the device routes", async () => {
    expect((await personCall("GET", "/pc-agents/sync")).status).toBe(404);
    expect((await personCall("POST", "/pc-agents/seed", SEED)).status).toBe(404);
  });
});
