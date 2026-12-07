import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { auditorsLoop } from "../src/loops/auditors";
import { AUDIT_REPOS } from "../src/routes/auditors";
import { countRows, deviceCall, makeDevice, personCall, type TestDevice } from "./helpers";
import { consoleCall, consoleTurn } from "./console-helpers";

const T = Date.parse("2026-12-01T10:00:00.000Z");
const MIN = 60_000;
const db = env.DB;
const sweeps = (d: TestDevice) => countRows("commands", "device_id = ? AND kind = 'sweep'", d.id);
const pending = (d: TestDevice) => countRows("commands", "device_id = ? AND kind = 'sweep' AND state = 'pending'", d.id);
const laneSweep = (sets: string) => db.prepare(`UPDATE improvement_agents SET ${sets} WHERE key = 'lane-sweep'`).run();
const beat = (d: TestDevice, at: number, disk: number | null, swap: number | null) =>
  db.prepare("INSERT INTO heartbeats (device_id, at, running_jobs, disk_free_gb, swap_pct) VALUES (?, ?, '[]', ?, ?)").bind(d.id, new Date(at).toISOString(), disk, swap).run();

describe("lane-sweep (v3.42)", () => {
  beforeEach(async () => {
    await db.batch([
      db.prepare("DELETE FROM commands"),
      db.prepare("DELETE FROM heartbeats"),
      db.prepare("DELETE FROM kv WHERE key = 'auditors_kill_switch'"),
      db.prepare("UPDATE improvement_agents SET enabled = 0, next_run_at = NULL, last_run_at = NULL, selftest_state = NULL"),
    ]);
    await laneSweep(`enabled = 1, next_run_at = '${new Date(T + 365 * 86_400_000).toISOString()}'`);
  });

  it("sends one pending sweep to every device of every lane when due, then advances next_run_at by a day", async () => {
    const devs = [await makeDevice("personal"), await makeDevice("work"), await makeDevice("hub")];
    await laneSweep(`next_run_at = '${new Date(T - MIN).toISOString()}'`);
    await auditorsLoop(db, T);
    await auditorsLoop(db, T + MIN);
    for (const d of devs) expect(await pending(d), d.lane).toBe(1);
    expect(await db.prepare("SELECT next_run_at FROM improvement_agents WHERE key = 'lane-sweep'").first()).toEqual({ next_run_at: new Date(T + 86_400_000).toISOString() });
    expect(await countRows("jobs", "auditor = 'lane-sweep'")).toBe(0);
  });

  it("sends an early sweep on low disk or high swap at most once an hour", async () => {
    const low = await makeDevice("work");
    const swap = await makeDevice("personal");
    const fine = await makeDevice("hub");
    await beat(low, T - 2 * MIN, 50, 0);
    await beat(low, T - MIN, 10, 0);
    await beat(swap, T - MIN, 100, 60);
    await beat(fine, T - 2 * MIN, 5, 90);
    await beat(fine, T - MIN, 100, 10);
    await auditorsLoop(db, T);
    expect([await sweeps(low), await sweeps(swap), await sweeps(fine)]).toEqual([1, 1, 0]);
    await db.prepare("UPDATE commands SET state = 'done' WHERE device_id = ?").bind(low.id).run();
    await auditorsLoop(db, T + 30 * MIN);
    expect(await sweeps(low)).toBe(1);
    await auditorsLoop(db, T + 61 * MIN);
    expect(await sweeps(low)).toBe(2);
  });

  it("marks scheduled, early and owner sweep commands with their reason, and the sweep report carries it as trigger", async () => {
    const sched = await makeDevice("work");
    const early = await makeDevice("personal");
    await beat(early, T - MIN, 10, 0);
    await laneSweep(`next_run_at = '${new Date(T - MIN).toISOString()}'`);
    await auditorsLoop(db, T);
    const reason = async (d: TestDevice) => (await db.prepare("SELECT id, reason FROM commands WHERE device_id = ? AND kind = 'sweep'").bind(d.id).first<{ id: string; reason: string }>())!;
    expect((await reason(sched)).reason).toBe("scheduled");
    expect((await reason(early)).reason).toBe("early");
    const owner = await makeDevice("hub");
    const posted = await (await personCall("POST", "/commands", { kind: "sweep", devices: [owner.id] })).json() as { id: string; reason: string }[];
    expect(posted[0].reason).toBe("manual");
    for (const [d, trigger] of [[sched, "scheduled"], [early, "early"], [owner, "manual"]] as const) {
      const r = await deviceCall(d, "POST", "/admin/sweeps", { command_id: (await reason(d)).id, dry_run: false, freed_count: 0 });
      expect(r.status).toBe(201);
      expect(await r.json(), trigger).toMatchObject({ trigger });
    }
    expect(await (await deviceCall(owner, "POST", "/admin/sweeps", { dry_run: true })).json()).toMatchObject({ trigger: null });
  });

  it("still returns true and keeps the early sweep when an auditor fails; ignores an inherited key like constructor", async () => {
    const d = await makeDevice("work");
    await beat(d, T - MIN, 10, 0);
    const saved = AUDIT_REPOS["agent-audit"];
    AUDIT_REPOS["agent-audit"] = ["someone/not-a-hub-repo"];
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    await db.prepare("UPDATE improvement_agents SET enabled = 1, next_run_at = ? WHERE key = 'agent-audit'").bind(new Date(T - MIN).toISOString()).run();
    await db.prepare("INSERT OR REPLACE INTO improvement_agents (key, enabled, cadence, next_run_at, updated_at) VALUES ('constructor', 1, 'weekly', ?1, ?1)").bind(new Date(T - MIN).toISOString()).run();
    try {
      await expect(auditorsLoop(db, T)).resolves.toBe(true);
      expect(await sweeps(d)).toBe(1);
      expect(await countRows("jobs", "auditor = 'constructor'")).toBe(0);
    } finally {
      AUDIT_REPOS["agent-audit"] = saved;
      err.mockRestore();
      await db.prepare("DELETE FROM improvement_agents WHERE key = 'constructor'").run();
      await db.prepare("UPDATE improvement_agents SET enabled = 0 WHERE key = 'agent-audit'").run();
    }
  });

  it("sends nothing while lane-sweep is disabled, its self-test failed or the kill switch is on", async () => {
    const low = await makeDevice("work");
    await beat(low, T - MIN, 10, 0);
    const arrange: [string, () => Promise<unknown>][] = [
      ["disabled", () => laneSweep("enabled = 0")],
      ["selftest_failed", () => laneSweep("selftest_state = 'failed'")],
      ["kill_switch", () => db.prepare("INSERT INTO kv (key, value) VALUES ('auditors_kill_switch', '1')").run()],
    ];
    for (const [name, a] of arrange) {
      await laneSweep(`enabled = 1, selftest_state = NULL, next_run_at = '${new Date(T - MIN).toISOString()}'`);
      await db.prepare("DELETE FROM kv WHERE key = 'auditors_kill_switch'").run();
      await a();
      await auditorsLoop(db, T);
      expect(await countRows("commands"), name).toBe(0);
    }
  });

  it("lets the owner POST a sweep command", async () => {
    const d = await makeDevice("work");
    const r = await personCall("POST", "/commands", { kind: "sweep", devices: [d.id] });
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject([{ kind: "sweep", device_id: d.id, state: "pending" }]);
  });

  it("refuses the owner's sweep command with 409 while lane-sweep is disabled, its self-test failed or the kill switch is on", async () => {
    const d = await makeDevice("work");
    const arrange: [string, () => Promise<unknown>][] = [
      ["disabled", () => laneSweep("enabled = 0")],
      ["selftest_failed", () => laneSweep("selftest_state = 'failed'")],
      ["kill_switch", () => db.prepare("INSERT INTO kv (key, value) VALUES ('auditors_kill_switch', '1')").run()],
    ];
    for (const [name, a] of arrange) {
      await laneSweep("enabled = 1, selftest_state = NULL");
      await db.prepare("DELETE FROM kv WHERE key = 'auditors_kill_switch'").run();
      await a();
      const r = await personCall("POST", "/commands", { kind: "sweep", devices: [d.id] });
      expect(r.status, name).toBe(409);
      expect(await r.json()).toMatchObject({ error: "bad_state", detail: expect.stringContaining(name) });
    }
    expect(await countRows("commands")).toBe(0);
    await db.prepare("DELETE FROM kv WHERE key = 'auditors_kill_switch'").run();
    await laneSweep("enabled = 0, selftest_state = NULL");
    expect((await personCall("POST", "/commands", { kind: "update", devices: [d.id] })).status).toBe(200);
  });

  it("stores sweep reports from any lane's device, finishes its command, lists them newest first, refuses a console turn", async () => {
    const p = await makeDevice("personal");
    const cmd = await (await personCall("POST", "/commands", { kind: "sweep", devices: [p.id] })).json() as { id: string }[];
    await deviceCall(p, "POST", "/commands/claim");
    const report = { command_id: cmd[0].id, dry_run: false, freed_count: 3, freed_mb: 812.5, mem_before: 80, mem_after: 60, swap_before: 55, swap_after: 20, details: { killed: ["node"] } };
    const r = await deviceCall(p, "POST", "/admin/sweeps", report);
    expect(r.status).toBe(201);
    expect(await db.prepare("SELECT state FROM commands WHERE id = ?").bind(cmd[0].id).first()).toEqual({ state: "done" });
    expect((await deviceCall(p, "POST", "/admin/sweeps", { dry_run: true })).status).toBe(201);
    expect((await deviceCall(p, "POST", "/admin/sweeps", { dry_run: "no" })).status).toBe(422);

    const hub = await makeDevice("hub");
    const turn = await consoleTurn(hub);
    expect((await consoleCall(hub, "POST", "/admin/sweeps", { dry_run: true }, turn)).status).toBe(403);

    const list = await deviceCall(hub, "GET", `/admin/sweeps?device=${p.id}&limit=5`);
    expect(list.status).toBe(200);
    const body = (await list.json()) as { sweeps: Record<string, unknown>[] };
    expect(body.sweeps.map((s) => s.dry_run)).toEqual([true, false]);
    expect(body.sweeps[1]).toMatchObject({ ...report, device_id: p.id });
    expect((await deviceCall(p, "GET", "/admin/sweeps")).status).toBe(403);
    expect((await personCall("GET", "/admin/sweeps?limit=1")).status).toBe(200);
  });
});
