import { applyD1Migrations, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";

// Migration 0015 runs on the second, empty database (MIG_DB): everything before it, a job, then 0015.
const all = env.TEST_MIGRATIONS;
const db = env.MIG_DB;

describe("migration 0015 (job drive)", () => {
  it("AC-1.3 an existing job reads drive auto with no merge permission", async () => {
    expect(all.map((m) => m.name)).toContain("0015_job_drive.sql");
    await applyD1Migrations(db, all.filter((m) => m.name < "0015"));
    await db.prepare(
      `INSERT INTO jobs (id, lane, repo, path, title, prompt, idempotency_key, state, attempts, created_at, updated_at, flow)
       VALUES ('jd-old', 'work', 'o/r', '.', 't', 'p', 'k-jd-old', 'building', 0, '2026-12-01T10:00:00.000Z', '2026-12-01T10:00:00.000Z', 'v3')`,
    ).run();
    await applyD1Migrations(db, all);
    const row = await db.prepare("SELECT drive, merge_allowed_at, merge_allowed_by FROM jobs WHERE id = 'jd-old'").first();
    expect(row).toEqual({ drive: "auto", merge_allowed_at: null, merge_allowed_by: null });
  });
});
