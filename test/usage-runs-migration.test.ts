import { applyD1Migrations, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";

// Migration 0010 runs on the second, empty database (MIG_DB): first everything before it, then jobs, then 0010.
const all = env.TEST_MIGRATIONS;
const db = env.MIG_DB;

const job = (id: string, lane: string, state: string, prUrl: string | null, prUrls: string | null) =>
  db.prepare(
    `INSERT INTO jobs (id, lane, repo, path, title, prompt, idempotency_key, state, attempts, pr_url, pr_urls, created_at, updated_at, flow)
     VALUES (?, ?, 'o/main', '.', 't', 'p', ?, ?, 0, ?, ?, '2026-11-20T10:00:00.000Z', '2026-11-21T12:00:00.000Z', 'v3')`,
  ).bind(id, lane, `k-${id}`, state, prUrl, prUrls).run();

describe("migration 0010 (usage windows, agent runs, job PRs)", () => {
  it("creates the three tables and backfills job_prs from pr_url and pr_urls", async () => {
    expect(all.map((m) => m.name)).toContain("0010_usage_runs_prs.sql");
    await applyD1Migrations(db, all.filter((m) => m.name < "0010"));
    await job("m-done", "work", "done", "https://github.com/o/main/pull/1", JSON.stringify(["https://github.com/o/main/pull/1", "https://github.com/o/other/pull/2"]));
    await job("m-review", "personal", "review", "https://github.com/o/main/pull/3", null);
    await job("m-free", "personal", "review", "see the PR in chat", null);
    await job("m-bad", "work", "building", null, "not json");
    await job("m-none", "work", "building", null, null);
    await db.prepare("INSERT INTO job_progress (id, job_id, at, actor, text, pr_url) VALUES ('p1', 'm-review', '2026-11-20T11:00:00.000Z', 'device:x', 'pr', 'https://github.com/o/main/pull/3')").run();
    await applyD1Migrations(db, all);

    const tables = (await db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all<{ name: string }>()).results.map((r) => r.name);
    expect(tables).toEqual(expect.arrayContaining(["device_usage", "agent_runs", "job_prs"]));
    const prs = (await db.prepare("SELECT url, job_id, repo, lane, opened_at, merged_at, closed_at, state FROM job_prs ORDER BY url").all()).results;
    expect(prs).toEqual([
      { url: "https://github.com/o/main/pull/1", job_id: "m-done", repo: "o/main", lane: "work", opened_at: "2026-11-20T10:00:00.000Z", merged_at: "2026-11-21T12:00:00.000Z", closed_at: "2026-11-21T12:00:00.000Z", state: "merged" },
      { url: "https://github.com/o/main/pull/3", job_id: "m-review", repo: "o/main", lane: "personal", opened_at: "2026-11-20T11:00:00.000Z", merged_at: null, closed_at: null, state: "open" },
      { url: "https://github.com/o/other/pull/2", job_id: "m-done", repo: "o/other", lane: "work", opened_at: "2026-11-20T10:00:00.000Z", merged_at: "2026-11-21T12:00:00.000Z", closed_at: "2026-11-21T12:00:00.000Z", state: "merged" },
    ]);
  });

  it("checks lane, role, outcome, source and state, and keeps one run per device and run_key", async () => {
    // Storage is per test: use the main database, which has every migration.
    const db = env.DB;
    await db.prepare("INSERT INTO devices (id, name, lane, public_key, created_at) VALUES ('d-mig-1', 'pc', 'work', 'k', '2026-11-20T10:00:00.000Z')").run();
    const at = "2026-11-20T10:00:00.000Z";
    const run = (key: string, role: string, outcome: string | null = null, lane = "work") =>
      db.prepare("INSERT INTO agent_runs (device_id, lane, run_key, role, started_at, outcome, updated_at) VALUES ('d-mig-1', ?, ?, ?, ?, ?, ?)").bind(lane, key, role, at, outcome, at).run();
    await run("r1", "builder", "done");
    await expect(run("r1", "builder")).rejects.toThrow();
    await expect(run("r2", "poet")).rejects.toThrow();
    await expect(run("r3", "builder", "maybe")).rejects.toThrow();
    await expect(run("r4", "builder", null, "other")).rejects.toThrow();
    const usage = (source: string, windows: string) =>
      db.prepare("INSERT INTO device_usage (device_id, lane, windows, source, observed_at, updated_at) VALUES ('d-mig-1', 'work', ?, ?, ?, ?)").bind(windows, source, at, at).run();
    await expect(usage("guess", "{}")).rejects.toThrow();
    await expect(usage("stream", "[1]")).rejects.toThrow();
    await usage("stream", "{}");
    await expect(db.prepare("INSERT INTO job_prs (url, job_id, repo, lane, opened_at, state) VALUES ('u', 'j', 'o/r', 'work', ?, 'draft')").bind(at).run()).rejects.toThrow();
  });
});
