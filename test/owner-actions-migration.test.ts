import { applyD1Migrations, env } from "cloudflare:test";
import { expect, it } from "vitest";

const all = env.TEST_MIGRATIONS;
const db = env.MIG_DB;
const at = "2026-12-27T10:00:00.000Z";
const cmd = (id: string, kind: string, device: string, state = "pending") =>
  db.prepare("INSERT INTO commands (id, kind, device_id, state, created_at, created_by, reason) VALUES (?, ?, ?, ?, ?, 'person:o', 'manual')").bind(id, kind, device, state, at);
const conn = (name: string, kind: string) =>
  db.prepare("INSERT INTO connections (device_id, name, kind, state, checked_at, changed_at, account, source) VALUES ('d1', ?, ?, 'connected', ?, ?, 'a@x', 'ops-pc')").bind(name, kind, at, at);
const rows = async (table: string) => (await db.prepare(`SELECT rowid AS rid, * FROM ${table} ORDER BY rowid`).all()).results;
const indexes = async (table: string) =>
  (await db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = ? ORDER BY name").bind(table).all()).results;

it("migration 0076 keeps every command, connection and index, and adds the new kinds", async () => {
  await applyD1Migrations(db, all.filter((m) => m.name < "0076"));
  await db.batch([
    db.prepare("INSERT INTO devices (id, name, lane, public_key, created_at) VALUES ('d1', 'pc', 'hub', 'k', ?), ('d2', 'pc2', 'work', 'k', ?)").bind(at, at),
    cmd("u1", "update", "d1", "done"), cmd("s1", "sweep", "d1", "done"), cmd("m1", "mcp_login", "d1"),
    db.prepare("DELETE FROM commands WHERE id = 'u1'"),
    conn("github:me", "github"), conn("canvas:x", "personal_agent"),
  ]);
  const state = async () => [await rows("commands"), await rows("connections"), await indexes("commands"), await indexes("connections")];
  const before = await state();
  await applyD1Migrations(db, all);
  expect(await state()).toEqual(before);
  await cmd("c1", "credential", "d2").run();
  await expect(cmd("b1", "branch_repair", "d1").run()).rejects.toThrow(/UNIQUE/);
  await cmd("b2", "branch_repair", "d1", "done").run();
  await expect(cmd("f1", "foo", "d2", "done").run()).rejects.toThrow(/CHECK/);
  await conn("planner-access", "device_credential").run();
  await expect(conn("x", "foo").run()).rejects.toThrow(/CHECK/);
  expect((await db.prepare("PRAGMA foreign_key_check").all()).results).toEqual([]);
});
