import { applyD1Migrations, env } from "cloudflare:test";
import { expect, it } from "vitest";

const all = env.TEST_MIGRATIONS;
const db = env.MIG_DB;
const at = "2026-12-26T10:00:00.000Z";
const cmd = (id: string, kind: string, device: string, state = "pending") =>
  db.prepare("INSERT INTO commands (id, kind, device_id, state, created_at, created_by, reason) VALUES (?, ?, ?, ?, ?, 'person:o', 'manual')").bind(id, kind, device, state, at);
const indexes = async () =>
  (await db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'commands' AND name NOT LIKE 'sqlite_%' ORDER BY name").all()).results;

it("migration 0071 keeps every command and index, and adds the claude_login kind", async () => {
  await applyD1Migrations(db, all.filter((m) => m.name < "0071"));
  await db.batch([
    db.prepare("INSERT INTO devices (id, name, lane, public_key, created_at) VALUES ('d1', 'pc', 'hub', 'k', ?), ('d2', 'pc2', 'work', 'k', ?)").bind(at, at),
    cmd("u1", "update", "d1", "done"), cmd("s1", "sweep", "d1", "done"), cmd("c1", "connections", "d1"),
  ]);
  const before = (await db.prepare("SELECT rowid AS rid, * FROM commands").all()).results;
  const idx = await indexes();
  await applyD1Migrations(db, all);
  expect((await db.prepare("SELECT rowid AS rid, * FROM commands").all()).results).toEqual(before);
  expect(await indexes()).toEqual(idx);
  await cmd("l1", "claude_login", "d2").run();
  await expect(cmd("l2", "claude_login", "d1").run()).rejects.toThrow(/UNIQUE/);
  await expect(cmd("f1", "foo", "d2", "done").run()).rejects.toThrow(/CHECK/);
  expect((await db.prepare("PRAGMA foreign_key_check").all()).results).toEqual([]);
});
