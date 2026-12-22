import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";

const NAME = "0063_d1_daily_read_limit.sql";

/** Stores `settings` (null: no row), runs migration 0063, and returns what is stored after. */
async function migrate(settings: Record<string, unknown> | null): Promise<unknown> {
  await env.DB.prepare("DELETE FROM kv WHERE key = 'settings'").run();
  if (settings) await env.DB.prepare("INSERT INTO kv (key, value) VALUES ('settings', ?)").bind(JSON.stringify(settings)).run();
  const migration = env.TEST_MIGRATIONS.find((m) => m.name === NAME);
  expect(migration, NAME).toBeDefined();
  for (const query of migration!.queries) await env.DB.prepare(query).run();
  const row = await env.DB.prepare("SELECT value FROM kv WHERE key = 'settings'").first<{ value: string }>();
  return row ? JSON.parse(row.value) : null;
}

describe("migration 0063 (daily D1 read limit)", () => {
  const stored = { d1_daily_read_limit: 5_000_000, d1_guard_pct: 70, device_answer_hub: true, replan_url: null, quiet_hours: { start: "23:00", end: "06:00" } };

  it("AC-2: raises a stored 5,000,000 to 500,000,000 and keeps every other key", async () => {
    expect(await migrate(stored)).toStrictEqual({ ...stored, d1_daily_read_limit: 500_000_000 });
  });

  it("AC-2: leaves any other stored value, a row without the key and no row alone", async () => {
    for (const s of [{ ...stored, d1_daily_read_limit: 2_000_000 }, { d1_guard_pct: 70 }, null]) expect(await migrate(s), JSON.stringify(s)).toStrictEqual(s);
  });
});
