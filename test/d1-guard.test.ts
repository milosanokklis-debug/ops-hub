import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as github from "../src/github";
import * as lease from "../src/lease";
import * as auditors from "../src/loops/auditors";
import * as notify from "../src/notify";
import * as projects from "../src/projects";
import * as prune from "../src/prune";
import { personCall } from "./helpers";
import { tick } from "./loop-helpers";

// Minute 0 of the current hour: every gated loop would run.
const NOW = Math.floor(Date.now() / 3_600_000) * 3_600_000;
const TODAY = new Date(NOW).toISOString().slice(0, 10);

const setReads = (n: number) =>
  env.DB.prepare(
    `INSERT INTO d1_usage (day, rows_read, rows_written, updated_at) VALUES (?1, ?2, 0, ?3)
     ON CONFLICT (day) DO UPDATE SET rows_read = ?2`,
  ).bind(TODAY, n, new Date(NOW).toISOString()).run();

const reads = async () =>
  (await env.DB.prepare("SELECT rows_read FROM d1_usage WHERE day = ?").bind(TODAY).first<{ rows_read: number }>())?.rows_read ?? 0;

const warnings = () =>
  env.DB.prepare("SELECT kind, body FROM notifications WHERE dedupe_key = ?").bind(`d1budget:${TODAY}`).all<{ kind: string; body: string }>();

function spies() {
  return {
    auditors: vi.spyOn(auditors, "auditorsLoop"),
    prune: vi.spyOn(prune, "pruneHistory"),
    projects: vi.spyOn(projects, "projectsLoop"),
    github: vi.spyOn(github, "processDeliveries"),
    lease: vi.spyOn(lease, "expireLeases"),
    deliver: vi.spyOn(notify, "deliver"),
  };
}

describe("D1 daily read guard", () => {
  // Storage persists across this file's tests: each starts from no usage, no warning and default settings.
  beforeEach(() => env.DB.batch([
    env.DB.prepare("DELETE FROM d1_usage"),
    env.DB.prepare("DELETE FROM notifications WHERE dedupe_key LIKE 'd1budget:%'"),
    env.DB.prepare("DELETE FROM kv WHERE key = 'settings'"),
  ]));
  afterEach(() => vi.restoreAllMocks());

  it("past 80% of the limit the tick runs only the essential loops and warns once a day", async () => {
    await setReads(410_000_000);
    const s = spies();
    await tick(NOW);
    await tick(NOW + 60_000);
    for (const k of ["auditors", "prune", "projects"] as const) expect(s[k], k).not.toHaveBeenCalled();
    for (const k of ["github", "lease", "deliver"] as const) expect(s[k], k).toHaveBeenCalled();
    const { results } = await warnings();
    expect(results).toHaveLength(1);
    expect(results[0].kind).toBe("warning");
    expect(results[0].body).toMatch(/Hub D1 reads at 82% of the daily limit; non-essential loops paused until 00:00 UTC/);
  });

  it("AC-1: by default a day of 10,359,755 rows read still releases an overdue draft and warns nobody", async () => {
    const past = new Date(NOW - 60_000).toISOString();
    await env.DB.prepare(
      `INSERT INTO jobs (id, lane, repo, path, title, prompt, idempotency_key, state, attempts, created_at, updated_at, flow, drive, created_by, start_at)
       VALUES ('d1g-due', 'hub', 'milosanokklis-debug/ops-hub', '.', 'Later', 'p', 'd1g-due', 'draft', 0, ?1, ?1, 'v3', 'auto', 'console:hub', ?1)`,
    ).bind(past).run();
    await setReads(10_359_755);
    await tick(NOW);
    const due = await env.DB.prepare("SELECT released_at FROM jobs WHERE id = 'd1g-due'").first();
    expect(due).toEqual({ released_at: new Date(NOW).toISOString() });
    expect((await warnings()).results).toHaveLength(0);
  });

  it("under the guard every loop runs and nothing is sent", async () => {
    await setReads(1_000_000);
    const s = spies();
    await tick(NOW);
    for (const k of Object.keys(s) as (keyof typeof s)[]) expect(s[k], k).toHaveBeenCalled();
    expect((await warnings()).results).toHaveLength(0);
  });

  it("the guard follows the d1_guard_pct and d1_daily_read_limit settings", async () => {
    expect((await personCall("PUT", "/settings", { d1_guard_pct: 50, d1_daily_read_limit: 2_000_000 })).status).toBe(200);
    await setReads(1_100_000);
    const s = spies();
    await tick(NOW);
    expect(s.prune).not.toHaveBeenCalled();
    expect((await warnings()).results).toHaveLength(1);
  });

  it("rejects guard settings out of range", async () => {
    for (const bad of [{ d1_guard_pct: 49 }, { d1_guard_pct: 101 }, { d1_daily_read_limit: 0 }, { d1_daily_read_limit: "5000000" }])
      expect((await personCall("PUT", "/settings", bad)).status, JSON.stringify(bad)).toBe(422);
    const got = (await (await personCall("GET", "/settings")).json()) as Record<string, unknown>;
    expect(got).toMatchObject({ d1_daily_read_limit: 500_000_000, d1_guard_pct: 80 });
  });

  it("each tick adds the rows the hub read to today's d1_usage row", async () => {
    await tick(NOW);
    const first = await reads();
    expect(first).toBeGreaterThan(0);
    await personCall("GET", "/jobs");
    await tick(NOW + 60_000);
    expect(await reads()).toBeGreaterThan(first);
  });

  it("GET /admin/usage shows today's d1 totals and whether loops are paused", async () => {
    await setReads(450_000_000);
    const r = (await (await personCall("GET", "/admin/usage?by=agent&range=1d")).json()) as { d1: Record<string, unknown> };
    expect(r.d1).toEqual({ day: TODAY, rows_read: expect.any(Number), rows_written: expect.any(Number), limit: 500_000_000, guard_pct: 80, paused: true, top: expect.any(Array) });
    expect(r.d1.rows_read).toBeGreaterThanOrEqual(450_000_000);
  });
});
