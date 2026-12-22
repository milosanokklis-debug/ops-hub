import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const DOC = resolve(__dirname, "../docs/d1-reads.md");

function section(heading: string): string {
  expect(existsSync(DOC), "docs/d1-reads.md exists").toBe(true);
  const found = readFileSync(DOC, "utf8").split(/^## /m).find((s) => s.startsWith(`${heading}\n`));
  expect(found, `section "${heading}"`).toBeDefined();
  return found!;
}

const num = (s: string) => Number(s.replaceAll(",", ""));

describe("docs/d1-reads.md baseline (step 4)", () => {
  it("the before table multiplies out, is ranked and adds up to its total", () => {
    const text = section("Before: seeded model, ranked");
    const lines = text.split("\n").filter((l) => l.startsWith("| `"));
    const rows = lines.map((l) => l.split("|").slice(2, 5).map((c) => num(c.trim())));
    expect(rows.length).toBeGreaterThan(10);
    rows.forEach(([runs, perRun, perDay], i) => expect(perDay, lines[i]).toBe(runs * perRun));
    const perDay = rows.map((r) => r[2]);
    expect(perDay).toEqual([...perDay].sort((a, b) => b - a));
    expect(perDay.reduce((a, b) => a + b, 0)).toBe(num(text.match(/Total: \*\*([\d,]+) rows\/day/)![1]));
  });

  it("the top 10 are the first 10 rows of the before table", () => {
    const keys = (text: string, row: RegExp) => [...text.matchAll(row)].map((m) => m[1]);
    const top = keys(section("Top 10 before"), /^\d+\. `([^`]+)`/gm);
    expect(top).toHaveLength(10);
    expect(top).toEqual(keys(section("Before: seeded model, ranked"), /^\| `([^`]+)`/gm).slice(0, 10));
  });

  it("the EXPLAIN section covers every suspect and names the link_uses scan", () => {
    const text = section("EXPLAIN QUERY PLAN of the suspects");
    for (const suspect of ["runs.ts", "prune.ts", "github.ts", "notify.ts", "devices.ts", "changes.ts", "lease.ts", "/jobs?open=1", "/lane-query"]) {
      expect(text).toContain(suspect);
    }
    expect(text).toMatch(/DELETE FROM link_uses.*SCAN link_uses/);
  });
});

describe("docs/d1-reads.md history and run posts (hub job d0227580)", () => {
  it("names both routes and the indexes their queries seek now", () => {
    const text = section("History and run posts (hub job d0227580)");
    for (const name of ["/jobs/history", "POST /d/v1/runs", "events_subject_type", "agent_runs_job", "sqlite_autoindex_agent_runs_1"]) {
      expect(text).toContain(name);
    }
  });
});

describe("the paid-plan D1 limit in the docs", () => {
  it("AC-3: neither doc states the Free plan's limit as the hub's, and both state 500,000,000", () => {
    for (const name of ["d1-reads.md", "contract.md"]) {
      const text = readFileSync(resolve(__dirname, "../docs", name), "utf8");
      expect(text, name).not.toMatch(/Free plan\) allows|D1 Free daily read limit|free-tier daily read limit/);
      expect(text, name).toMatch(/500,000,000|500000000/);
    }
  });
});
