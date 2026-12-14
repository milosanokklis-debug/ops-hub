import { applyD1Migrations, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";

const all = env.TEST_MIGRATIONS;
const db = env.MIG_DB;

describe("migration 0043 (job infra)", () => {
  it("adds nullable infra_estimate and infra_review and the jobs_infra index; existing rows read null", async () => {
    expect(all.map((m) => m.name)).toContain("0043_job_infra.sql");
    await applyD1Migrations(db, all.filter((m) => m.name < "0043"));
    await db.prepare(
      `INSERT INTO jobs (id, lane, repo, path, title, prompt, idempotency_key, state, attempts, created_at, updated_at, flow)
       VALUES ('inf-old', 'work', 'o/r', '.', 't', 'p', 'k-inf-old', 'done', 0, '2026-11-24T10:00:00.000Z', '2026-11-25T10:00:00.000Z', 'v3')`,
    ).run();
    await applyD1Migrations(db, all);
    const cols = await db.prepare("SELECT name FROM pragma_table_info('jobs') WHERE name IN ('infra_estimate', 'infra_review') ORDER BY name").all();
    expect(cols.results).toEqual([{ name: "infra_estimate" }, { name: "infra_review" }]);
    expect(await db.prepare("SELECT infra_estimate, infra_review FROM jobs WHERE id = 'inf-old'").first()).toEqual({ infra_estimate: null, infra_review: null });
    const idx = await db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'jobs_infra'").all();
    expect(idx.results).toHaveLength(1);
  });
});
