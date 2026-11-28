import { applyD1Migrations, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";

// Migration 0005 runs on the second, empty database (MIG_DB): first everything before it, then a job, then 0005.
const all = env.TEST_MIGRATIONS;
const db = env.MIG_DB;

describe("migration 0005 (multi repo)", () => {
  it("AC-1.1 keeps old rows unchanged and adds the new columns as NULL", async () => {
    expect(all.map((m) => m.name)).toContain("0005_multi_repo.sql");
    await applyD1Migrations(db, all.filter((m) => m.name < "0005"));
    await db.prepare(
      `INSERT INTO jobs (id, lane, repo, path, title, prompt, idempotency_key, state, attempts, pr_url, note, created_at, updated_at)
       VALUES ('mm-1', 'work', 'o/r', '.', 't', 'p', 'k-mm-1', 'review', 1, 'https://github.com/o/r/pull/1', 'n', '2026-11-24T10:00:00.000Z', '2026-11-24T11:00:00.000Z')`,
    ).run();
    const cols = "id, lane, repo, path, title, prompt, idempotency_key, state, attempts, pr_url, note, created_at, updated_at";
    const before = await db.prepare(`SELECT ${cols} FROM jobs WHERE id = 'mm-1'`).first();
    await applyD1Migrations(db, all);
    expect(await db.prepare(`SELECT ${cols} FROM jobs WHERE id = 'mm-1'`).first()).toEqual(before);
    expect(await db.prepare("SELECT related_repos, pr_urls FROM jobs WHERE id = 'mm-1'").first()).toEqual({ related_repos: null, pr_urls: null });
  });
});
