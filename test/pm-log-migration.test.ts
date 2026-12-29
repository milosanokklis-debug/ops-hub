import { applyD1Migrations, env } from "cloudflare:test";
import { expect, it } from "vitest";

const all = env.TEST_MIGRATIONS;
const db = env.MIG_DB;
const NAME = "0085_pm_log.sql";

it("migration 0085 (PM log): old messages, replies and manager entries keep their time order, later ones are added by the hub's own inserts", async () => {
  expect(all.map((m) => m.name)).toContain(NAME);
  await applyD1Migrations(db, all.filter((m) => m.name < NAME));
  const at = (n: number) => `2026-12-28T10:00:0${n}.000Z`;
  await db.prepare("INSERT INTO projects (id, lane, title, proposal, drive, state, repos, idempotency_key, created_by, created_at, updated_at) VALUES ('p', 'work', 'P', 'p', 'auto', 'active', '[]', 'p', 'x', ?1, ?1)").bind(at(0)).run();
  const entry = (board: string, kind: string, text: string, n: number, replyTo: number | null = null) =>
    db.prepare("INSERT INTO board_entries (board_id, kind, text, actor, created_at, reply_to) VALUES (?, ?, ?, 'x', ?, ?)").bind(board, kind, text, at(n), replyTo).run();
  const change = (text: string, n: number) => db.prepare("INSERT INTO project_changes (project_id, kind, job_id, text, actor, created_at) VALUES ('p', 'note', 'j1', ?, 'x', ?)").bind(text, at(n)).run();
  await entry("p", "message", "hi", 1);
  await change("manager: retry: flaky", 2);
  await change("job started", 2);
  await entry("p", "log", "done", 3, 1);
  await entry("hub-fixes", "log", "manager: note: x", 4);
  await entry("hub-fixes", "log", "other", 4);
  await entry("gone", "message", "no such board", 4);

  await applyD1Migrations(db, all);
  await change("manager: note: later", 5);
  await change("doc updated", 5);
  await entry("hub-fixes", "message", "new", 6);

  const { results } = await db.prepare("SELECT lane, board_id, at, source, job_id FROM pm_log ORDER BY seq").all();
  expect(results).toEqual([
    { lane: "work", board_id: "p", at: at(1), source: "message", job_id: null },
    { lane: "work", board_id: "p", at: at(2), source: "action", job_id: "j1" },
    { lane: "work", board_id: "p", at: at(3), source: "reply", job_id: null },
    { lane: "hub", board_id: "hub-fixes", at: at(4), source: "action", job_id: null },
    { lane: "work", board_id: "p", at: at(5), source: "action", job_id: "j1" },
    { lane: "hub", board_id: "hub-fixes", at: at(6), source: "message", job_id: null },
  ]);
});
