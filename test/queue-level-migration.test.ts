import { applyD1Migrations, env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";

const all = env.TEST_MIGRATIONS;
const db = env.MIG_DB;
const NAME = all.find((m) => m.name.endsWith("_queue_level.sql"))!.name;
const CREATED = "2026-12-01T10:00:00.000Z";
const SINCE = "2026-12-05T10:00:00.000Z";

const job = (id: string, state: string, priority: number) => db.prepare(
  `INSERT INTO jobs (id, lane, repo, path, title, prompt, idempotency_key, state, attempts, created_at, updated_at, flow, priority, state_since)
   VALUES (?1, 'hub', 'o/r', '.', 't', 'p', ?1, ?2, 0, ?3, ?4, 'v3', ?5, ?4)`,
).bind(id, state, CREATED, SINCE, priority).run();

describe("migration queue_level", () => {
  beforeAll(async () => {
    await applyD1Migrations(db, all.filter((m) => m.name < NAME));
    for (const p of [0, 1, 2, 3]) await job(`approved-${p}`, "approved", p);
    await job("closed", "done", 2);
    for (const [id, actor] of [["approved-1", "person:owner@example.edu"], ["approved-2", "device:d1"], ["closed", "person:owner@example.edu"]])
      await db.prepare("INSERT INTO events (at, actor, type, subject_id, data) VALUES (?, ?, 'job.priority', ?, '{}')").bind(SINCE, actor, id).run();
    await applyD1Migrations(db, all);
  });

  it("a priority the owner changed is the owner's, on a closed job too: it can reopen", async () => {
    const { results } = await db.prepare("SELECT id FROM jobs WHERE priority_by_owner = 1 ORDER BY id").all();
    expect(results).toEqual([{ id: "approved-1" }, { id: "closed" }]);
  });

  it("existing jobs keep their priority, start with no rise and no mark, and a waiting one counts from its state's start", async () => {
    const { results } = await db.prepare("SELECT id, priority, queue_rise, queue_restarted, waiting_since, updated_at FROM jobs ORDER BY id").all();
    const row = (id: string, priority: number, waiting_since: string | null) => ({ id, priority, queue_rise: 0, queue_restarted: 0, waiting_since, updated_at: SINCE });
    expect(results).toEqual([row("approved-0", 0, SINCE), row("approved-1", 1, SINCE), row("approved-2", 2, SINCE), row("approved-3", 3, SINCE), row("closed", 2, null)]);
  });

  it("jobs_waiting is ordered by the level expression, then the restarted mark", async () => {
    const sql = await db.prepare("SELECT sql FROM sqlite_master WHERE name = 'jobs_waiting'").first<string>("sql");
    expect(sql).toContain("(lane, state, MAX(MIN(priority, 1), priority - queue_rise), queue_restarted DESC, created_at, id)");
  });
});
