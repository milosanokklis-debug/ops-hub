import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { auditorsLoop } from "../src/loops/auditors";
import { AUDIT_REPOS } from "../src/routes/auditors";
import { countRows, deviceCall, makeDevice } from "./helpers";

const T = Date.parse("2026-12-01T10:00:00.000Z");
const db = env.DB;
const auditJobs = (key = "agent-audit") => countRows("jobs", "auditor = ?", key);
const setAuditor = (key: string, sets: string) => db.prepare(`UPDATE improvement_agents SET ${sets} WHERE key = ?`).bind(key).run();

describe("auditor scheduler (v3.42)", () => {
  beforeEach(async () => {
    await db.batch([
      db.prepare("DELETE FROM jobs WHERE auditor IS NOT NULL"),
      db.prepare("DELETE FROM kv WHERE key = 'auditors_kill_switch'"),
      db.prepare("UPDATE improvement_agents SET enabled = 0, next_run_at = NULL, last_run_at = NULL, selftest_state = NULL, cadence = CASE key WHEN 'lane-sweep' THEN 'daily' ELSE 'weekly' END"),
    ]);
    await setAuditor("agent-audit", `enabled = 1, next_run_at = '${new Date(T - 60_000).toISOString()}'`);
  });

  it("opens exactly one approved auto-drive hub-lane audit job when due, and advances next_run_at", async () => {
    await auditorsLoop(db, T);
    await auditorsLoop(db, T + 60_000);
    expect(await auditJobs()).toBe(1);
    const j = await db.prepare("SELECT * FROM jobs WHERE auditor = 'agent-audit'").first<Record<string, unknown>>();
    expect(j).toMatchObject({
      lane: "hub", state: "approved", drive: "auto", flow: "v3", agent: "agent-audit", tier: "opus", mode: "light", path: ".",
      repo: "milosanokklis-debug/ops-controller", related_repos: "[]", created_by: "service:hub",
      idempotency_key: `audit:agent-audit:${new Date(T - 60_000).toISOString()}`,
    });
    expect(j!.handoff).toContain("Audit cycle: agent-audit");
    expect(await countRows("events", "subject_id = ? AND type = 'job.created'", j!.id)).toBe(1);
    expect(await db.prepare("SELECT last_run_at, next_run_at FROM improvement_agents WHERE key = 'agent-audit'").first())
      .toEqual({ last_run_at: new Date(T).toISOString(), next_run_at: new Date(T + 7 * 86_400_000).toISOString() });
  });

  it("keeps scheduling the other auditors when one cannot open its job, and logs it", async () => {
    const saved = AUDIT_REPOS["agent-audit"];
    AUDIT_REPOS["agent-audit"] = ["someone/not-a-hub-repo"];
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await setAuditor("hub-audit", `enabled = 1, next_run_at = '${new Date(T).toISOString()}'`);
      await expect(auditorsLoop(db, T)).resolves.toBe(true);
      expect(await auditJobs("agent-audit")).toBe(0);
      expect(await auditJobs("hub-audit")).toBe(1);
      expect(err).toHaveBeenCalledWith(expect.stringContaining("agent-audit"), expect.anything());
    } finally {
      AUDIT_REPOS["agent-audit"] = saved;
      err.mockRestore();
    }
  });

  it("gives hub-audit ops-controller with ops-hub related", async () => {
    await setAuditor("agent-audit", "enabled = 0");
    await setAuditor("hub-audit", `enabled = 1, next_run_at = '${new Date(T).toISOString()}'`);
    await auditorsLoop(db, T);
    expect(await db.prepare("SELECT repo, related_repos FROM jobs WHERE auditor = 'hub-audit'").first())
      .toEqual({ repo: "milosanokklis-debug/ops-controller", related_repos: JSON.stringify(["milosanokklis-debug/ops-hub"]) });
  });

  it("creates none when disabled, kill switch on, self-test failed, not yet due, or a job is still running", async () => {
    const cases: [string, () => Promise<unknown>][] = [
      ["disabled", () => setAuditor("agent-audit", "enabled = 0")],
      ["kill switch", () => db.prepare("INSERT INTO kv (key, value) VALUES ('auditors_kill_switch', '1')").run()],
      ["self-test failed", () => setAuditor("agent-audit", "selftest_state = 'failed'")],
      ["not due", () => setAuditor("agent-audit", `next_run_at = '${new Date(T + 60_000).toISOString()}'`)],
    ];
    for (const [name, arrange] of cases) {
      await setAuditor("agent-audit", `enabled = 1, selftest_state = NULL, next_run_at = '${new Date(T - 60_000).toISOString()}'`);
      await db.prepare("DELETE FROM kv WHERE key = 'auditors_kill_switch'").run();
      await arrange();
      await auditorsLoop(db, T);
      expect(await auditJobs(), name).toBe(0);
    }
    await db.prepare("DELETE FROM kv WHERE key = 'auditors_kill_switch'").run();
    await setAuditor("agent-audit", `enabled = 1, selftest_state = 'passed', next_run_at = '${new Date(T - 60_000).toISOString()}'`);
    await auditorsLoop(db, T);
    expect(await auditJobs()).toBe(1);
    await db.prepare("UPDATE jobs SET state = 'building' WHERE auditor = 'agent-audit'").run();
    await setAuditor("agent-audit", `next_run_at = '${new Date(T).toISOString()}'`);
    await auditorsLoop(db, T + 60_000);
    expect(await auditJobs(), "running").toBe(1);
    await db.prepare("UPDATE jobs SET state = 'done' WHERE auditor = 'agent-audit'").run();
    await auditorsLoop(db, T + 120_000);
    expect(await auditJobs(), "after done").toBe(2);
  });

  it("lets only the audit claim stage of a hub device take an audit job, into building", async () => {
    await auditorsLoop(db, T);
    const hub = await makeDevice("hub");
    expect((await deviceCall(hub, "POST", "/queue/claim", { stage: "approved" })).status).toBe(204);
    expect((await deviceCall(await makeDevice("personal"), "POST", "/queue/claim", { stage: "audit" })).status).toBe(204);
    const r = await deviceCall(hub, "POST", "/queue/claim", { stage: "audit" });
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ state: "building", auditor: "agent-audit", agent: "agent-audit", drive: "auto" });
    expect((await deviceCall(hub, "POST", "/queue/claim", { stage: "audit" })).status).toBe(204);
  });
});
