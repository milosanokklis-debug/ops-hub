import { describe, expect, it } from "vitest";
import contract from "../docs/contract.md?raw";

describe("contract v3.38 (hub lane)", () => {
  it("documents the hub lane, the hub settings, /settings/hub-repos and not_hub_repo", () => {
    const at = contract.indexOf("### v3.38 Hub lane and hub repos");
    expect(at).toBeGreaterThan(contract.indexOf("### v3.37"));
    const v338 = contract.slice(at);
    for (const s of ["`hub`", "0024", "device_answer_hub", "device_self_approve_hub", "project_usage_cap_pct_hub", "GET /settings/hub-repos",
      "PATCH /settings/hub-repos", "not_hub_repo", "POST /jobs", "POST /console/jobs", "POST /queue/:id/qualify", "POST /projects",
      "PUT /projects/:id/sections", "POST /projects/:id/jobs", "POST /console/projects", "POST /proposals"])
      expect(v338, s).toContain(s);
    expect(contract).toMatch(/\| .*\/settings\/hub-repos.* \| v3\.38 \|/);
  });
});
