import { env } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import { deviceCall, makeDevice } from "./helpers";
import { tick } from "./loop-helpers";

const DAY = 86_400_000;
const D = Date.parse("2026-10-01T00:00:00.000Z");
const iso = (ms: number) => new Date(ms).toISOString();

async function run(device: string, key: string, startMs: number, o: { agent: string; outcome: string; tokens: number; cost: number }) {
  await env.DB.prepare(
    `INSERT INTO agent_runs (device_id, lane, run_key, role, agent, started_at, ended_at, outcome, model, input_tokens, output_tokens,
       cache_read_tokens, cache_write_tokens, cost_usd, num_turns, duration_ms, updated_at)
     VALUES (?, 'hub', ?, 'auditor', ?, ?, ?, ?, 'claude-opus-5-5', ?, 1, 2, 3, ?, 4, 1000, ?)`,
  ).bind(device, key, o.agent, iso(startMs), iso(startMs + 60_000), o.outcome, o.tokens, o.cost, iso(startMs)).run();
}

const daily = async (day: string) =>
  (await env.DB.prepare("SELECT agent, runs, failures, input_tokens, tokens, cost_usd, num_turns, duration_ms, model, repo, project FROM usage_daily WHERE day = ? ORDER BY agent")
    .bind(day).all()).results;

