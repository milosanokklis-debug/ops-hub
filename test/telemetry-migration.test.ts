import { applyD1Migrations, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";

// Migration 0026 runs on the second, empty database (MIG_DB): everything before it, a run and a heartbeat, then 0026.
const all = env.TEST_MIGRATIONS;
const db = env.MIG_DB;
const at = "2026-12-01T10:00:00.000Z";

const run = (key: string, role: string) =>
  db.prepare("INSERT INTO agent_runs (device_id, lane, run_key, role, started_at, updated_at) VALUES ('d1', 'hub', ?, ?, ?, ?)").bind(key, role, at, at);
const cols = async (t: string) => (await db.prepare(`SELECT name FROM pragma_table_info('${t}')`).all<{ name: string }>()).results.map((r) => r.name);
const indexes = async (t: string) =>
  (await db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = ? AND name NOT LIKE 'sqlite_%' ORDER BY name").bind(t).all<{ name: string }>()).results.map((r) => r.name);

describe("migration 0026 (telemetry)", () => {
  it("rebuilds agent_runs with agent and the new roles, keeps rows and ids, adds the telemetry tables and columns", async () => {
    expect(all.map((m) => m.name)).toContain("0026_telemetry.sql");
    await applyD1Migrations(db, all.filter((m) => m.name < "0026"));
    await db.batch([
      db.prepare("INSERT INTO devices (id, name, lane, public_key, created_at) VALUES ('d1', 'pc', 'hub', 'k', ?)").bind(at),
      db.prepare("INSERT INTO agent_runs (id, device_id, lane, run_key, role, started_at, updated_at) VALUES (500, 'd1', 'hub', 'old', 'builder', ?, ?)").bind(at, at),
      run("gone", "builder"),
      db.prepare("INSERT INTO heartbeats (device_id, at, running_jobs, disk_free_gb) VALUES ('d1', ?, '[]', 12)").bind(at),
    ]);
    await db.prepare("DELETE FROM agent_runs WHERE run_key = 'gone'").run();
    const before = await db.prepare("SELECT * FROM agent_runs").all();
    const idxBefore = await indexes("agent_runs");

    await applyD1Migrations(db, all);

    expect((await db.prepare("SELECT * FROM agent_runs").all()).results).toEqual(before.results.map((r) => ({ ...r, agent: "ops-builder" })));
    expect(await indexes("agent_runs")).toEqual(expect.arrayContaining([...idxBefore, "agent_runs_agent"]));
    const cs = await cols("agent_runs");
    expect(cs.indexOf("agent")).toBe(cs.indexOf("role") + 1);
    for (const role of ["qa", "planner", "scribe", "auditor", "qol"]) await run(`r-${role}`, role).run();
    await expect(run("bad", "bogus").run()).rejects.toThrow(/CHECK/);
    // AUTOINCREMENT: the deleted row 501 is never reused.
    expect((await db.prepare("SELECT min(id) AS id FROM agent_runs WHERE run_key LIKE 'r-%'").first<{ id: number }>())?.id).toBeGreaterThan(501);
    expect((await db.prepare("PRAGMA foreign_key_check").all()).results).toEqual([]);

    expect(await db.prepare("SELECT disk_free_gb, cpu_pct, units FROM heartbeats").first()).toEqual({ disk_free_gb: 12, cpu_pct: null, units: null });
    expect(await cols("heartbeats")).toEqual(expect.arrayContaining(["cpu_pct", "mem_pct", "swap_pct", "load1", "units", "timers"]));
    expect(await indexes("heartbeats")).toContain("heartbeats_device_at");
    expect(await cols("usage_daily")).toEqual(["day", "agent", "role", "lane", "repo", "model", "project", "runs", "failures", "input_tokens",
      "output_tokens", "cache_read_tokens", "cache_write_tokens", "tokens", "cost_usd", "num_turns", "duration_ms"]);
    expect(await indexes("usage_daily")).toContain("usage_daily_day");
    expect(await cols("feed_health")).toEqual(["device_id", "feed", "last_success_at", "last_error_at", "last_error", "items", "updated_at"]);
    expect(await cols("ci_status")).toEqual(["repo", "workflow", "branch", "conclusion", "run_url", "updated_at"]);
  });
});
