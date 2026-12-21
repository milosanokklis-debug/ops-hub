import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { auditorsLoop } from "../src/loops/auditors";
import { AUDIT_REPOS } from "../src/routes/auditors";
import { countRows, deviceCall, makeDevice, personCall, type TestDevice } from "./helpers";

const T = Date.parse("2026-12-01T10:00:00.000Z");
const db = env.DB;
const auditJobs = (key = "agent-audit") => countRows("jobs", "auditor = ?", key);
const setAuditor = (key: string, sets: string) => db.prepare(`UPDATE improvement_agents SET ${sets} WHERE key = ?`).bind(key).run();

describe("auditor scheduler (v3.42)", () => {
  beforeEach(async () => {
    await db.batch([
      db.prepare("DELETE FROM jobs WHERE auditor IS NOT NULL"),
      db.prepare("DELETE FROM kv WHERE key = 'auditors_kill_switch'"),
      db.prepare("UPDATE improvement_agents SET enabled = 0, next_run_at = NULL, last_run_at = NULL, selftest_state = NULL, last_skip_reason = NULL, last_skip_at = NULL, cadence = CASE key WHEN 'lane-sweep' THEN 'daily' ELSE 'weekly' END"),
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

  it("AC-3b clears a stored current_target once the auditor has no open job, and keeps it while one is open", async () => {
    const job = (id: string, state: string, note: string | null = null) => db.prepare(`INSERT INTO jobs (id, lane, repo, path, title, prompt, idempotency_key, state, note, created_at, updated_at, flow, auditor)
      VALUES (?1, 'hub', 'milosanokklis-debug/ops-controller', '.', 't', 'p', ?1, ?2, ?3, '2026-12-01T10:00:00.000Z', '2026-12-01T10:00:00.000Z', 'v3', ?4)`).bind(id, state, note, id.split(":")[0]).run();
    await job("agent-improver:done", "done");
    await job("agent-improver:cancelled", "failed", "cancelled by owner");
    await job("hub-audit:open", "building");
    await db.prepare("UPDATE improvement_agents SET current_target = 'x' WHERE key IN ('agent-improver', 'hub-audit')").run();
    await auditorsLoop(db, T);
    const { results } = await db.prepare("SELECT key, current_target FROM improvement_agents WHERE key IN ('agent-improver', 'hub-audit') ORDER BY key").all();
    expect(results).toEqual([{ key: "agent-improver", current_target: null }, { key: "hub-audit", current_target: "x" }]);
    await db.prepare("UPDATE improvement_agents SET current_target = NULL").run();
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

  it("gives agent-improver one audit job on ops-controller with no related repos, and accepts its enhance findings", async () => {
    await setAuditor("agent-audit", "enabled = 0");
    await setAuditor("agent-improver", `enabled = 1, next_run_at = '${new Date(T).toISOString()}'`);
    await auditorsLoop(db, T);
    await auditorsLoop(db, T + 60_000);
    expect(await auditJobs("agent-improver")).toBe(1);
    expect(await db.prepare("SELECT repo, related_repos, agent FROM jobs WHERE auditor = 'agent-improver'").first())
      .toEqual({ repo: "milosanokklis-debug/ops-controller", related_repos: "[]", agent: "agent-improver" });
    const r = await personCall("POST", "/admin/findings", {
      auditor: "agent-improver", target: "agents/ops-builder.md", kind: "enhance", fingerprint: "agent-improver:ops-builder:enhance", summary: "add a recency rule",
      proof: [{ kind: "ref", ref: "agents/ops-builder.md:40-44", excerpt: "no recency rule" }],
    });
    expect(r.status).toBe(201);
    expect(await r.json()).toMatchObject({ auditor: "agent-improver", kind: "enhance" });
  });

  it("gives hub-improver one audit job on ops-controller with ops-hub related, and leaves agent-improver on ops-controller only", async () => {
    await setAuditor("agent-audit", "enabled = 0");
    await setAuditor("hub-improver", `enabled = 1, next_run_at = '${new Date(T).toISOString()}'`);
    await auditorsLoop(db, T);
    await auditorsLoop(db, T + 60_000);
    expect(await auditJobs("hub-improver")).toBe(1);
    expect(await db.prepare("SELECT lane, repo, related_repos, agent FROM jobs WHERE auditor = 'hub-improver'").first())
      .toEqual({ lane: "hub", repo: "milosanokklis-debug/ops-controller", related_repos: JSON.stringify(["milosanokklis-debug/ops-hub"]), agent: "hub-improver" });
    expect(AUDIT_REPOS["agent-improver"]).toEqual(["milosanokklis-debug/ops-controller"]);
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

  const skip = async (key = "agent-audit") => {
    const l = (await (await personCall("GET", "/admin/auditors")).json()) as { auditors: { key: string; last_skip_reason: string | null; last_skip_at: string | null }[] };
    const a = l.auditors.find((x) => x.key === key)!;
    return { reason: a.last_skip_reason, at: a.last_skip_at };
  };
  const openJob = () => db.prepare(`INSERT INTO jobs (id, lane, repo, path, title, prompt, idempotency_key, state, created_at, updated_at, flow, auditor)
    VALUES ('busy', 'hub', 'milosanokklis-debug/ops-hub', '.', 't', 'p', 'busy', 'building', '2026-12-01T10:00:00.000Z', '2026-12-01T10:00:00.000Z', 'v3', 'agent-audit')`).run();

  it("records why a due auditor was skipped (kill_switch, selftest_failed, job_open), writing only when the reason changes", async () => {
    const cases: [string, () => Promise<unknown>][] = [
      ["kill_switch", () => db.prepare("INSERT INTO kv (key, value) VALUES ('auditors_kill_switch', '1')").run()],
      ["selftest_failed", () => setAuditor("agent-audit", "selftest_state = 'failed'")],
      ["job_open", openJob],
    ];
    for (const [reason, arrange] of cases) {
      await db.batch([db.prepare("DELETE FROM kv WHERE key = 'auditors_kill_switch'"), db.prepare("DELETE FROM jobs WHERE auditor IS NOT NULL")]);
      await setAuditor("agent-audit", "selftest_state = NULL");
      await arrange();
      await auditorsLoop(db, T);
      expect(await skip(), reason).toEqual({ reason, at: new Date(T).toISOString() });
      await auditorsLoop(db, T + 60_000);
      expect(await skip(), `${reason} again`).toEqual({ reason, at: new Date(T).toISOString() });
    }
    expect(await countRows("jobs", "auditor = 'agent-audit' AND id != 'busy'")).toBe(0);
  });

  it("records nothing for a disabled or not-yet-due auditor", async () => {
    await setAuditor("agent-audit", "selftest_state = 'failed'");
    await setAuditor("hub-audit", `enabled = 0, selftest_state = 'failed', next_run_at = '${new Date(T - 60_000).toISOString()}'`);
    await setAuditor("agent-audit", `next_run_at = '${new Date(T + 60_000).toISOString()}'`);
    await auditorsLoop(db, T);
    expect(await skip("hub-audit")).toEqual({ reason: null, at: null });
    expect(await skip()).toEqual({ reason: null, at: null });
  });

  it("clears the reason when run_now is accepted, and the ready auditor gets its job on the next tick", async () => {
    await setAuditor("agent-audit", "selftest_state = 'failed'");
    await auditorsLoop(db, T);
    expect((await skip()).reason).toBe("selftest_failed");
    await setAuditor("agent-audit", `selftest_state = 'passed', next_run_at = '${new Date(Date.now() + 86_400_000).toISOString()}'`);
    expect((await personCall("PATCH", "/admin/auditors/agent-audit", { run_now: true })).status).toBe(200);
    expect(await skip()).toEqual({ reason: null, at: null });
    await auditorsLoop(db, Date.now() + 1000);
    expect(await auditJobs()).toBe(1);
  });

  it("clears the reason when a skipped auditor runs", async () => {
    await setAuditor("agent-audit", "selftest_state = 'failed'");
    await auditorsLoop(db, T);
    await setAuditor("agent-audit", "selftest_state = 'passed'");
    await auditorsLoop(db, T + 60_000);
    expect(await auditJobs()).toBe(1);
    expect(await skip()).toEqual({ reason: null, at: null });
  });

  describe("early lane-sweep back-off", () => {
    const H = 3600_000;
    const sweepsOf = (d: TestDevice) => countRows("commands", "device_id = ? AND kind = 'sweep'", d.id);
    const beat = (d: TestDevice, at: number, disk: number, swap: number) =>
      db.prepare("INSERT INTO heartbeats (device_id, at, running_jobs, disk_free_gb, swap_pct) VALUES (?, ?, '[]', ?, ?)").bind(d.id, new Date(at).toISOString(), disk, swap).run();
    /** A finished early sweep sent at `at` and its report. */
    const early = async (d: TestDevice, at: number, freed: number, swapAfter: number) => {
      const id = crypto.randomUUID();
      await db.batch([
        db.prepare("INSERT INTO commands (id, kind, device_id, state, created_at, created_by, reason) VALUES (?, 'sweep', ?, 'done', ?, 'service:hub', 'early')").bind(id, d.id, new Date(at).toISOString()),
        db.prepare("INSERT INTO sweeps (device_id, command_id, dry_run, freed_count, swap_before, swap_after, created_at, trigger) VALUES (?, ?, 0, ?, ?, ?, ?, 'early')")
          .bind(d.id, id, freed, swapAfter, swapAfter, new Date(at + 60_000).toISOString()),
      ]);
    };

    beforeEach(async () => {
      await db.batch([db.prepare("DELETE FROM commands"), db.prepare("DELETE FROM heartbeats"), db.prepare("DELETE FROM sweeps")]);
      await setAuditor("agent-audit", "enabled = 0");
      await setAuditor("lane-sweep", `enabled = 1, cadence = 'daily', next_run_at = '${new Date(T + 365 * 86_400_000).toISOString()}'`);
    });

    it("sends no new early sweep within the cadence after one that freed nothing, on the same pressure", async () => {
      const d = await makeDevice("work");
      await early(d, T - 2 * H, 0, 78);
      await beat(d, T - 60_000, 100, 78);
      await auditorsLoop(db, T);
      expect(await sweepsOf(d)).toBe(1);
      await beat(d, T + 5 * H, 100, 87);
      await auditorsLoop(db, T + 5 * H + 60_000);
      expect(await sweepsOf(d)).toBe(1);
    });

    it("sends one when swap rose 10 points or more", async () => {
      const d = await makeDevice("work");
      await early(d, T - 2 * H, 0, 78);
      await beat(d, T - 60_000, 100, 90);
      await auditorsLoop(db, T);
      expect(await sweepsOf(d)).toBe(2);
      expect(await db.prepare("SELECT reason FROM commands WHERE device_id = ? AND state = 'pending'").bind(d.id).first()).toEqual({ reason: "early" });
    });

    it("sends one when disk falls below 5 GB", async () => {
      const d = await makeDevice("work");
      await early(d, T - 2 * H, 0, 78);
      await beat(d, T - 60_000, 4, 78);
      await auditorsLoop(db, T);
      expect(await sweepsOf(d)).toBe(2);
    });

    it("sends one once the saved cadence has elapsed", async () => {
      const d = await makeDevice("work");
      await early(d, T - 25 * H, 0, 78);
      await beat(d, T - 60_000, 100, 78);
      await auditorsLoop(db, T);
      expect(await sweepsOf(d)).toBe(2);
    });

    it("keeps the one-hour gap after an early sweep that freed items", async () => {
      const d = await makeDevice("work");
      await early(d, T - 30 * 60_000, 4, 78);
      await beat(d, T - 60_000, 100, 78);
      await auditorsLoop(db, T);
      expect(await sweepsOf(d)).toBe(1);
      await auditorsLoop(db, T + 31 * 60_000);
      expect(await sweepsOf(d)).toBe(2);
    });
  });
});
