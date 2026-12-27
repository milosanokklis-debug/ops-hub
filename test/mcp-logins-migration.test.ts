import { applyD1Migrations, env } from "cloudflare:test";
import { expect, it } from "vitest";

const all = env.TEST_MIGRATIONS;
const db = env.MIG_DB;
const at = "2026-12-27T10:00:00.000Z";
const cmd = (id: string, kind: string, device: string, state = "pending") =>
  db.prepare("INSERT INTO commands (id, kind, device_id, state, created_at, created_by, reason) VALUES (?, ?, ?, ?, ?, 'person:o', 'manual')").bind(id, kind, device, state, at);
const indexes = async () =>
  (await db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'commands' AND name NOT LIKE 'sqlite_%' ORDER BY name").all()).results;

it("migration 0073 keeps every command and index, and adds the mcp_login kind", async () => {
  await applyD1Migrations(db, all.filter((m) => m.name < "0073"));
  await db.batch([
    db.prepare("INSERT INTO devices (id, name, lane, public_key, created_at) VALUES ('d1', 'pc', 'hub', 'k', ?), ('d2', 'pc2', 'work', 'k', ?)").bind(at, at),
    cmd("u1", "update", "d1", "done"), cmd("s1", "sweep", "d1", "done"), cmd("c1", "claude_login", "d1"),
    db.prepare("INSERT INTO claude_logins (device_id, command_id, url) VALUES ('d1', 'c1', 'u')"),
  ]);
  const before = (await db.prepare("SELECT rowid AS rid, * FROM commands").all()).results;
  const idx = await indexes();
  await applyD1Migrations(db, all);
  expect((await db.prepare("SELECT rowid AS rid, * FROM commands").all()).results).toEqual(before);
  expect(await indexes()).toEqual(idx);
  expect((await db.prepare("SELECT * FROM claude_logins").all()).results).toEqual([{ device_id: "d1", command_id: "c1", url: "u", code: null, code_at: null, connection: null }]);
  await cmd("l1", "mcp_login", "d2").run();
  await expect(cmd("l2", "mcp_login", "d1").run()).rejects.toThrow(/UNIQUE/);
  await expect(cmd("f1", "foo", "d2", "done").run()).rejects.toThrow(/CHECK/);
  expect((await db.prepare("PRAGMA foreign_key_check").all()).results).toEqual([]);
});
