import { describe, expect, it } from "vitest";
import contract from "../docs/contract.md?raw";
import type { AdminHealth, AdminUsage, AgentRun, FeedHealth, HeartbeatMetrics, RunRole } from "../packages/client/src/types";

describe("contract v3.41 (telemetry)", () => {
  it("documents agent, metrics, feed health, workflow_run, usage_daily and both admin routes", () => {
    const at = contract.indexOf("### v3.41 Telemetry");
    expect(at).toBeGreaterThan(contract.indexOf("### v3.40"));
    const v341 = contract.slice(at);
    for (const s of ["`agent`", "`qa`", "`planner`", "`scribe`", "`auditor`", "`qol`", "0026", "`metrics`", "`units`", "`timers`", "5-minute",
      "POST /feeds/health", "workflow_run", "usage_daily", "365", "GET /admin/usage", "GET /admin/health", "forbidden", "cron_last_run"])
      expect(v341, s).toContain(s);
    expect(contract).toMatch(/\| .*GET \/admin\/usage.* \| v3\.41 \|/);
  });

  it("client types carry the new roles and shapes", () => {
    const role: RunRole = "auditor";
    const agent: AgentRun["agent"] = null;
    const m: HeartbeatMetrics = { cpu_pct: 1 };
    const f: Pick<FeedHealth, "feed"> = { feed: "scholarships" };
    const u: Pick<AdminUsage, "by" | "range"> = { by: "agent", range: "1y" };
    const h: Pick<AdminHealth, "cron"> = { cron: { last_run_at: null } };
    expect([role, agent, m, f, u, h]).toHaveLength(6);
  });
});
