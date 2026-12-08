import { describe, expect, it } from "vitest";
import contract from "../docs/contract.md?raw";

describe("contract v3.60 (work-lane infra)", () => {
  it("documents the routes, fields and migration, with a top-table row", () => {
    const s = contract.slice(contract.indexOf("## Contract v3.60"));
    for (const w of ["PUT /jobs/:id/infra-review", "POST /jobs/:id/infra-approve", "GET /infra/grafana-usage", "`infra_estimate`", "`infra_review`", "0040", "never Grafana"])
      expect(s, w).toContain(w);
    expect(contract).toMatch(/\| .*infra-approve.* \| v3\.60 \|/);
    expect(contract).toMatch(/^\| POST \/console\/jobs\/:id\/infra-approve \|/m);
  });
});
