import { applyD1Migrations, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";

// Migration 0013 runs on the second, empty database (MIG_DB): everything before it, some jobs, then 0013.
const all = env.TEST_MIGRATIONS;
const db = env.MIG_DB;

describe("migration 0013 (job mode)", () => {
  const ins = (id: string, state: string, flow = "v3") =>
    db.prepare(
      `INSERT INTO jobs (id, lane, repo, path, title, prompt, idempotency_key, state, attempts, created_at, updated_at, flow, agent, tier)
       VALUES (?, 'work', 'o/r', '.', 't', 'p', ?, ?, 0, '2026-11-24T10:00:00.000Z', '2026-11-24T10:00:00.000Z', ?, 'ops-builder', 'sonnet')`,
    ).bind(id, `k-${id}`, state, flow);

  it("AC-1.1 AC-1.2 existing jobs past qualification get light; the rest stay null", async () => {
    expect(all.map((m) => m.name)).toContain("0013_job_mode.sql");
    await applyD1Migrations(db, all.filter((m) => m.name < "0013"));
    await db.batch([
      ins("jm-await", "awaiting_approval"),
      ins("jm-appr", "approved"),
      ins("jm-build", "building"),
      ins("jm-rev", "review"),
      ins("jm-done", "done"),
      ins("jm-draft", "draft"),
      ins("jm-qual", "qualifying"),
      ins("jm-v1", "ready", "v1"),
    ]);
    await applyD1Migrations(db, all);
    const rows = await db.prepare("SELECT id, mode FROM jobs WHERE id LIKE 'jm-%' ORDER BY id").all();
    expect(rows.results).toEqual([
      { id: "jm-appr", mode: "light" },
      { id: "jm-await", mode: "light" },
      { id: "jm-build", mode: "light" },
      { id: "jm-done", mode: "light" },
      { id: "jm-draft", mode: null },
      { id: "jm-qual", mode: null },
      { id: "jm-rev", mode: "light" },
      { id: "jm-v1", mode: null },
    ]);
  });
});
