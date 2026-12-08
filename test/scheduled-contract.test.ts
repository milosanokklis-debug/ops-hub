import { describe, expect, it } from "vitest";
import contract from "../docs/contract.md?raw";

describe("contract v3.57 (scheduled jobs)", () => {
  it("documents the new routes, fields, rules and migration, with a top-table row", () => {
    const at = contract.indexOf("## Contract v3.57: scheduled jobs");
    expect(at).toBeGreaterThan(contract.indexOf("## Contract v3.56"));
    const s = contract.slice(at);
    for (const w of ["PATCH /jobs/:id/schedule", "PATCH /console/jobs/:id/schedule", "GET /jobs?scheduled=1", "POST /projects/:id/schedules", "GET /projects/:id/schedules",
      "PATCH /projects/:id/schedules/:sid", "DELETE /projects/:id/schedules/:sid", "/console/projects/:id/schedules", "`start_at`", "`after`", "`delay_min`",
      "`scheduled`", "`due_at`", "`trigger_failed`", "`released_at`", "`bad_time`", "`repeat`", "`not_hub_repo`", "`wrong_lane`", "sched:<schedule id>:<run>",
      "America/New_York", "0038", "`project_schedules`", "`draft`", "`qualifying`", "`approved`"])
      expect(s, w).toContain(w);
    expect(contract).toMatch(/\| .*PATCH \/jobs\/:id\/schedule.* \| v3\.57 \|/);
    expect(contract).toMatch(/^# Shared contract v3$/m);
  });

  it("lists the console schedule routes in the v3.16 console table", () => {
    for (const r of ["PATCH /console/jobs/:id/schedule", "POST /console/projects/:id/schedules", "GET /console/projects/:id/schedules",
      "PATCH /console/projects/:id/schedules/:sid", "DELETE /console/projects/:id/schedules/:sid"])
      expect(contract, r).toMatch(new RegExp(`^\\| ${r.replace(/[/:]/g, (m) => `\\${m}`)} \\|`, "m"));
  });
});
