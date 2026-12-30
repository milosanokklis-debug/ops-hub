import { applyD1Migrations, env } from "cloudflare:test";
import { expect, it } from "vitest";

const db = env.MIG_DB;
const at = "2026-12-28T10:00:00.000Z";
const add = (id: string, pr: string, state = "open", more: Record<string, string> = {}) => {
  const row = { id, project_id: "p1", job_id: "j1", lane: "work", repo: "o/r", reason: "w", fast_pr: pr, fast_sha: "a", state, starter: "devops", started_by: "device:d1", created_at: at, updated_at: at, ...more };
  return db.prepare(`INSERT INTO fast_fixes (${Object.keys(row).join(", ")}) VALUES (${Object.keys(row).map(() => "?").join(", ")})`).bind(...Object.values(row)).run();
};

it("migration 0082 adds the fast fixes and refuses a row that skips a step", async () => {
  await applyD1Migrations(db, env.TEST_MIGRATIONS);
  await db.batch([
    db.prepare("INSERT INTO projects (id, lane, title, proposal, repos, idempotency_key, created_by, created_at, updated_at) VALUES ('p1', 'work', 't', 'p', '[]', 'k', 'c', ?1, ?1)").bind(at),
    db.prepare("INSERT INTO jobs (id, lane, repo, path, title, prompt, idempotency_key, state, created_at, updated_at) VALUES ('j1', 'work', 'o/r', '.', 't', 'p', 'k1', 'building', ?1, ?1)").bind(at),
  ]);
  await add("f1", "pr1");
  await expect(add("f2", "pr1")).rejects.toThrow(/UNIQUE/);
  await expect(add("f3", "pr3", "nope")).rejects.toThrow(/CHECK/);
  await expect(add("f4", "pr4", "open", { starter: "owner" })).rejects.toThrow(/CHECK/);
  await expect(add("f5", "pr5", "closed", { ended_at: at })).rejects.toThrow(/CHECK/);
  await expect(add("f6", "pr6", "undone", { ended_at: at })).rejects.toThrow(/CHECK/);
  await add("f7", "pr7", "closed", { ended_at: at, permanent_pr: "x" });
  expect((await db.prepare("PRAGMA foreign_key_check").all()).results).toEqual([]);
});
