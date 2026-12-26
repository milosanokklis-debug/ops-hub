import { applyD1Migrations, env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";

const all = env.TEST_MIGRATIONS;
const db = env.MIG_DB;
const CREATED = "2026-11-30T10:00:00.000Z";
const AT = "2026-12-01T10:00:00.000Z";
const LATER = "2026-12-02T10:00:00.000Z";

const job = (id: string, lane: string, key: string, extra: { project?: string; auditor?: string; board?: string; priority?: number } = {}) => db.prepare(
  `INSERT INTO jobs (id, lane, repo, path, title, prompt, idempotency_key, state, attempts, created_at, updated_at, flow, project_id, auditor, standing_board, priority)
   VALUES (?1, ?2, 'o/r', '.', 't', 'p', ?3, 'ready', 0, ?9, ?4, 'v3', ?5, ?6, ?7, ?8)`,
).bind(id, lane, key, AT, extra.project ?? null, extra.auditor ?? null, extra.board ?? null, extra.priority ?? 2, CREATED).run();
const since = (id: string) => db.prepare("SELECT state_since FROM jobs WHERE id = ?").bind(id).first<string | null>("state_since");

describe("migration 0070 (boards)", () => {
  beforeAll(async () => {
    await applyD1Migrations(db, all.filter((m) => m.name < "0070"));
    await db.prepare(
      "INSERT INTO projects (id, lane, title, proposal, repos, idempotency_key, created_by, created_at, updated_at) VALUES ('p', 'hub', 't', 'p', '[]', 'k-p', 'person:x', ?1, ?1)",
    ).bind(AT).run();
    await db.prepare(
      "INSERT INTO findings (id, auditor, target, kind, fingerprint, summary, created_by, created_at, updated_at) VALUES ('f1', 'hub-improver', 't', 'k', 'f1', 's', 'x', ?1, ?1)",
    ).bind(AT).run();
    await job("project", "hub", "k0", { project: "p" });
    await job("work", "work", "k1");
    await job("hub", "hub", "k2");
    await job("fault", "hub", "kit-fault:abc:1");
    await job("check", "hub", "check-fix:c1:x");
    await job("audit", "hub", "audit:1", { auditor: "hub-audit" });
    await job("improvement", "hub", "finding:f1:fix:1");
    await job("placed", "hub", "check-fix:c2:x", { board: "general-hub", priority: 0 });
    await applyD1Migrations(db, all);
  });

  it("test_59ee94b5_migration: a loose job without a board gets the one 0069's rule gives; placed and project jobs stay", async () => {
    const { results } = await db.prepare("SELECT id, priority, standing_board, updated_at FROM jobs").all<{ id: string; priority: number; standing_board: string | null; updated_at: string }>();
    expect(Object.fromEntries(results.map((r) => [r.id, [r.priority, r.standing_board]]))).toEqual({
      project: [2, null],
      work: [2, "general-work"],
      hub: [2, "general-hub"],
      fault: [0, "hub-fixes"],
      check: [1, "hub-fixes"],
      audit: [3, "agent-improvement"],
      improvement: [3, "agent-improvement"],
      placed: [0, "general-hub"],
    });
    expect(new Set(results.map((r) => r.updated_at))).toEqual(new Set([AT]));
  });

  it("test_59ee94b5_migration: a state change sets state_since; a title-only or same-state update leaves it", async () => {
    expect(await since("work")).toBe(AT);
    await db.prepare("UPDATE jobs SET title = 'new', updated_at = ? WHERE id = 'work'").bind(LATER).run();
    await db.prepare("UPDATE jobs SET state = 'ready', updated_at = ? WHERE id = 'work'").bind(LATER).run();
    expect(await since("work")).toBe(AT);
    await db.prepare("UPDATE jobs SET state = 'claimed', updated_at = ? WHERE id = 'work'").bind(LATER).run();
    expect(await since("work")).toBe(LATER);
    expect(await since("hub")).toBe(AT);
  });
});
