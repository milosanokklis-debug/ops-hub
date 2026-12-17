import { describe, expect, it } from "vitest";
import contract from "../docs/contract.md?raw";
import type { Auditor, AuditorKey, AuditorsResponse, ClaimStage, Command, CommandKind, Finding, FindingsResponse, FixRequest, Job, SweepReport, SweepStats } from "../packages/client/src/types";

describe("contract v3.42 (auditors)", () => {
  it("documents every auditor route, the claim stage, the sweep command and the after-fix rules", () => {
    const at = contract.indexOf("### v3.42 Auditors");
    expect(at).toBeGreaterThan(contract.indexOf("### v3.41 Telemetry"));
    const v342 = contract.slice(at);
    for (const s of ["GET /admin/auditors", "PATCH /admin/auditors", "PATCH /admin/auditors/:key", "POST /admin/auditors/:key/selftest",
      "POST /admin/findings", "GET /admin/findings", "POST /admin/findings/:id/notes", "POST /admin/target-notes", "POST /admin/findings/:id/fix",
      "POST /admin/sweeps", "GET /admin/sweeps", "`duplicate`", "`dry_run`", "`audit`", "`sweep`", "`improved`", "`no_change`", "`worse`",
      "0027", "`auditors_kill_switch`", "`jobs.auditor`", "insufficient_runs", "`not_hub_repo`", "`forbidden`", "disk_free_gb", "swap_pct"])
      expect(v342, s).toContain(s);
    expect(contract).toMatch(/\| .*\/admin\/auditors.* \| v3\.42 \|/);
  });

  it("client types carry the auditor shapes", () => {
    const kind: CommandKind = "sweep";
    const stage: ClaimStage = "audit";
    const auditor: Job["auditor"] = "agent-audit";
    const a: Pick<Auditor, "key" | "cadence"> = { key: "lane-sweep", cadence: "daily" };
    const l: Pick<AuditorsResponse, "kill_switch"> = { kill_switch: false };
    const f: Pick<Finding, "after_fix" | "metric"> = { after_fix: "no_change", metric: { name: "failure_rate", repo: "o/r" } };
    const fl: Pick<FindingsResponse, "target_notes"> = { target_notes: [] };
    const fx: FixRequest = { repo: "o/r", title: "t", prompt: "p", handoff: "h", agent: "ops-builder", tier: "opus", dry_run: true };
    const s: Pick<SweepReport, "dry_run"> = { dry_run: true };
    expect([kind, stage, auditor, a, l, f, fl, fx, s]).toHaveLength(9);
  });
});

describe("contract v3.54 (auditor refusals)", () => {
  it("documents the run_now refusal reasons, last_skip_reason and migration 0034", () => {
    const at = contract.indexOf("## Contract v3.54: auditor refusals");
    expect(at).toBeGreaterThan(contract.indexOf("## Contract v3.53"));
    const v354 = contract.slice(at);
    for (const s of ["PATCH /admin/auditors/:key", "run_now", "bad_state", "`kill_switch`", "`disabled`", "`selftest_failed`", "`job_open`",
      "POST /commands", "last_skip_reason", "last_skip_at", "0034"])
      expect(v354, s).toContain(s);
    expect(contract).toMatch(/\| PATCH \/admin\/auditors\/:key.* \| v3\.54 \|/);
    const a: Pick<Auditor, "last_skip_reason" | "last_skip_at"> = { last_skip_reason: "job_open", last_skip_at: null };
    expect(a.last_skip_reason).toBe("job_open");
  });
});

