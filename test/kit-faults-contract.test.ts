import { describe, expect, it } from "vitest";
import contract from "../docs/contract.md?raw";

describe("contract v3.51 (kit faults)", () => {
  it("documents POST /kit-faults, its lane rules, the dedupe, the rate limit and migration 0033", () => {
    const at = contract.indexOf("## Contract v3.51: kit faults");
    expect(at).toBeGreaterThan(contract.indexOf("## Contract v3.50"));
    const v351 = contract.slice(at);
    for (const s of ["POST /kit-faults", "qualifying", "sighting", "not_hub_repo", "wrong_lane", "forbidden", "rate_limited", "429", "Retry-After", "0033", "kit_faults"])
      expect(v351, s).toContain(s);
    expect(contract).toMatch(/\| POST \/kit-faults .* \| v3\.51 \|/);
  });
});
