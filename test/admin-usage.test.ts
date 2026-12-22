import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { pruneUsage, rollupUsage } from "../src/usage";
import { deviceCall, makeDevice, personCall } from "./helpers";
import { consoleCall, consoleTurn } from "./console-helpers";

const day = (back: number) => new Date(Date.now() - back * 86_400_000).toISOString().slice(0, 10);

async function seed(dayBack: number, agent: string, lane: string, runs: number, cost: number) {
  await env.DB.prepare(
    `INSERT INTO usage_daily (day, agent, role, lane, model, runs, failures, input_tokens, output_tokens, tokens, cost_usd, num_turns, duration_ms)
     VALUES (?, ?, 'auditor', ?, 'claude-opus-5-5', ?, 1, 10, 5, 15, ?, 2, 100)`,
  ).bind(day(dayBack), agent, lane, runs, cost).run();
}

describe("v3.41 GET /admin/usage", () => {
  it("sums usage_daily over the window by the asked key", async () => {
    await seed(0, "agent-a", "hub", 1, 1);
    await seed(6, "agent-a", "hub", 2, 2);
    await seed(7, "agent-a", "hub", 4, 4); // outside 7d
    await seed(1, "agent-b", "work", 1, 8);
    await seed(1, "", "hub", 1, 0.5);
    const r = await personCall("GET", "/admin/usage?by=agent&range=7d");
    expect(r.status).toBe(200);
    const sums = (runs: number, cost: number, n: number) => ({ runs, failures: n, tokens: 15 * n, input_tokens: 10 * n, output_tokens: 5 * n,
      cache_read_tokens: 0, cache_write_tokens: 0, cost_usd: cost, num_turns: 2 * n, duration_ms: 100 * n });
    expect(await r.json()).toEqual({
      by: "agent", range: "7d", since_day: day(6),
      totals: sums(5, 11.5, 4),
      rows: [{ key: "agent-b", ...sums(1, 8, 1) }, { key: "agent-a", ...sums(3, 3, 2) }, { key: "unknown (auditor)", ...sums(1, 0.5, 1) }],
      days: [
        { day: day(6), key: "agent-a", runs: 2, tokens: 15, cost_usd: 2, failures: 1 },
        { day: day(1), key: "agent-b", runs: 1, tokens: 15, cost_usd: 8, failures: 1 },
        { day: day(1), key: "unknown (auditor)", runs: 1, tokens: 15, cost_usd: 0.5, failures: 1 },
        { day: day(0), key: "agent-a", runs: 1, tokens: 15, cost_usd: 1, failures: 1 },
      ],
      d1: { day: day(0), rows_read: expect.any(Number), rows_written: expect.any(Number), limit: 500_000_000, guard_pct: 80, paused: false, top: expect.any(Array) },
    });
    const hub = (await (await personCall("GET", "/admin/usage?by=lane&range=1y&lane=hub")).json()) as { rows: { key: string; runs: number }[] };
    expect(hub.rows).toEqual([expect.objectContaining({ key: "hub", runs: 8 })]);
    const role = (await (await personCall("GET", "/admin/usage?by=role&range=1d")).json()) as { rows: { key: string; runs: number }[] };
    expect(role.rows).toEqual([expect.objectContaining({ key: "auditor", runs: 1 })]);
  });

  it("rejects a bad by, range or lane", async () => {
    for (const q of ["by=agent&range=2d", "by=agent", "range=7d", "by=device&range=7d", "by=agent&range=7d&lane=x"])
      expect((await personCall("GET", `/admin/usage?${q}`)).status, q).toBe(422);
  });

  it("allows a person and a hub device; 403 for personal and work devices and a console turn", async () => {
    const q = "/admin/usage?by=model&range=30d";
    expect((await personCall("GET", q)).status).toBe(200);
    const hub = await makeDevice("hub");
    expect((await deviceCall(hub, "GET", q)).status).toBe(200);
    for (const lane of ["personal", "work"] as const) {
      const r = await deviceCall(await makeDevice(lane), "GET", q);
      expect(r.status, lane).toBe(403);
      expect(await r.json()).toMatchObject({ error: "forbidden" });
    }
    expect((await consoleCall(hub, "GET", q, undefined, await consoleTurn(hub))).status).toBe(403);
  });

  it("job 839dfb2e: an empty agent reads 'unknown (<role>)', never a null key", async () => {
    await env.DB.prepare(
      `INSERT INTO usage_daily (day, agent, role, lane, runs, cost_usd) VALUES (?, '', 'devops', 'hub', 1, 2), (?, 'devops', 'devops', 'hub', 1, 1)`,
    ).bind(day(0), day(0)).run();
    const r = (await (await personCall("GET", "/admin/usage?by=agent&range=30d")).json()) as { rows: { key: string | null; runs: number }[]; days: { key: string | null }[] };
    const mine = (k: string | null) => k === null || k.includes("devops");
    expect(r.rows.filter((x) => mine(x.key)).map((x) => [x.key, x.runs])).toEqual([["unknown (devops)", 1], ["devops", 1]]);
    expect(r.days.filter((x) => mine(x.key)).map((x) => x.key)).toEqual(["devops", "unknown (devops)"]);
  });

  it("job 839dfb2e: after a rollup of runs posted with no agent, no row has a null key", async () => {
    const d = await makeDevice("hub");
    expect((await deviceCall(d, "POST", "/runs", { run_key: "q1", role: "qa", started_at: new Date().toISOString() })).status).toBe(200);
    await rollupUsage(env.DB, Date.now());
    const r = (await (await personCall("GET", "/admin/usage?by=agent&range=30d")).json()) as { rows: { key: string | null }[]; days: { key: string | null }[] };
    for (const x of [...r.rows, ...r.days]) expect(x.key).toMatch(/^(?!\(none\)$)./);
    expect(r.rows.map((x) => x.key)).toContain("qa-kevin");
  });

  it("a669afb0: d1.top lists today's 15 largest keys by rows read; key rows older than 14 days are pruned hourly", async () => {
    const put = env.DB.prepare("INSERT INTO d1_usage_keys (day, key, rows_read, rows_written, calls) VALUES (?, ?, ?, ?, ?)");
    await env.DB.batch([
      ...Array.from({ length: 20 }, (_, i) => put.bind(day(0), `loop:seed${i}`, 1_000_000 + i * 1000, i, i + 1)),
      put.bind(day(1), "loop:yesterday", 9_000_000, 0, 1),
      put.bind(day(14), "loop:edge", 5, 0, 1),
      put.bind(day(15), "loop:old", 5, 0, 1),
    ]);
    const r = (await (await personCall("GET", "/admin/usage?by=agent&range=1d")).json()) as { d1: { top: unknown[] } };
    expect(r.d1.top).toEqual(Array.from({ length: 15 }, (_, k) => {
      const i = 19 - k;
      return { key: `loop:seed${i}`, rows_read: 1_000_000 + i * 1000, rows_written: i, calls: i + 1 };
    }));

    await pruneUsage(env.DB, Date.now());
    const left = (await env.DB.prepare("SELECT key FROM d1_usage_keys WHERE key IN ('loop:edge', 'loop:old', 'loop:yesterday')").all<{ key: string }>()).results.map((x) => x.key);
    expect(left.sort()).toEqual(["loop:edge", "loop:yesterday"]);
  });
});
