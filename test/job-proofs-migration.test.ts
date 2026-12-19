import { applyD1Migrations, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";

const all = env.TEST_MIGRATIONS;
const db = env.MIG_DB;
const at = "2026-12-19T10:00:00.000Z";

describe("migration 0050 (job proofs, v3.76)", () => {
  it("adds job_proofs with its (job_id, created_at) index; kinds are checked; a deleted job takes its proofs", async () => {
    expect(all.map((m) => m.name)).toContain("0050_job_proofs.sql");
    await applyD1Migrations(db, all.filter((m) => m.name < "0050"));
    await db.prepare(
      `INSERT INTO jobs (id, lane, repo, path, title, prompt, idempotency_key, state, attempts, created_at, updated_at, flow)
       VALUES ('pf-old', 'work', 'o/r', '.', 't', 'p', 'k-pf-old', 'building', 0, ?1, ?1, 'v3')`,
    ).bind(at).run();
    await applyD1Migrations(db, all);
    const idx = await db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'job_proofs_job'").all();
    expect(idx.results).toHaveLength(1);
    await db.prepare("INSERT INTO job_proofs (id, job_id, step, kind, actor, created_at) VALUES ('p1', 'pf-old', '1', 'test-red', 'device:x', ?)").bind(at).run();
    await expect(db.prepare("INSERT INTO job_proofs (id, job_id, step, kind, actor, created_at) VALUES ('p2', 'pf-old', '1', 'vibes', 'device:x', ?)").bind(at).run()).rejects.toThrow(/CHECK/);
    await db.prepare("DELETE FROM jobs WHERE id = 'pf-old'").run();
    expect(await db.prepare("SELECT COUNT(*) AS n FROM job_proofs").first("n")).toBe(0);
    expect((await db.prepare("PRAGMA foreign_key_check").all()).results).toEqual([]);
  });
});
