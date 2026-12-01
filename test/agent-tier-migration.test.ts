import { applyD1Migrations, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";

// Migration 0012 runs on the second, empty database (MIG_DB): everything before it, some jobs, then 0012.
const all = env.TEST_MIGRATIONS;
const db = env.MIG_DB;

describe("migration 0012 (job agent and tier defaults)", () => {
  const ins = (id: string, state: string, agent: string | null, tier: string | null, flow = "v3") =>
    db.prepare(
      `INSERT INTO jobs (id, lane, repo, path, title, prompt, idempotency_key, state, attempts, created_at, updated_at, flow, agent, tier)
       VALUES (?, 'work', 'o/r', '.', 't', 'p', ?, ?, 0, '2026-11-24T10:00:00.000Z', '2026-11-24T10:00:00.000Z', ?, ?, ?)`,
    ).bind(id, `k-${id}`, state, flow, agent, tier);

  it("AC-2.1 AC-2.2 defaults empty agent/tier after qualification, maps builder, leaves the rest", async () => {
    expect(all.map((m) => m.name)).toContain("0012_job_agent_tier.sql");
    await applyD1Migrations(db, all.filter((m) => m.name < "0012"));
    await db.batch([
      ins("at-null", "awaiting_approval", null, null),
      ins("at-empty", "approved", "", "sonnet"),
      ins("at-done", "done", null, "opus"),
      ins("at-legacy", "building", "builder", "opus"),
      ins("at-set", "review", "ui-builder", "opus"),
      ins("at-draft", "draft", null, null),
      ins("at-qual", "qualifying", null, null),
    ]);
    await applyD1Migrations(db, all);
    const rows = await db.prepare("SELECT id, agent, tier FROM jobs WHERE id LIKE 'at-%' ORDER BY id").all();
    expect(rows.results).toEqual([
      { id: "at-done", agent: "ops-builder", tier: "opus" },
      { id: "at-draft", agent: null, tier: null },
      { id: "at-empty", agent: "ops-builder", tier: "sonnet" },
      { id: "at-legacy", agent: "ops-builder", tier: "opus" },
      { id: "at-null", agent: "ops-builder", tier: "sonnet" },
      { id: "at-qual", agent: null, tier: null },
      { id: "at-set", agent: "ui-builder", tier: "opus" },
    ]);
  });
});
