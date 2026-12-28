import { applyD1Migrations, env } from "cloudflare:test";
import { expect, it } from "vitest";

const all = env.TEST_MIGRATIONS;
const db = env.MIG_DB;
const at = "2026-12-27T10:00:00.000Z";
const move = (id: string, repo: string, state: string) =>
  db.prepare("INSERT INTO branch_repairs (id, job_id, repo, tip, target, commits, why, device_id, state, note, command_id, created_at, updated_at, decided_by) VALUES (?1, 'j1', ?2, 'a', 'b', '[]', 'w', 'd1', ?3, 'n', 'c-' || ?1, ?4, ?4, 'person:o')").bind(id, repo, state, at);
const del = (id: string, ref: string | null, state = "open") =>
  db.prepare("INSERT INTO branch_repairs (id, job_id, repo, tip, why, device_id, state, created_at, updated_at, kind, ref, commit_sha, facts) VALUES (?1, 'j1', 'o/r', 'a', 'w', 'd1', ?3, ?4, ?4, 'delete', ?2, 'c', '{}')").bind(id, ref, state, at);
const OLD = "rowid AS rid, id, job_id, repo, tip, target, commits, why, device_id, state, note, command_id, created_at, updated_at, decided_by";
const rows = async () => (await db.prepare(`SELECT ${OLD} FROM branch_repairs ORDER BY rowid`).all()).results;

it("migration 0077 keeps every branch repair and takes deletions beside them", async () => {
  await applyD1Migrations(db, all.filter((m) => m.name < "0077"));
  await db.batch([
    db.prepare("INSERT INTO devices (id, name, lane, public_key, created_at) VALUES ('d1', 'pc', 'hub', 'k', ?)").bind(at),
    db.prepare("INSERT INTO jobs (id, lane, repo, path, title, prompt, idempotency_key, state, created_at, updated_at) VALUES ('j1', 'hub', 'o/r', '.', 't', 'p', 'k1', 'building', ?1, ?1)").bind(at),
    move("r0", "o/x", "done"), move("r1", "o/r", "done"), move("r2", "o/r", "failed"),
    db.prepare("DELETE FROM branch_repairs WHERE id = 'r0'"),
  ]);
  const before = await rows();
  await applyD1Migrations(db, all);
  expect(await rows()).toEqual(before);
  expect(await db.prepare("SELECT DISTINCT kind FROM branch_repairs").first("kind")).toBe("move");

  await expect(move("r3", "O/R", "open").run()).rejects.toThrow(/UNIQUE/);
  await del("x1", "refs/heads/a", "failed").run();
  await del("x2", "refs/heads/a").run();
  await del("x3", "refs/heads/b").run();
  await expect(del("x4", "refs/heads/a", "running").run()).rejects.toThrow(/UNIQUE/);
  await expect(del("x5", null).run()).rejects.toThrow(/CHECK/);
  await expect(db.prepare("UPDATE branch_repairs SET target = NULL WHERE id = 'r1'").run()).rejects.toThrow(/CHECK/);
  expect((await db.prepare("PRAGMA foreign_key_check").all()).results).toEqual([]);
});
