import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";

const plan = async (sql: string, ...binds: unknown[]) => {
  const { results } = await env.DB.prepare(`EXPLAIN QUERY PLAN ${sql}`).bind(...binds).all<{ detail: string }>();
  return results.map((r) => r.detail).join("\n");
};

const eventFor = (table: string): [string, string, unknown[], string] =>
  [`eventFor ${table}`, `INSERT INTO events (at, actor, type, subject_id, data) SELECT ?, ?, ?, id, '{}' FROM ${table} WHERE wtoken = ?`, ["a", "b", "c", "t"], table];

// shortcut: SQL copied from src/events.ts, loops/warn.ts, routes/projects.ts, projects.ts, lease.ts and prune; export it if they drift.
const QUERIES: [name: string, sql: string, binds: unknown[], table: string][] = [
  eventFor("questions"),
  eventFor("job_flags"),
  eventFor("tasks"),
  eventFor("projects"),
  ["deadline warnings", `SELECT t.id FROM tasks t
     WHERE t.status IN ('open', 'in_progress') AND t.kind != 'email' AND t.due_at IS NOT NULL AND t.due_at > ? AND t.due_at < ?
     ORDER BY t.due_at LIMIT 200`, ["2026-01-01", "2026-01-08"], "tasks"],
  ["project usage", `SELECT COUNT(*) FROM agent_runs r JOIN jobs j ON j.id = r.job_id WHERE j.project_id = ?`, ["p"], "agent_runs"],
  ["active projects", "SELECT id, lane, title, drive FROM projects WHERE state = 'active'", [], "projects"],
  ["projects by state", "SELECT id FROM projects WHERE state = ?", ["active"], "projects"],
  ["prune renew events", "DELETE FROM events WHERE type = 'job.renewed' AND at < ?", ["2026-01-01"], "events"],
];

describe("migration 0022 (more read indexes)", () => {
  for (const [name, sql, binds, table] of QUERIES)
    it(`AC-1 ${name} finds its rows through an index, with no full scan`, async () => {
      const p = await plan(sql, ...binds);
      expect(p).toMatch(/USING (COVERING )?INDEX/);
      expect(p).not.toMatch(new RegExp(`SCAN (${table}|r|t)\\b`));
    });
  it("AC-1 the renew-event prune seeks on type and age, not every renew event", async () => {
    expect(await plan("DELETE FROM events WHERE type = 'job.renewed' AND at < ?", "2026-01-01")).toMatch(/type=\? AND at<\?/);
  });
});
