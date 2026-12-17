import { applyD1Migrations, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";

// Migration 0045 runs on the second, empty database (MIG_DB): everything before it, update and sweep commands, then 0045.
const all = env.TEST_MIGRATIONS;
const db = env.MIG_DB;
const at = "2026-12-16T10:00:00.000Z";

const indexes = async (t: string) =>
  (await db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = ? AND name NOT LIKE 'sqlite_%' ORDER BY name").bind(t).all<{ name: string }>()).results.map((r) => r.name);
const cmd = (id: string, kind: string, device: string, state = "pending") =>
  db.prepare("INSERT INTO commands (id, kind, device_id, state, created_at, created_by, reason) VALUES (?, ?, ?, ?, ?, 'person:o', 'manual')").bind(id, kind, device, state, at);
const conn = (state: string) =>
  db.prepare("INSERT INTO connections (device_id, name, kind, state, detail, last_error, checked_at, changed_at) VALUES ('d1', 'github:me', 'github', ?, 'me', NULL, ?, ?)").bind(state, at, at);

describe("migration 0045 (connections)", () => {
  it("adds connections with state and kind checks, and rebuilds commands with the connections kind", async () => {
    expect(all.map((m) => m.name)).toContain("0045_connections.sql");
    await applyD1Migrations(db, all.filter((m) => m.name < "0045"));
    await db.batch([
      db.prepare("INSERT INTO devices (id, name, lane, public_key, created_at) VALUES ('d1', 'pc', 'hub', 'k', ?), ('d2', 'pc2', 'work', 'k', ?), ('d3', 'pc3', 'work', 'k', ?)").bind(at, at, at),
      cmd("u1", "update", "d1", "done"),
      cmd("s1", "sweep", "d2"),
      cmd("u2", "update", "d1"),
    ]);
    const before = await db.prepare("SELECT rowid AS rid, * FROM commands").all();
    const idxBefore = await indexes("commands");

    await applyD1Migrations(db, all);

    expect((await db.prepare("SELECT rowid AS rid, * FROM commands").all()).results).toEqual(before.results);
    expect(await indexes("commands")).toEqual(idxBefore);
    await cmd("c1", "connections", "d3").run();
    await expect(cmd("c2", "connections", "d1").run()).rejects.toThrow(/UNIQUE/);
    await expect(cmd("f1", "foo", "d3", "done").run()).rejects.toThrow(/CHECK/);

    await expect(conn("ok").run()).rejects.toThrow(/CHECK/);
    await conn("expiring").run();
    await expect(conn("connected").run()).rejects.toThrow(/UNIQUE/);
    await expect(db.prepare("INSERT INTO connections (device_id, name, kind, state, checked_at, changed_at) VALUES ('d1', 'x', 'oauth', 'connected', ?, ?)").bind(at, at).run()).rejects.toThrow(/CHECK/);
    expect((await db.prepare("PRAGMA foreign_key_check").all()).results).toEqual([]);
  });
});
