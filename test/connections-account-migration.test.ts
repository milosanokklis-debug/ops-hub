import { applyD1Migrations, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";

// Migration 0047 runs on the second, empty database (MIG_DB): everything before it, connection rows, then 0047.
const all = env.TEST_MIGRATIONS;
const db = env.MIG_DB;
const at = "2026-12-18T10:00:00.000Z";

describe("migration 0047 (connections account and source)", () => {
  it("keeps every row as source opsctl with no account, and allows the personal_agent kind", async () => {
    expect(all.map((m) => m.name)).toContain("0047_connections_account.sql");
    await applyD1Migrations(db, all.filter((m) => m.name < "0047"));
    await db.batch([
      db.prepare("INSERT INTO devices (id, name, lane, public_key, created_at) VALUES ('d1', 'pc', 'hub', 'k', ?)").bind(at),
      db.prepare("INSERT INTO connections (device_id, name, kind, state, detail, last_error, checked_at, changed_at) VALUES ('d1', 'github:me', 'github', 'connected', 'me', NULL, ?, ?), ('d1', 'claude-login', 'claude_login', 'expired', 'a@x', 'gone', ?, ?)").bind(at, at, at, at),
    ]);
    const before = (await db.prepare("SELECT * FROM connections ORDER BY name").all()).results;

    await applyD1Migrations(db, all);

    const after = (await db.prepare("SELECT * FROM connections ORDER BY name").all()).results;
    expect(after).toEqual(before.map((r) => ({ ...r, account: null, source: "opsctl" })));
    await db.prepare("INSERT INTO connections (device_id, name, kind, state, account, source, checked_at, changed_at) VALUES ('d1', 'canvas:default', 'personal_agent', 'connected', 'default', 'ops-pc', ?, ?)").bind(at, at).run();
    await expect(db.prepare("INSERT INTO connections (device_id, name, kind, state, source, checked_at, changed_at) VALUES ('d1', 'x', 'github', 'connected', 'moon', ?, ?)").bind(at, at).run()).rejects.toThrow(/CHECK/);
    await expect(db.prepare("INSERT INTO connections (device_id, name, kind, state, checked_at, changed_at) VALUES ('d1', 'y', 'oauth', 'connected', ?, ?)").bind(at, at).run()).rejects.toThrow(/CHECK/);
    expect((await db.prepare("PRAGMA foreign_key_check").all()).results).toEqual([]);
  });
});
