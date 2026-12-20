import { applyD1Migrations, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";

const all = env.TEST_MIGRATIONS;
const db = env.MIG_DB;
const at = "2026-12-20T10:00:00.000Z";

describe("migration 0053 (findings proof, claim proof kinds, v3.81)", () => {
  it("adds findings.proof (old rows NULL) and lets job_proofs take qa, review, answer and fix, keeping old proofs", async () => {
    expect(all.map((m) => m.name)).toContain("0053_findings_proof.sql");
    await applyD1Migrations(db, all.filter((m) => m.name < "0053"));
    await db.batch([
      db.prepare(`INSERT INTO jobs (id, lane, repo, path, title, prompt, idempotency_key, state, attempts, created_at, updated_at, flow)
        VALUES ('fp-job', 'hub', 'o/r', '.', 't', 'p', 'k-fp-job', 'building', 0, ?1, ?1, 'v3')`).bind(at),
      db.prepare("INSERT INTO job_proofs (id, job_id, step, kind, actor, created_at) VALUES ('old-p', 'fp-job', '1', 'test-red', 'device:x', ?)").bind(at),
      db.prepare(`INSERT INTO findings (id, auditor, target, kind, fingerprint, summary, created_by, created_at, updated_at)
        VALUES ('old-f', 'agent-audit', 't', 'cost', 'fp-old', 's', 'person', ?1, ?1)`).bind(at),
    ]);
    await applyD1Migrations(db, all);
    expect(await db.prepare("SELECT proof FROM findings WHERE id = 'old-f'").first("proof")).toBeNull();
    expect(await db.prepare("SELECT kind FROM job_proofs WHERE id = 'old-p'").first("kind")).toBe("test-red");
    for (const kind of ["qa", "review", "answer", "fix"]) {
      await db.prepare("INSERT INTO job_proofs (id, job_id, step, kind, actor, created_at) VALUES (?, 'fp-job', ?, ?, 'device:x', ?)").bind(`p-${kind}`, kind, kind, at).run();
    }
    await expect(db.prepare("INSERT INTO job_proofs (id, job_id, step, kind, actor, created_at) VALUES ('p-x', 'fp-job', '1', 'vibes', 'device:x', ?)").bind(at).run()).rejects.toThrow(/CHECK/);
    const idx = await db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'job_proofs_job'").all();
    expect(idx.results).toHaveLength(1);
    await db.prepare("DELETE FROM jobs WHERE id = 'fp-job'").run();
    expect(await db.prepare("SELECT COUNT(*) AS n FROM job_proofs").first("n")).toBe(0);
    expect((await db.prepare("PRAGMA foreign_key_check").all()).results).toEqual([]);
  });
});
