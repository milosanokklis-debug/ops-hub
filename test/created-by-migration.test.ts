import { applyD1Migrations, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";

// Migration 0006 runs on the second, empty database (MIG_DB): everything before it, then jobs and events, then 0006.
const all = env.TEST_MIGRATIONS;
const db = env.MIG_DB;

describe("migration 0006 (jobs.created_by)", () => {
  it("adds created_by and backfills it from the first job.created event", async () => {
    expect(all.map((m) => m.name)).toContain("0006_job_created_by.sql");
    await applyD1Migrations(db, all.filter((m) => m.name < "0006"));
    const ins = (id: string) => db.prepare(
      `INSERT INTO jobs (id, lane, repo, path, title, prompt, idempotency_key, state, attempts, created_at, updated_at, flow)
       VALUES (?, 'personal', 'o/r', '.', 't', 'p', ?, 'draft', 0, '2026-11-24T10:00:00.000Z', '2026-11-24T10:00:00.000Z', 'v3')`,
    ).bind(id, `k-${id}`);
    const ev = (id: string, actor: string, type = "job.created") =>
      db.prepare("INSERT INTO events (at, actor, type, subject_id, data) VALUES ('2026-11-24T10:00:00.000Z', ?, ?, ?, '{}')").bind(actor, type, id);
    await db.batch([
      ins("cb-dev"), ev("cb-dev", "device:X"), ev("cb-dev", "device:Y"),
      ins("cb-person"), ev("cb-person", "device:Z", "job.submitted"), ev("cb-person", "person:owner@example.edu"),
      ins("cb-none"),
    ]);
    await applyD1Migrations(db, all);
    const rows = await db.prepare("SELECT id, created_by FROM jobs WHERE id LIKE 'cb-%' ORDER BY id").all();
    expect(rows.results).toEqual([
      { id: "cb-dev", created_by: "device:X" },
      { id: "cb-none", created_by: null },
      { id: "cb-person", created_by: "person:owner@example.edu" },
    ]);
  });
});
