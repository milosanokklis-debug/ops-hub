import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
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
      rows: [{ key: "agent-b", ...sums(1, 8, 1) }, { key: "agent-a", ...sums(3, 3, 2) }, { key: null, ...sums(1, 0.5, 1) }],
      days: [
        { day: day(6), key: "agent-a", runs: 2, tokens: 15, cost_usd: 2, failures: 1 },
        { day: day(1), key: null, runs: 1, tokens: 15, cost_usd: 0.5, failures: 1 },
        { day: day(1), key: "agent-b", runs: 1, tokens: 15, cost_usd: 8, failures: 1 },
        { day: day(0), key: "agent-a", runs: 1, tokens: 15, cost_usd: 1, failures: 1 },
      ],
      d1: { day: day(0), rows_read: expect.any(Number), rows_written: expect.any(Number), limit: 5_000_000, guard_pct: 80, paused: false },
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
});
