import { applyD1Migrations, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";

const all = env.TEST_MIGRATIONS;
const db = env.MIG_DB;

describe("migration 0041 (job handoff_at)", () => {
  const ins = (id: string, handoff: string | null) =>
    db.prepare(
      `INSERT INTO jobs (id, lane, repo, path, title, prompt, idempotency_key, state, attempts, created_at, updated_at, flow, handoff)
       VALUES (?, 'work', 'o/r', '.', 't', 'p', ?, 'done', 0, '2026-11-24T10:00:00.000Z', '2026-11-25T10:00:00.000Z', 'v3', ?)`,
    ).bind(id, `k-${id}`, handoff);
  const ev = (id: string, at: string) =>
    db.prepare("INSERT INTO events (at, actor, type, subject_id) VALUES (?, 'device:x', 'job.qualified', ?)").bind(at, id);

  it("backfills the latest job.qualified time, else updated_at for a job with a handoff; null without one", async () => {
    expect(all.map((m) => m.name)).toContain("0041_job_handoff_at.sql");
    await applyD1Migrations(db, all.filter((m) => m.name < "0041"));
    await db.batch([
      ins("ha-q", "# H"), ev("ha-q", "2026-11-24T11:00:00.000Z"), ev("ha-q", "2026-11-24T12:00:00.000Z"),
      ins("ha-noev", "# H"), ins("ha-empty", ""), ins("ha-null", null),
    ]);
    await applyD1Migrations(db, all);
    const rows = await db.prepare("SELECT id, handoff_at FROM jobs WHERE id LIKE 'ha-%' ORDER BY id").all();
    expect(rows.results).toEqual([
      { id: "ha-empty", handoff_at: null },
      { id: "ha-noev", handoff_at: "2026-11-25T10:00:00.000Z" },
      { id: "ha-null", handoff_at: null },
      { id: "ha-q", handoff_at: "2026-11-24T12:00:00.000Z" },
    ]);
  });
});
