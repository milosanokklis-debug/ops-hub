import { applyD1Migrations, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { DEFAULT_AGENT, RUN_ROLES } from "../src/routes/runs";

// Migration 0032 runs on the second, empty database (MIG_DB): everything before it, seed, then 0032.
const all = env.TEST_MIGRATIONS;
const db = env.MIG_DB;
const at = "2026-12-01T10:00:00.000Z";
const day = "2026-11-20";
const COLS = "day, agent, role, lane, repo, model, project, runs, failures, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, tokens, cost_usd, num_turns, duration_ms";

/** The roles agent_runs allowed at migration 0032; `taskmaster` came with 0062. */
const ROLES_THEN = RUN_ROLES.filter((r) => r !== "taskmaster");

const run = (key: string, role: string, agent: string | null) =>
  db.prepare("INSERT INTO agent_runs (device_id, lane, run_key, role, agent, started_at, updated_at) VALUES ('d1', 'hub', ?, ?, ?, ?, ?)").bind(key, role, agent, at, at);
const usage = (agent: string, role: string, runs: number, cost: number) =>
  db.prepare(`INSERT INTO usage_daily (${COLS}) VALUES (?, ?, ?, 'hub', 'r', 'm', '', ?, 1, 10, 5, 2, 3, 20, ?, 4, 100)`).bind(day, agent, role, runs, cost);

describe("migration 0032 (run agent backfill)", () => {
  it("fills every empty agent from its role and merges usage_daily rows", async () => {
    expect(all.map((m) => m.name)).toContain("0032_run_agent_backfill.sql");
    await applyD1Migrations(db, all.filter((m) => m.name < "0032"));
    await db.batch([
      db.prepare("INSERT INTO devices (id, name, lane, public_key, created_at) VALUES ('d1', 'pc', 'hub', 'k', ?)").bind(at),
      ...ROLES_THEN.map((role) => run(`null-${role}`, role, null)),
      run("empty", "qa", ""),
      run("real", "builder", "ops-builder"),
      run("ui", "builder", "ui-builder"),
      usage("", "builder", 2, 1.5),
      usage("ops-builder", "builder", 3, 2.25),
      usage("", "qa", 1, 0.5),
    ]);

    await applyD1Migrations(db, all);

    expect(await db.prepare("SELECT count(*) AS n FROM agent_runs WHERE agent IS NULL OR agent = ''").first("n")).toBe(0);
    const agents = Object.fromEntries((await db.prepare("SELECT run_key, agent FROM agent_runs").all<{ run_key: string; agent: string }>()).results.map((r) => [r.run_key, r.agent]));
    for (const role of ROLES_THEN) expect(agents[`null-${role}`], role).toBe(DEFAULT_AGENT[role]);
    expect([agents.empty, agents.real, agents.ui]).toEqual(["qa-kevin", "ops-builder", "ui-builder"]);

    expect(await db.prepare("SELECT count(*) AS n FROM usage_daily WHERE agent = ''").first("n")).toBe(0);
    const rows = (await db.prepare(`SELECT ${COLS} FROM usage_daily ORDER BY agent`).all()).results;
    const sums = (n: number) => ({ failures: n, input_tokens: 10 * n, output_tokens: 5 * n, cache_read_tokens: 2 * n, cache_write_tokens: 3 * n,
      tokens: 20 * n, num_turns: 4 * n, duration_ms: 100 * n });
    const key = { day, lane: "hub", repo: "r", model: "m", project: "" };
    expect(rows).toEqual([
      { ...key, agent: "ops-builder", role: "builder", runs: 5, cost_usd: 3.75, ...sums(2) },
      { ...key, agent: "qa-kevin", role: "qa", runs: 1, cost_usd: 0.5, ...sums(1) },
    ]);
  });
});