describe("contract v3.56 (lane-sweep reasons, back-off and stats)", () => {
  it("documents reason, trigger, the early back-off, stats.sweep and migration 0037", () => {
    const at = contract.indexOf("## Contract v3.56: lane-sweep reasons, back-off and stats");
    expect(at).toBeGreaterThan(contract.indexOf("## Contract v3.55"));
    const v356 = contract.slice(at);
    for (const s of ["`reason`", "`trigger`", "`scheduled`", "`early`", "`manual`", "Back-off", "freed_count", "swap_after", "10 points", "5 GB",
      "stats.sweep", "period_days", "GET /admin/auditors", "POST /admin/sweeps", "POST /commands", "0037"])
      expect(v356, s).toContain(s);
    expect(contract).toMatch(/\| .*\/admin\/sweeps.* \| v3\.56 \|/);
  });

  it("client types carry reason, trigger and stats.sweep", () => {
    const r: Command["reason"] = "early";
    const t: SweepReport["trigger"] = "scheduled";
    const st: Pick<SweepStats, "runs" | "period_days"> = { runs: 1, period_days: 7 };
    const a: Auditor["stats"]["sweep"] = null;
    expect([r, t, st, a]).toHaveLength(4);
  });
});

describe("contract v3.60 (agent-improver)", () => {
  it("documents the agent-improver auditor, its repo, the enhance kind and migration 0040", () => {
    const at = contract.indexOf("## Contract v3.60: agent-improver");
    expect(at).toBeGreaterThan(contract.indexOf("## Contract v3.59"));
    const v360 = contract.slice(at);
    for (const s of ["`agent-improver`", "weekly", "milosanokklis-debug/ops-controller", "`enhance`", "0040", "GET /admin/auditors"])
      expect(v360, s).toContain(s);
    expect(contract).toMatch(/\| .*\/admin\/auditors.* \| v3\.60 \|/);
    const k: AuditorKey = "agent-improver";
    expect(k).toBe("agent-improver");
  });
});

describe("contract v3.61 (fix jobs that wait for the owner)", () => {
  it("documents approval owner on the fix route and types it", () => {
    const at = contract.indexOf("## Contract v3.61: fix jobs for owner approval");
    expect(at).toBeGreaterThan(contract.indexOf("## Contract v3.60"));
    const v361 = contract.slice(at);
    for (const s of ['`approval: "owner"`', "`awaiting_approval`", "`plan`", "422", "rejects or cancels"]) expect(v361, s).toContain(s);
    expect(contract).toMatch(/\| POST \/admin\/findings\/:id\/fix \| .* \| v3\.61 \|/);
    const f: FixRequest = { repo: "r", title: "t", prompt: "p", handoff: "h", agent: "ops-builder", tier: "opus", approval: "owner" };
    expect(f.approval).toBe("owner");
  });
});

describe("contract v3.65 (console test runs, hub-improver)", () => {
  it("documents console owner turns of any lane, targets/all, hub-improver and POST /queue/:id/project", () => {
    const at = contract.indexOf("## Contract v3.65: lane consoles start auditor test runs; hub-improver");
    expect(at).toBeGreaterThan(contract.indexOf("## Contract v3.64"));
    const v365 = contract.slice(at);
    for (const s of ["console owner turn, any lane", "`console:<lane>`", "`targets`", "`all: true`", "`*`", "test_target", "403 `forbidden`",
      "`hub-improver`", "monthly", "milosanokklis-debug/ops-controller", "milosanokklis-debug/ops-hub", "0044", "GET /admin/auditors",
      "POST /queue/:id/project", "`hub-improver:<job id>`", "not_hub_repo", "`proposeProject`", "0.25.0", "reads per day", "PATCH /admin/auditors"])
      expect(v365, s).toContain(s);
    expect(contract).toMatch(/\| .*\/admin\/auditors\/:key\/test.* \| v3\.65 \|/);
    expect(contract).toMatch(/\| POST \/queue\/:id\/project \| .* \| v3\.65 \|/);
    expect(contract).toMatch(/\| POST \/admin\/auditors\/:key\/test \| console, owner turn \|/);
    const k: AuditorKey = "hub-improver";
    expect(k).toBe("hub-improver");
  });
});
