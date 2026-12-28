import { applyD1Migrations, env } from "cloudflare:test";
import { expect, it } from "vitest";

const all = env.TEST_MIGRATIONS;
const db = env.MIG_DB;
const at = "2026-12-28T10:00:00.000Z";
const TABLES = ["consoles", "console_messages", "branch_repairs"];
const rows = async () => Promise.all(TABLES.map(async (t) => (await db.prepare(`SELECT rowid AS rid, * FROM ${t} ORDER BY rowid`).all()).results));

it("migration 0078 only adds: old messages are not the owner's, old turns have no start, old approvals no words", async () => {
  await applyD1Migrations(db, all.filter((m) => m.name < "0078"));
  await db.batch([
    db.prepare("INSERT INTO devices (id, name, lane, public_key, created_at) VALUES ('d1', 'pc', 'hub', 'k', ?)").bind(at),
    db.prepare("INSERT INTO jobs (id, lane, repo, path, title, prompt, idempotency_key, state, created_at, updated_at) VALUES ('j1', 'hub', 'o/r', '.', 't', 'p', 'k1', 'building', ?1, ?1)").bind(at),
    db.prepare("INSERT INTO console_messages (lane, role, kind, body, created_at) VALUES ('hub', 'owner', 'text', '{\"text\":\"yes\"}', ?)").bind(at),
    db.prepare("UPDATE consoles SET consumed_seq = 1, turn_id = 't1', turn_kind = 'owner' WHERE lane = 'hub'"),
    db.prepare("INSERT INTO branch_repairs (id, job_id, repo, tip, why, device_id, state, created_at, updated_at, kind, ref, commit_sha, facts) VALUES ('r1', 'j1', 'o/r', 'a', 'w', 'd1', 'open', ?1, ?1, 'delete', 'refs/heads/made-up', 'c', '{}')").bind(at),
  ]);
  const before = await rows();
  await applyD1Migrations(db, all);
  const added = [{ turn_from_seq: null }, { from_owner: 0 }, { approval: null }];
  expect(await rows()).toEqual(before.map((t, i) => t.map((r) => ({ ...r, ...added[i] }))));
  const plan = await db.prepare("EXPLAIN QUERY PLAN SELECT id FROM branch_repairs WHERE kind = 'delete' AND state = 'open' ORDER BY created_at, id").all<{ detail: string }>();
  expect(plan.results.map((p) => p.detail).join()).toContain("branch_repairs_open_deletions");
});
