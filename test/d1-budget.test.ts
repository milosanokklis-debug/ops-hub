import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { countingDb } from "../src/d1-budget";

describe("countingDb sums D1 meta rows", () => {
  beforeAll(async () => {
    await env.DB.prepare("CREATE TABLE IF NOT EXISTS budget_t (id INTEGER PRIMARY KEY, v TEXT)").run();
    await env.DB.prepare("DELETE FROM budget_t").run();
    await env.DB.batch(Array.from({ length: 50 }, (_, i) => env.DB.prepare("INSERT INTO budget_t (id, v) VALUES (?, ?)").bind(i, `v${i}`)));
  });

  it("a full select through all() counts every row read", async () => {
    const { db, counter } = countingDb(env.DB);
    const r = await db.prepare("SELECT * FROM budget_t").all();
    expect(r.results).toHaveLength(50);
    expect(counter.rows_read).toBeGreaterThanOrEqual(50);
  });

  it("first() and raw() count the rows they read and keep their result shape", async () => {
    const { db, counter } = countingDb(env.DB);
    expect(await db.prepare("SELECT v FROM budget_t WHERE id = ?").bind(3).first("v")).toBe("v3");
    expect(await db.prepare("SELECT count(*) AS n FROM budget_t").first()).toEqual({ n: 50 });
    expect(await db.prepare("SELECT id FROM budget_t WHERE id < 2 ORDER BY id").raw()).toEqual([[0], [1]]);
    expect(await db.prepare("SELECT v FROM budget_t WHERE id = -1").first()).toBeNull();
    expect(counter.rows_read).toBeGreaterThanOrEqual(50);
  });

  it("a batch of two full selects reads at least 100 rows; run() counts writes", async () => {
    const { db, counter } = countingDb(env.DB);
    await db.batch([db.prepare("SELECT * FROM budget_t"), db.prepare("SELECT * FROM budget_t")]);
    expect(counter.rows_read).toBeGreaterThanOrEqual(100);
    await db.prepare("UPDATE budget_t SET v = v WHERE id = 1").run();
    expect(counter.rows_written).toBeGreaterThanOrEqual(1);
  });
});
