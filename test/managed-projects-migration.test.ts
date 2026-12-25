import { applyD1Migrations, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";

const all = env.TEST_MIGRATIONS;
const db = env.MIG_DB;
const AT = "2026-12-01T10:00:00.000Z";

describe("migration 0069 (managed projects, priority and standing boards)", () => {
  it("places every existing job by the rule, leaves updated_at alone and keeps old projects classic", async () => {
    expect(all.map((m) => m.name)).toContain("0069_managed_projects.sql");
    await applyD1Migrations(db, all.filter((m) => m.name < "0069"));
    await db.prepare(
      "INSERT INTO projects (id, lane, title, proposal, repos, idempotency_key, created_by, created_at, updated_at) VALUES ('p-old', 'hub', 't', 'p', '[]', 'k-p', 'person:x', ?1, ?1)",
    ).bind(AT).run();
    for (const [id, auditor] of [["f-agent", "agent-improver"], ["f-hub", "hub-improver"], ["f-other", "hub-audit"]]) {
      await db.prepare(
        "INSERT INTO findings (id, auditor, target, kind, fingerprint, summary, created_by, created_at, updated_at) VALUES (?1, ?2, 't', 'k', ?1, 's', 'x', ?3, ?3)",
      ).bind(id, auditor, AT).run();
    }
    const job = (id: string, lane: string, key: string, state = "done", project: string | null = null, auditor: string | null = null) => db.prepare(
      `INSERT INTO jobs (id, lane, repo, path, title, prompt, idempotency_key, state, attempts, created_at, updated_at, flow, project_id, auditor)
       VALUES (?1, ?2, 'o/r', '.', 't', 'p', ?3, ?4, 0, ?5, ?5, 'v3', ?6, ?7)`,
    ).bind(id, lane, key, state, AT, project, auditor).run();
    await job("project", "hub", "project:p-old:plan", "approved", "p-old");
    await job("personal", "personal", "k1", "ready");
    await job("work", "work", "k2");
    await job("hub", "hub", "k3", "qualifying");
    await job("fault", "hub", "kit-fault:abc:1", "failed");
    await job("check-hub", "hub", "check-fix:c1:x");
    await job("check-work", "work", "check-fix:c2:x");
    await job("audit", "hub", "audit:hub-improver:1", "dead", null, "hub-improver");
    await job("fix-agent", "hub", "finding:f-agent:fix:1");
    await job("fix-hub", "hub", "finding:f-hub:fix:12");
    await job("fix-other", "hub", "finding:f-other:fix:1");
    await job("fix-gone", "hub", "finding:f-gone:fix:1");

    await applyD1Migrations(db, all);

    const { results } = await db.prepare("SELECT id, priority, standing_board, updated_at FROM jobs").all<{ id: string; priority: number; standing_board: string | null; updated_at: string }>();
    expect(Object.fromEntries(results.map((r) => [r.id, [r.priority, r.standing_board]]))).toEqual({
      project: [2, null],
      personal: [2, "general-personal"],
      work: [2, "general-work"],
      hub: [2, "general-hub"],
      fault: [0, "hub-fixes"],
      "check-hub": [1, "hub-fixes"],
      "check-work": [1, "general-work"],
      audit: [3, "agent-improvement"],
      "fix-agent": [3, "agent-improvement"],
      "fix-hub": [3, "agent-improvement"],
      "fix-other": [1, "hub-fixes"],
      "fix-gone": [1, "hub-fixes"],
    });
    expect(new Set(results.map((r) => r.updated_at))).toEqual(new Set([AT]));
    expect(await db.prepare("SELECT mode, goal, updated_at FROM projects WHERE id = 'p-old'").first()).toEqual({ mode: "classic", goal: null, updated_at: AT });
    expect((await db.prepare("SELECT id, lane, name FROM standing_boards ORDER BY id").all()).results).toEqual([
      { id: "agent-improvement", lane: "hub", name: "Agent improvement" },
      { id: "general-hub", lane: "hub", name: "General" },
      { id: "general-personal", lane: "personal", name: "General" },
      { id: "general-work", lane: "work", name: "General" },
      { id: "hub-fixes", lane: "hub", name: "Hub fixes" },
    ]);
    await expect(db.prepare("UPDATE jobs SET priority = 4 WHERE id = 'hub'").run()).rejects.toThrow(/CHECK/);
    await expect(db.prepare("UPDATE projects SET mode = 'other' WHERE id = 'p-old'").run()).rejects.toThrow(/CHECK/);
  });
});
