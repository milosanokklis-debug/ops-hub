import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";

const plan = async (sql: string, ...binds: unknown[]) => {
  const { results } = await env.DB.prepare(`EXPLAIN QUERY PLAN ${sql}`).bind(...binds).all<{ detail: string }>();
  return results.map((r) => r.detail).join("\n");
};

// The SQL text of each query, as the hub runs it (src/events.ts, src/routes/jobs/shared.ts, src/routes/runs.ts,
// src/loops/ops.ts, src/lease.ts).
const QUERIES: [name: string, sql: string, binds: unknown[]][] = [
  ["eventFor jobs", "INSERT INTO events (at, actor, type, subject_id, data) SELECT ?, ?, ?, id, '{}' FROM jobs WHERE wtoken = ?", ["a", "b", "c", "t"]],
  ["closeQuestions", `UPDATE questions SET answer = ?, answered_at = ?, answered_by = ?, wtoken = ?
       WHERE answer IS NULL AND job_id IN (SELECT id FROM jobs WHERE wtoken = ? AND (flow = 'v1' OR state IN ('done', 'dead')))`, ["a", "b", "c", "q", "t"]],
  ["pruneRuns", "DELETE FROM agent_runs WHERE started_at < ?", ["2026-01-01"]],
  ["dead jobs alert", "SELECT id, title, attempts FROM jobs WHERE state = 'dead' AND updated_at > ?", ["2026-01-01"]],
  ["lease expiry", `UPDATE jobs SET attempts = attempts + 1, lease_expires_at = NULL, claimed_by = NULL, updated_at = ?, wtoken = ?
       WHERE state IN ('claimed', 'questions', 'running', 'qualifying', 'building') AND lease_expires_at IS NOT NULL AND lease_expires_at <= ?`, ["a", "t", "b"]],
];

describe("migration 0020 (read indexes)", () => {
  for (const [name, sql, binds] of QUERIES)
    it(`AC-1 ${name} finds its rows through an index, with no full scan`, async () => {
      const p = await plan(sql, ...binds);
      expect(p).toMatch(/USING (COVERING )?INDEX/);
      expect(p).not.toMatch(/SCAN (jobs|agent_runs)\b/);
    });
});
