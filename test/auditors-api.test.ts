import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import worker from "../src/index";
import { deviceCall, makeDevice, personCall, personReq } from "./helpers";
import { consoleCall, consoleTurn } from "./console-helpers";

interface Auditor {
  key: string; enabled: boolean; cadence: string; targets: unknown; last_run_at: string | null; next_run_at: string | null; current_target: string | null;
  running_job_id: string | null; selftest: { state: string | null; at: string | null; details: unknown }; stats: Record<string, unknown>;
}
interface List { kill_switch: boolean; auditors: Auditor[] }

const list = async () => (await (await personCall("GET", "/admin/auditors")).json()) as List;
const one = async (key: string) => (await list()).auditors.find((a) => a.key === key)!;

describe("auditor registry (v3.42)", () => {
  it("lists the 5 seeded auditors, disabled, with the kill switch off and zero stats", async () => {
    const l = await list();
    expect(l.kill_switch).toBe(false);
    expect(l.auditors.map((a) => [a.key, a.enabled, a.cadence])).toEqual([["agent-audit", false, "weekly"], ["agent-improver", false, "weekly"], ["hub-audit", false, "weekly"], ["hub-improver", false, "monthly"], ["lane-sweep", false, "daily"]]);
    expect(l.auditors[0]).toMatchObject({ running_job_id: null, selftest: { state: null, at: null, details: null },
      stats: { fix_jobs_started: 0, fix_jobs_merged: 0, cost_usd: 0, fix_cost_usd: 0, findings_open: 0 } });
  });

  it("lets the owner enable, set the cadence and run now; enabling sets next_run_at to now", async () => {
    const t0 = Date.now();
    const r = await personCall("PATCH", "/admin/auditors/hub-audit", { enabled: true, cadence: "daily" });
    expect(r.status).toBe(200);
    let a = await one("hub-audit");
    expect(a).toMatchObject({ enabled: true, cadence: "daily" });
    expect(Date.parse(a.next_run_at!)).toBeGreaterThanOrEqual(t0 - 1000);
    expect(Date.parse(a.next_run_at!)).toBeLessThanOrEqual(Date.now());

    const t1 = Date.now();
    await env.DB.prepare("UPDATE improvement_agents SET next_run_at = '2027-01-01T00:00:00.000Z' WHERE key = 'hub-audit'").run();
    expect((await personCall("PATCH", "/admin/auditors/hub-audit", { run_now: true })).status).toBe(200);
    a = await one("hub-audit");
    expect(Date.parse(a.next_run_at!)).toBeGreaterThanOrEqual(t1 - 1000);
    expect(Date.parse(a.next_run_at!)).toBeLessThanOrEqual(Date.now());
  });

  it("recomputes next_run_at from last_run_at when the cadence changes", async () => {
    const last = "2026-12-01T10:00:00.000Z";
    await env.DB.prepare("UPDATE improvement_agents SET last_run_at = ?, next_run_at = '2026-12-08T10:00:00.000Z' WHERE key = 'lane-sweep'").bind(last).run();
    expect((await personCall("PATCH", "/admin/auditors/lane-sweep", { cadence: "hourly" })).status).toBe(200);
    expect((await one("lane-sweep")).next_run_at).toBe("2026-12-01T11:00:00.000Z");
    await env.DB.prepare("UPDATE improvement_agents SET last_run_at = NULL, next_run_at = NULL, cadence = 'daily' WHERE key = 'lane-sweep'").run();
  });

  it("flips the kill switch", async () => {
    expect((await personCall("PATCH", "/admin/auditors", { kill_switch: true })).status).toBe(200);
    expect((await list()).kill_switch).toBe(true);
    await personCall("PATCH", "/admin/auditors", { kill_switch: false });
    expect((await list()).kill_switch).toBe(false);
  });

  it("lists the kill switch with the stats unchanged", async () => {
    const before = (await list()).auditors.map((a) => a.stats);
    await personCall("PATCH", "/admin/auditors", { kill_switch: true });
    const l = await list();
    expect(l.kill_switch).toBe(true);
    expect(l.auditors.map((a) => a.stats)).toEqual(before);
    await personCall("PATCH", "/admin/auditors", { kill_switch: false });
  });

  it("reads the list, the running jobs and the kill switch in one D1 batch and no other call", async () => {
    const calls: string[] = [];
    const stmt = (st: D1PreparedStatement): D1PreparedStatement =>
      new Proxy(st, {
        get(t, p) {
          const v = Reflect.get(t, p);
          if (typeof v !== "function") return v;
          return (...a: unknown[]) => {
            if (p === "first" || p === "all" || p === "run" || p === "raw") calls.push(`statement.${String(p)}`);
            const r = (v as (...x: unknown[]) => unknown).apply(t, a);
            return p === "bind" ? stmt(r as D1PreparedStatement) : r;
          };
        },
      });
    const spy = new Proxy(env.DB, {
      get(t, p) {
        if (p === "prepare") return (sql: string) => stmt(t.prepare(sql));
        if (p === "batch") return (stmts: D1PreparedStatement[]) => { calls.push("batch"); return t.batch(stmts); };
        const v = Reflect.get(t, p);
        return typeof v === "function" ? v.bind(t) : v;
      },
    });
    const ctx = createExecutionContext();
    const res = await worker.fetch(await personReq("GET", "/admin/auditors"), { ...env, DB: spy }, ctx);
    await waitOnExecutionContext(ctx);
    expect(res.status).toBe(200);
    expect(calls).toEqual(["batch"]);
  });

  it("answers 404 for an unknown key and 422 for a bad body", async () => {
    expect((await personCall("PATCH", "/admin/auditors/nope", { enabled: true })).status).toBe(404);
    for (const body of [{ cadence: "yearly" }, { enabled: "yes" }, { run_now: false }, { other: 1 }])
      expect((await personCall("PATCH", "/admin/auditors/hub-audit", body)).status, JSON.stringify(body)).toBe(422);
    expect((await personCall("PATCH", "/admin/auditors", { kill_switch: "on" })).status).toBe(422);
    expect((await personCall("POST", "/admin/auditors/nope/selftest", { passed: true })).status).toBe(404);
  });

  it("refuses a hub device PATCH, a personal device GET and a console turn with 403 forbidden", async () => {
    const hub = await makeDevice("hub");
    const forbidden = async (r: Response) => {
      expect(r.status).toBe(403);
      expect(((await r.json()) as { error: string }).error).toBe("forbidden");
    };
    await forbidden(await deviceCall(hub, "PATCH", "/admin/auditors/hub-audit", { enabled: true }));
    await forbidden(await deviceCall(hub, "PATCH", "/admin/auditors", { kill_switch: true }));
    await forbidden(await deviceCall(await makeDevice("personal"), "GET", "/admin/auditors"));
    const turn = await consoleTurn(hub);
    await forbidden(await consoleCall(hub, "GET", "/admin/auditors", undefined, turn));
    await forbidden(await consoleCall(hub, "PATCH", "/admin/auditors/hub-audit", { enabled: true }, turn));
    expect((await deviceCall(hub, "GET", "/admin/auditors")).status).toBe(200);
  });

  it("stores a self-test result from a hub device", async () => {
    const hub = await makeDevice("hub");
    const r = await deviceCall(hub, "POST", "/admin/auditors/lane-sweep/selftest", { passed: false, details: { step: "dry run", error: "boom" } });
    expect(r.status).toBe(200);
    const a = await one("lane-sweep");
    expect(a.selftest.state).toBe("failed");
    expect(a.selftest.details).toEqual({ step: "dry run", error: "boom" });
    expect(a.selftest.at).not.toBeNull();
    expect((await deviceCall(await makeDevice("work"), "POST", "/admin/auditors/lane-sweep/selftest", { passed: true })).status).toBe(403);
  });

  it("counts per-auditor stats: fix jobs started and merged, usage cost, fix-job cost and open findings", async () => {
    const db = env.DB;
    const at = "2026-12-01T10:00:00.000Z";
    const d = await makeDevice("hub");
    const job = (id: string, state: string) => db.prepare(`INSERT INTO jobs (id, lane, repo, path, title, prompt, idempotency_key, state, created_at, updated_at, flow)
      VALUES (?, 'hub', 'milosanokklis-debug/ops-hub', '.', 't', 'p', ?, ?, ?, ?, 'v3')`).bind(id, id, state, at, at);
    const finding = (id: string, auditor: string, state: string, fix: string | null) => db.prepare(`INSERT INTO findings (id, auditor, target, kind, fingerprint, summary, state, fix_job_id, created_by, created_at, updated_at)
      VALUES (?, ?, 't', 'k', ?, 's', ?, ?, 'person:o', ?, ?)`).bind(id, auditor, id, state, fix, at, at);
    const usage = (day: string, agent: string, role: string, cost: number) =>
      db.prepare("INSERT INTO usage_daily (day, agent, role, lane, cost_usd) VALUES (?, ?, ?, 'hub', ?)").bind(day, agent, role, cost);
    const run = (key: string, jobId: string, cost: number) =>
      db.prepare("INSERT INTO agent_runs (device_id, lane, run_key, role, agent, job_id, started_at, cost_usd, updated_at) VALUES (?, 'hub', ?, 'builder', 'ops-builder', ?, ?, ?, ?)")
        .bind(d.id, key, jobId, at, cost, at);
    await db.batch([
      job("stat-j1", "done"), job("stat-j2", "building"), job("stat-j3", "done"),
      finding("stat-f1", "agent-audit", "fixed", "stat-j1"), finding("stat-f2", "agent-audit", "fixing", "stat-j2"),
      finding("stat-f3", "agent-audit", "open", null), finding("stat-f4", "hub-audit", "fixed", "stat-j3"),
      usage("2026-11-01", "agent-audit", "auditor", 1.5), usage("2026-12-01", "agent-audit", "auditor", 2.0), usage("2026-12-01", "hub-audit", "auditor", 9),
      run("s1", "stat-j1", 0.25), run("s2", "stat-j2", 0.5), run("s3", "stat-j3", 7),
    ]);
    expect((await one("agent-audit")).stats).toEqual({ fix_jobs_started: 2, fix_jobs_merged: 1, cost_usd: 3.5, fix_cost_usd: 0.75, findings_open: 1, sweep: null });
    expect((await one("hub-audit")).stats).toEqual({ fix_jobs_started: 1, fix_jobs_merged: 1, cost_usd: 9, fix_cost_usd: 7, findings_open: 0, sweep: null });
  });

  it("gives lane-sweep stats.sweep from its real sweeps of the last 7 days, and null with none", async () => {
    const db = env.DB;
    await db.prepare("DELETE FROM sweeps").run();
    expect((await one("lane-sweep")).stats.sweep).toBeNull();
    const d = await makeDevice("work");
    const now = Date.now();
    const ago = (h: number) => new Date(now - h * 3600_000).toISOString();
    const sweep = (at: string, trigger: string | null, dry: number, freed: number, mb: number, mem: [number, number], swap: [number, number]) =>
      db.prepare(`INSERT INTO sweeps (device_id, dry_run, freed_count, freed_mb, mem_before, mem_after, swap_before, swap_after, created_at, trigger)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).bind(d.id, dry, freed, mb, ...mem, ...swap, at, trigger);
    await db.batch([
      sweep(ago(8 * 24), "scheduled", 0, 100, 1000, [90, 10], [90, 10]),
      sweep(ago(48), "scheduled", 0, 2, 100.5, [60, 50], [80, 70]),
      sweep(ago(30), null, 0, 0, 0, [55, 55], [79, 79]),
      sweep(ago(24), "scheduled", 0, 1, 50, [55, 54], [79, 78]),
      sweep(ago(2), "scheduled", 1, 9, 900, [10, 10], [10, 10]),
      sweep(ago(1), "early", 0, 0, 0, [54, 54], [78, 78]),
    ]);
    expect((await one("lane-sweep")).stats.sweep).toEqual({
      last_run_at: ago(1),
      runs: 4, scheduled: 2, early: 1, manual: 0, freed_count: 3, freed_mb: 150.5,
      mem_before: 54, mem_after: 54, swap_before: 78, swap_after: 78, period_days: 7,
    });
    expect((await one("agent-audit")).stats.sweep).toBeNull();
    await db.prepare("DELETE FROM sweeps").run();
  });
});

describe("run_now refuses an auditor that cannot start", () => {
  const db = env.DB;
  const reset = (key: string) => db.batch([
    db.prepare("DELETE FROM kv WHERE key = 'auditors_kill_switch'"),
    db.prepare("DELETE FROM jobs WHERE auditor IS NOT NULL"),
    db.prepare("UPDATE improvement_agents SET enabled = 1, selftest_state = 'passed', next_run_at = '2027-01-01T00:00:00.000Z' WHERE key = ?").bind(key),
  ]);
  const auditJob = (key: string) => db.prepare(`INSERT INTO jobs (id, lane, repo, path, title, prompt, idempotency_key, state, created_at, updated_at, flow, auditor)
    VALUES (?1, 'hub', 'milosanokklis-debug/ops-hub', '.', 't', 'p', ?1, 'building', '2026-12-01T10:00:00.000Z', '2026-12-01T10:00:00.000Z', 'v3', ?2)`)
    .bind(`busy-${key}`, key).run();
  const cases: [string, (key: string) => Promise<unknown>][] = [
    ["kill_switch", () => db.prepare("INSERT INTO kv (key, value) VALUES ('auditors_kill_switch', '1')").run()],
    ["disabled", (key) => db.prepare("UPDATE improvement_agents SET enabled = 0 WHERE key = ?").bind(key).run()],
    ["selftest_failed", (key) => db.prepare("UPDATE improvement_agents SET selftest_state = 'failed' WHERE key = ?").bind(key).run()],
    ["job_open", auditJob],
  ];

  for (const key of ["agent-audit", "hub-audit", "lane-sweep"]) {
    it(`${key}: answers 409 bad_state naming the reason and leaves next_run_at alone`, async () => {
      for (const [reason, arrange] of cases) {
        if (key === "lane-sweep" && reason === "job_open") continue;
        await reset(key);
        await arrange(key);
        const r = await personCall("PATCH", `/admin/auditors/${key}`, { run_now: true });
        expect(r.status, reason).toBe(409);
        const b = (await r.json()) as { error: string; detail: string };
        expect(b.error, reason).toBe("bad_state");
        expect(b.detail.startsWith(`${reason}:`), b.detail).toBe(true);
        expect((await one(key)).next_run_at, reason).toBe("2027-01-01T00:00:00.000Z");
      }
    });
  }

  it("names the first reason when several hold: kill_switch, disabled, selftest_failed, job_open", async () => {
    await reset("agent-audit");
    for (const [want, arrange] of [...cases].reverse()) {
      await arrange("agent-audit");
      const b = (await (await personCall("PATCH", "/admin/auditors/agent-audit", { run_now: true })).json()) as { detail: string };
      expect(b.detail.startsWith(`${want}:`), b.detail).toBe(true);
    }
    await reset("agent-audit");
  });

  it("still accepts enabled and cadence changes on a blocked auditor", async () => {
    await reset("agent-audit");
    await db.prepare("INSERT INTO kv (key, value) VALUES ('auditors_kill_switch', '1')").run();
    expect((await personCall("PATCH", "/admin/auditors/agent-audit", { cadence: "daily" })).status).toBe(200);
    await reset("agent-audit");
  });
});

describe("running_job_id and current_target follow the open job", () => {
  const db = env.DB;
  const job = (id: string, state: string, note: string | null = null) => db.prepare(`INSERT INTO jobs (id, lane, repo, path, title, prompt, idempotency_key, state, note, created_at, updated_at, flow, auditor)
    VALUES (?1, 'hub', 'milosanokklis-debug/ops-controller', '.', 't', 'p', ?1, ?2, ?3, '2026-12-01T10:00:00.000Z', '2026-12-01T10:00:00.000Z', 'v3', 'agent-improver')`)
    .bind(id, state, note).run();

  it("AC-3a with every agent-improver job done or cancelled, running_job_id and current_target are null; with one building, both show", async () => {
    await db.prepare("DELETE FROM jobs WHERE auditor IS NOT NULL").run();
    await db.prepare("UPDATE improvement_agents SET current_target = 'agents/qa-kevin.md' WHERE key = 'agent-improver'").run();
    await job("imp-done", "done");
    await job("imp-cancelled", "failed", "cancelled by owner");
    expect(await one("agent-improver")).toMatchObject({ running_job_id: null, current_target: null });
    await job("imp-open", "building");
    expect(await one("agent-improver")).toMatchObject({ running_job_id: "imp-open", current_target: "agents/qa-kevin.md" });
    await db.batch([db.prepare("DELETE FROM jobs WHERE auditor IS NOT NULL"), db.prepare("UPDATE improvement_agents SET current_target = NULL")]);
  });
});
