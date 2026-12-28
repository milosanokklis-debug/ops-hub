import { applyD1Migrations, env } from "cloudflare:test";
import { expect, it } from "vitest";

const all = env.TEST_MIGRATIONS;
const db = env.MIG_DB;

it("migration 0079 (board chat): old entries keep their values, without a reply or a proposal, and a memory id is never reused", async () => {
  expect(all.map((m) => m.name)).toContain("0079_board_chat.sql");
  await applyD1Migrations(db, all.filter((m) => m.name < "0079"));
  const entry = (kind: string, text: string) => db.prepare("INSERT INTO board_entries (board_id, kind, job_id, text, actor, created_at) VALUES ('b', ?, NULL, ?, 'x', '2026-12-28') RETURNING *").bind(kind, text).first();
  const before = [await entry("message", "hi"), await entry("log", "manager: note: x")];

  await applyD1Migrations(db, all);

  const { results } = await db.prepare("SELECT * FROM board_entries ORDER BY seq").all();
  expect(results).toEqual(before.map((e) => ({ ...e, reply_to: null, proposal: null })));
  const remember = () => db.prepare("INSERT INTO board_memory (board_id, kind, text, actor, created_at) VALUES ('b', 'open', 't', 'x', '2026-12-28') RETURNING id").first<number>("id");
  const first = await remember();
  await db.prepare("DELETE FROM board_memory").run();
  expect(await remember()).toBeGreaterThan(first!);
  await expect(db.prepare("INSERT INTO board_memory (board_id, kind, text, actor, created_at) VALUES ('b', 'other', 't', 'x', '2026-12-28')").run()).rejects.toThrow(/CHECK/);
});