describe("v3.41 usage_daily rollup", () => {
  it("keeps a day's totals after its raw runs are pruned, prunes rows past 365 days and records the cron run", async () => {
    const d = await makeDevice("hub");
    await run(d.id, "a1", D + 1 * 3_600_000, { agent: "agent-a", outcome: "done", tokens: 100, cost: 0.5 });
    await run(d.id, "a2", D + 22 * 3_600_000, { agent: "agent-a", outcome: "error", tokens: 50, cost: 0.25 });
    await run(d.id, "b1", D + 23 * 3_600_000 + 50 * 60_000, { agent: "agent-b", outcome: "killed", tokens: 10, cost: 1 });
    await run(d.id, "t1", D + 30 * DAY + 12 * 3_600_000, { agent: "agent-a", outcome: "done", tokens: 7, cost: 0.125 });
    await env.DB.batch([
      env.DB.prepare("INSERT INTO usage_daily (day, role, lane, runs) VALUES (?, 'qa', 'hub', 1)").bind(iso(D + 31 * DAY - 366 * DAY).slice(0, 10)),
      env.DB.prepare("INSERT INTO usage_daily (day, role, lane, runs) VALUES (?, 'qa', 'hub', 1)").bind(iso(D + 31 * DAY - 364 * DAY).slice(0, 10)),
    ]);

    await tick(D + DAY); // the last rollup that includes day D (it is yesterday); nothing of D is pruned yet
    await tick(D + 30 * DAY + 23 * 3_600_000 + 45 * 60_000);
    await tick(D + 31 * DAY); // prunes every raw run of day D

    expect((await env.DB.prepare("SELECT count(*) AS n FROM agent_runs WHERE started_at < ?").bind(iso(D + DAY)).first<{ n: number }>())?.n).toBe(0);
    expect(await daily("2026-10-01")).toEqual([
      { agent: "agent-a", runs: 2, failures: 1, input_tokens: 150, tokens: 150 + 2 * 6, cost_usd: 0.75, num_turns: 8, duration_ms: 2000, model: "claude-opus-5-5", repo: "", project: "" },
      { agent: "agent-b", runs: 1, failures: 1, input_tokens: 10, tokens: 16, cost_usd: 1, num_turns: 4, duration_ms: 1000, model: "claude-opus-5-5", repo: "", project: "" },
    ]);
    const raw = await env.DB.prepare(
      `SELECT agent, count(*) AS runs, sum(outcome IN ('error', 'killed')) AS failures, sum(input_tokens) AS input_tokens,
         sum(input_tokens + output_tokens + cache_read_tokens + cache_write_tokens) AS tokens, sum(cost_usd) AS cost_usd, sum(num_turns) AS num_turns,
         sum(duration_ms) AS duration_ms, model, '' AS repo, '' AS project
       FROM agent_runs WHERE substr(started_at, 1, 10) = '2026-10-31' GROUP BY agent ORDER BY agent`,
    ).all();
    expect(raw.results).toHaveLength(1);
    expect(await daily("2026-10-31")).toEqual(raw.results);

    const days = (await env.DB.prepare("SELECT day FROM usage_daily WHERE role = 'qa'").all<{ day: string }>()).results.map((r) => r.day);
    expect(days).toEqual([iso(D + 31 * DAY - 364 * DAY).slice(0, 10)]);
    expect(await env.DB.prepare("SELECT value FROM kv WHERE key = 'cron_last_run'").first()).toEqual({ value: iso(D + 31 * DAY) });
  });

  it("counts a group whose runs are all still open (outcome null) with failures 0", async () => {
    const d = await makeDevice("hub");
    const start = D + 60 * DAY + 3_600_000;
    await env.DB.prepare("INSERT INTO agent_runs (device_id, lane, run_key, role, agent, started_at, updated_at) VALUES (?, 'hub', 'open-1', 'qa', 'qa-kevin', ?, ?)")
      .bind(d.id, iso(start), iso(start)).run();
    await tick(start + 4 * 3_600_000);
    expect(await env.DB.prepare("SELECT runs, failures, tokens, cost_usd FROM usage_daily WHERE agent = 'qa-kevin'").first())
      .toEqual({ runs: 1, failures: 0, tokens: 0, cost_usd: 0 });
  });

  it("v3.43 rolls up only today and yesterday, every 15 minutes, through agent_runs_started", async () => {
    const d = await makeDevice("hub");
    const T = Date.parse("2026-06-20T00:00:00.000Z");
    await run(d.id, "old", T - 10 * DAY + 3_600_000, { agent: "agent-old", outcome: "done", tokens: 100, cost: 1 });
    await tick(T - 10 * DAY + 2 * 3_600_000);
    expect(await daily("2026-06-10")).toEqual([expect.objectContaining({ agent: "agent-old", input_tokens: 100 })]);

    await run(d.id, "now", T + 3_600_000, { agent: "agent-now", outcome: "done", tokens: 5, cost: 1 });
    await tick(T + 3_600_000 + 5 * 60_000);
    expect(await daily("2026-06-20"), "minute 5 does not roll up").toEqual([]);

    await env.DB.batch([
      env.DB.prepare("UPDATE agent_runs SET input_tokens = 999 WHERE run_key = 'old'"),
      env.DB.prepare("UPDATE agent_runs SET input_tokens = 7 WHERE run_key = 'now'"),
    ]);
    const spy = vi.spyOn(env.DB, "prepare");
    try {
      await tick(T + 3_600_000 + 15 * 60_000);
      expect(await daily("2026-06-10"), "a frozen day is not rewritten").toEqual([expect.objectContaining({ agent: "agent-old", input_tokens: 100 })]);
      expect(await daily("2026-06-20")).toEqual([expect.objectContaining({ agent: "agent-now", input_tokens: 7 })]);
      const sql = spy.mock.calls.map(([q]) => q).find((q) => q.includes("INSERT INTO usage_daily"))!;
      expect(sql).toBeDefined();
      const { results } = await env.DB.prepare(`EXPLAIN QUERY PLAN ${sql}`).bind(iso(T)).all<{ detail: string }>();
      const plan = results.map((r) => r.detail).join("\n");
      expect(plan).toMatch(/agent_runs_started/);
      expect(plan).not.toMatch(/SCAN (agent_runs|r)\b/);
    } finally {
      spy.mockRestore();
    }
  });
});

describe("v3.120 a late post", () => {
  it("stores the run and its day's totals together, so a post repeated after a failure still counts", async () => {
    const dev = await makeDevice("work");
    const start = Date.now() - 3 * DAY;
    const body = { run_key: "late", role: "builder", started_at: iso(start), ended_at: iso(start + 60_000), outcome: "done", cost_usd: 2 };
    const batch = vi.spyOn(env.DB, "batch").mockRejectedValueOnce(new Error("D1 is overloaded"));
    expect((await deviceCall(dev, "POST", "/runs", body)).status).toBe(500);
    batch.mockRestore();
    expect((await deviceCall(dev, "POST", "/runs", body)).status).toBe(200);
    expect(await daily(iso(start).slice(0, 10))).toMatchObject([{ runs: 1, cost_usd: 2 }]);
  });
});
