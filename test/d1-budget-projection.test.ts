import { describe, expect, it } from "vitest";
import budget from "../budget/d1-budget.json";

interface Entry { name: string; runs_per_day: number; max_rows_read: number }
interface Budget { daily_limit: number; ci_headroom: number; entries: Entry[] }

/** Rows read per day if every entry runs at its cadence and reads its whole bound; the top entries first. */
function projection(b: Budget): { total: number; cap: number; top: string[] } {
  const rows = b.entries.map((e) => ({ name: e.name, perDay: e.runs_per_day * e.max_rows_read })).sort((x, y) => y.perDay - x.perDay);
  return {
    total: rows.reduce((s, r) => s + r.perDay, 0),
    cap: b.daily_limit * b.ci_headroom,
    top: rows.slice(0, 5).map((r) => `${r.name}: ${r.perDay}`),
  };
}

describe("D1 daily projection (budget/d1-budget.json)", () => {
  it("the projected rows read per day stay under daily_limit x ci_headroom", () => {
    const p = projection(budget as Budget);
    console.log(`d1-budget projection: ${p.total} rows/day (cap ${p.cap}); top: ${p.top.join("; ")}`);
    expect(p.total, `projected ${p.total} rows/day, over ${p.cap}; top: ${p.top.join("; ")}`).toBeLessThan(p.cap);
  });

  it("AC-3: the CI budget stays at 5,000,000 rows a day, whatever the hub's d1_daily_read_limit setting is", () => {
    expect(budget.daily_limit).toBe(5_000_000);
  });

  it("a loop reading 4000 rows every minute fails the projection", () => {
    const b = { ...(budget as Budget), entries: [...(budget as Budget).entries, { name: "loop:fixture", runs_per_day: 1440, max_rows_read: 4000 }] };
    const p = projection(b);
    expect(p.total).toBeGreaterThanOrEqual(p.cap);
    expect(p.top).toContain("loop:fixture: 5760000");
  });
});
