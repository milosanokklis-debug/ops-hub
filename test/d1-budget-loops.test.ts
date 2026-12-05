import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import budget from "../budget/d1-budget.json";
import { countingDb } from "../src/d1-budget";
import worker from "../src/index";
import { hubLoops } from "../src/tick";
import { seedBudgetDb } from "./budget-seed";
import { makeDevice, personReq, deviceReq, type TestDevice } from "./helpers";

interface Entry { name: string; runs_per_day: number; max_rows_read: number; note: string; allow_scan?: string[] }
interface Budget { daily_limit: number; ci_headroom: number; seed: Parameters<typeof seedBudgetDb>[2]; entries: Entry[] }

// Minute 0 of an hour: every gated loop (5-minute, 15-minute, hourly) runs.
const NOW = Math.floor(Date.now() / 3_600_000) * 3_600_000;
const LARGE = new Set(Object.keys((budget as Budget).seed));

/** Runs fn against env with a counting, SQL-recording DB; returns the rows read and every SQL text prepared. */
async function measure(fn: (e: Env) => Promise<unknown>): Promise<{ rows: number; sqls: string[] }> {
  const sqls: string[] = [];
  const recording = new Proxy(env.DB, {
    get(t, p) {
      if (p === "prepare") return (sql: string) => { sqls.push(sql); return t.prepare(sql); };
      const v = Reflect.get(t, p);
      return typeof v === "function" ? v.bind(t) : v;
    },
  });
  const { db, counter } = countingDb(recording);
  await fn({ ...env, DB: db });
  return { rows: counter.rows_read, sqls };
}

const NOT_ALIAS = new Set(["where", "join", "left", "inner", "cross", "on", "order", "group", "limit", "set", "using", "union", "as"]);

/** Plan findings: `scan:<table>` (a full scan of a large table without an index) or `correlated:<table>` (a correlated
 * scalar subquery that reads a large table, run once per outer row). */
export async function planFindings(db: D1Database, sql: string, large: Set<string>): Promise<string[]> {
  const alias = new Map<string, string>();
  for (const m of sql.matchAll(/\b(?:FROM|JOIN|UPDATE|INTO)\s+(\w+)(?:\s+(?:AS\s+)?(\w+))?/gi)) {
    alias.set(m[1], m[1]);
    if (m[2] && !NOT_ALIAS.has(m[2].toLowerCase())) alias.set(m[2], m[1]);
  }
  // The plan only, so every parameter is bound to null.
  const numbered = [...sql.matchAll(/\?(\d+)/g)].map((m) => Number(m[1]));
  const params = numbered.length ? Math.max(...numbered) : (sql.match(/\?/g) ?? []).length;
  const { results } = await db.prepare(`EXPLAIN QUERY PLAN ${sql}`).bind(...Array(params).fill(null)).all<{ id: number; parent: number; detail: string }>();
  const tableOf = (detail: string) => {
    const m = /^(?:SCAN|SEARCH) (\w+)/.exec(detail);
    return m ? alias.get(m[1]) ?? m[1] : null;
  };
  const out = new Set<string>();
  const correlated = new Set<number>();
  for (const r of results) {
    if (r.detail.startsWith("CORRELATED SCALAR SUBQUERY") || correlated.has(r.parent)) correlated.add(r.id);
    const t = tableOf(r.detail);
    if (!t || !large.has(t)) continue;
    if (r.detail.startsWith("SCAN ") && !r.detail.includes(" USING ")) out.add(`scan:${t}`);
    if (correlated.has(r.parent)) out.add(`correlated:${t}`);
  }
  return [...out];
}

async function check(e: Entry, run: (env: Env) => Promise<unknown>) {
  const { rows, sqls } = await measure(run);
  console.log(`d1-budget ${e.name}: ${rows} rows read (bound ${e.max_rows_read})`);
  expect(rows, `${e.name} read ${rows} rows, over its bound ${e.max_rows_read} in budget/d1-budget.json`).toBeLessThanOrEqual(e.max_rows_read);
  const found = new Set<string>();
  for (const sql of new Set(sqls)) for (const f of await planFindings(env.DB, sql, LARGE)) found.add(f);
  const allowed = new Set(e.allow_scan ?? []);
  expect([...found].filter((f) => !allowed.has(f)), `${e.name}: query plan findings not in its allow_scan`).toEqual([]);
}

const b = budget as Budget;
const loops = b.entries.filter((e) => e.name.startsWith("loop:"));
const endpoints = b.entries.filter((e) => !e.name.startsWith("loop:"));
let work: TestDevice;
let hub: TestDevice;

/** "GET /d/v1/<path>" is a work-lane device call, "GET /admin/..." a hub-lane device, "GET /v1/<path>" a person (the planner). */
async function requestFor(name: string): Promise<Request> {
  const [method, path] = name.split(" ");
  if (path.startsWith("/d/v1/admin/")) return deviceReq(hub, method, path.slice(5));
  if (path.startsWith("/d/v1/")) return deviceReq(work, method, path.slice(5), method === "POST" ? { running_jobs: 0, disk_free_gb: 100 } : undefined);
  const at = (ms: number) => new Date(NOW - ms).toISOString();
  return personReq(method, path.slice(3).replace("{since}", at(7 * 86_400_000)).replace("{recent}", at(600_000)));
}

describe("D1 budget (budget/d1-budget.json)", () => {
  beforeAll(async () => {
    await seedBudgetDb(env.DB, NOW, b.seed);
    work = await makeDevice("work");
    hub = await makeDevice("hub");
  });

  it("every tick loop has a budget entry", () => {
    const names = hubLoops(env, NOW, () => {}).map(([n]) => `loop:${n}`);
    expect(loops.map((e) => e.name).sort()).toEqual(names.sort());
  });

  it.each(loops)("$name stays within its rows-read bound", async (e) => {
    await check(e, async (cenv) => {
      const loop = hubLoops(cenv, NOW, () => {}).find(([n]) => `loop:${n}` === e.name)!;
      await loop[1]();
    });
  });

  it.each(endpoints)("$name stays within its rows-read bound", async (e) => {
    await check(e, async (cenv) => {
      const ctx = createExecutionContext();
      const res = await worker.fetch(await requestFor(e.name), cenv, ctx);
      await waitOnExecutionContext(ctx);
      expect(res.status, `${e.name}: ${await res.clone().text()}`).toBeLessThan(300);
    });
  });

  it("self-test: a loop reading every heartbeat fails a bound below its reads and is flagged as a full scan", async () => {
    const e = { name: "loop:selftest", runs_per_day: 1, max_rows_read: 100, note: "" };
    await expect(check(e, (cenv) => cenv.DB.prepare("SELECT * FROM heartbeats").all())).rejects.toThrow(/over its bound/);
    expect(await planFindings(env.DB, "SELECT * FROM heartbeats", LARGE)).toEqual(["scan:heartbeats"]);
  });
});
