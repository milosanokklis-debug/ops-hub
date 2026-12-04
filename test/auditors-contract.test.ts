import { describe, expect, it } from "vitest";
import contract from "../docs/contract.md?raw";
import type { Auditor, AuditorsResponse, ClaimStage, CommandKind, Finding, FindingsResponse, FixRequest, Job, SweepReport } from "../packages/client/src/types";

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
