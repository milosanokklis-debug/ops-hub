import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { personCall } from "./helpers";

const db = env.DB;
const SCHEDULE = "SELECT enabled, cadence, next_run_at, last_run_at, current_target FROM improvement_agents WHERE key = ?";
const setAuditor = (key: string, sets: string) => db.prepare(`UPDATE improvement_agents SET ${sets} WHERE key = ?`).bind(key).run();

describe("auditor test run (v3.48)", () => {
  beforeEach(async () => {
    await db.batch([
      db.prepare("DELETE FROM jobs WHERE auditor IS NOT NULL"),
      db.prepare("DELETE FROM kv WHERE key = 'auditors_kill_switch'"),
      db.prepare("UPDATE improvement_agents SET enabled = 0, next_run_at = NULL, last_run_at = NULL, current_target = NULL, selftest_state = NULL"),
    ]);
  });

  it("opens one test-marked audit job for a disabled auditor and leaves its schedule unchanged", async () => {
    await setAuditor("agent-audit", "selftest_state = 'passed', cadence = 'daily', last_run_at = '2026-12-01T10:00:00.000Z', next_run_at = '2026-12-02T10:00:00.000Z'");
    const before = await db.prepare(SCHEDULE).bind("agent-audit").first();

    const r = await personCall("POST", "/admin/auditors/agent-audit/test", { target: "ops-builder" });

    expect(r.status).toBe(201);
    const job = (await r.json()) as Record<string, unknown>;
    expect(job).toMatchObject({
      auditor: "agent-audit", test_target: "ops-builder", title: "Audit test: agent-audit on ops-builder", state: "approved",
      lane: "hub", drive: "auto", agent: "agent-audit", tier: "opus", mode: "light", repo: "milosanokklis-debug/ops-controller",
    });
    const row = await db.prepare("SELECT idempotency_key, test_target FROM jobs WHERE id = ?").bind(job.id).first<{ idempotency_key: string; test_target: string }>();
    expect(row!.test_target).toBe("ops-builder");
    expect(row!.idempotency_key).toMatch(/^audit-test:agent-audit:[0-9a-f-]{36}$/);
    expect(await db.prepare(SCHEDULE).bind("agent-audit").first()).toEqual(before);
  });
});
