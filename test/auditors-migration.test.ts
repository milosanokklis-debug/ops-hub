import { applyD1Migrations, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";

// Migration 0027 runs on the second, empty database (MIG_DB): everything before it, an update command, then 0027.
const all = env.TEST_MIGRATIONS;
const db = env.MIG_DB;
const at = "2026-12-01T10:00:00.000Z";

const cols = async (t: string) => (await db.prepare(`SELECT name FROM pragma_table_info('${t}')`).all<{ name: string }>()).results.map((r) => r.name);
const indexes = async (t: string) =>
  (await db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = ? AND name NOT LIKE 'sqlite_%' ORDER BY name").bind(t).all<{ name: string }>()).results.map((r) => r.name);
const cmd = (id: string, kind: string, device: string, state = "pending") =>
  db.prepare("INSERT INTO commands (id, kind, device_id, state, created_at, created_by) VALUES (?, ?, ?, ?, ?, 'person:o')").bind(id, kind, device, state, at);

describe("migration 0027 (auditors)", () => {
  it("seeds the 3 auditors disabled, adds the tables and jobs.auditor, and rebuilds commands with the sweep kind", async () => {
    expect(all.map((m) => m.name)).toContain("0027_auditors.sql");
    await applyD1Migrations(db, all.filter((m) => m.name < "0027"));
    await db.batch([
      db.prepare("INSERT INTO devices (id, name, lane, public_key, created_at) VALUES ('d1', 'pc', 'hub', 'k', ?), ('d2', 'pc2', 'work', 'k', ?)").bind(at, at),
      cmd("gone", "update", "d2", "done"),
      cmd("c1", "update", "d1"),
    ]);
    await db.prepare("DELETE FROM commands WHERE id = 'gone'").run();
    const before = await db.prepare("SELECT rowid AS rid, * FROM commands").all();
    const idxBefore = await indexes("commands");

    await applyD1Migrations(db, all);

    expect((await db.prepare("SELECT key, enabled, cadence, next_run_at FROM improvement_agents WHERE key NOT IN ('agent-improver', 'hub-improver') ORDER BY key").all()).results).toEqual([
      { key: "agent-audit", enabled: 0, cadence: "weekly", next_run_at: null },
      { key: "hub-audit", enabled: 0, cadence: "weekly", next_run_at: null },
      { key: "lane-sweep", enabled: 0, cadence: "daily", next_run_at: null },
    ]);
    expect((await db.prepare("SELECT rowid AS rid, * FROM commands").all()).results).toEqual(before.results.map((r) => ({ ...r, reason: null })));
    expect(await indexes("commands")).toEqual(idxBefore);
    expect(idxBefore).toContain("commands_one_active");
    await cmd("s1", "sweep", "d2").run();
    await expect(cmd("s2", "sweep", "d1").run()).rejects.toThrow(/UNIQUE/);
    await expect(cmd("f1", "foo", "d2", "done").run()).rejects.toThrow(/CHECK/);
    expect((await db.prepare("PRAGMA foreign_key_check").all()).results).toEqual([]);

    expect(await cols("jobs")).toContain("auditor");
    expect(await cols("findings")).toEqual(["id", "auditor", "target", "kind", "fingerprint", "summary", "metric", "baseline", "state", "fix_job_id",
      "revert_of", "after_fix", "after_fix_value", "after_fix_note", "after_fix_at", "created_by", "created_at", "updated_at", "proof"]);
    expect(await indexes("findings")).toEqual(expect.arrayContaining(["findings_fingerprint", "findings_target", "findings_fix_job"]));
    expect(await cols("finding_notes")).toEqual(["id", "finding_id", "text", "actor", "created_at"]);
    expect(await cols("target_notes")).toEqual(["id", "auditor", "target", "text", "actor", "created_at"]);
    expect(await indexes("target_notes")).toContain("target_notes_target");
    expect(await cols("sweeps")).toEqual(["id", "device_id", "command_id", "dry_run", "freed_count", "freed_mb", "mem_before", "mem_after",
      "swap_before", "swap_after", "details", "created_at", "trigger"]);
    await expect(db.prepare("UPDATE improvement_agents SET cadence = 'yearly' WHERE key = 'hub-audit'").run()).rejects.toThrow(/CHECK/);
    await expect(db.prepare("UPDATE improvement_agents SET selftest_state = 'maybe' WHERE key = 'hub-audit'").run()).rejects.toThrow(/CHECK/);
  });
});

describe("migration 0034 (auditor skip reason)", () => {
  it("adds last_skip_reason and last_skip_at, both null", async () => {
    expect(all.map((m) => m.name)).toContain("0034_auditor_skip_reason.sql");
    await applyD1Migrations(db, all);
    expect(await cols("improvement_agents")).toEqual(expect.arrayContaining(["last_skip_reason", "last_skip_at"]));
    expect((await db.prepare("SELECT DISTINCT last_skip_reason, last_skip_at FROM improvement_agents").all()).results).toEqual([{ last_skip_reason: null, last_skip_at: null }]);
  });
});

describe("migration 0036 (usage_daily by agent)", () => {
  it("lets the per-agent cost sum use usage_daily_agent", async () => {
    await applyD1Migrations(db, all);
    const plan = await db.prepare("EXPLAIN QUERY PLAN SELECT sum(cost_usd) FROM usage_daily WHERE agent = 'hub-audit'").all<{ detail: string }>();
    expect(plan.results.map((r) => r.detail).join("\n")).toContain("usage_daily_agent");
  });
});

describe("migration 0037 (sweep reason)", () => {
  it("adds commands.reason and sweeps.trigger, null for old rows", async () => {
    expect(all.map((m) => m.name)).toContain("0037_sweep_reason.sql");
    await applyD1Migrations(db, all);
    expect(await cols("commands")).toContain("reason");
    expect(await cols("sweeps")).toContain("trigger");
    expect(await indexes("sweeps")).toContain("sweeps_created");
    expect((await db.prepare("SELECT DISTINCT reason FROM commands").all()).results).toEqual([{ reason: null }]);
  });
});

describe("migration 0040 (agent-improver)", () => {
  it("seeds agent-improver disabled and weekly", async () => {
    expect(all.map((m) => m.name)).toContain("0040_agent_improver.sql");
    await applyD1Migrations(db, all);
    expect(await db.prepare("SELECT key, enabled, cadence, next_run_at FROM improvement_agents WHERE key = 'agent-improver'").first())
      .toEqual({ key: "agent-improver", enabled: 0, cadence: "weekly", next_run_at: null });
  });
});

describe("migration 0044 (hub-improver)", () => {
  it("test_71c23f27_hub_improver_migration: seeds hub-improver disabled and monthly, and leaves agent-improver as it was", async () => {
    expect(all.map((m) => m.name)).toContain("0044_hub_improver.sql");
    await applyD1Migrations(db, all);
    expect(await db.prepare("SELECT key, enabled, cadence, next_run_at FROM improvement_agents WHERE key = 'hub-improver'").first())
      .toEqual({ key: "hub-improver", enabled: 0, cadence: "monthly", next_run_at: null });
    expect(await db.prepare("SELECT key, enabled, cadence FROM improvement_agents WHERE key = 'agent-improver'").first())
      .toEqual({ key: "agent-improver", enabled: 0, cadence: "weekly" });
  });
});
