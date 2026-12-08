import { describe, expect, it } from "vitest";
import contract from "../docs/contract.md?raw";

describe("contract v3.59 (work-lane infra)", () => {
  it("documents the routes, fields and migration, with a top-table row", () => {
    const s = contract.slice(contract.indexOf("## Contract v3.59"));
    for (const w of ["PUT /jobs/:id/infra-review", "POST /jobs/:id/infra-approve", "GET /infra/grafana-usage", "`infra_estimate`", "`infra_review`", "0039", "never Grafana"])
      expect(s, w).toContain(w);
    expect(contract).toMatch(/\| .*infra-approve.* \| v3\.59 \|/);
    expect(contract).toMatch(/^\| POST \/console\/jobs\/:id\/infra-approve \|/m);
  });
});
