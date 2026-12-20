import { describe, expect, it } from "vitest";
import contract from "../docs/contract.md?raw";

describe("contract v3.53 (kit faults)", () => {
  it("documents POST /kit-faults, its lane rules, the dedupe, the rate limit and migration 0033", () => {
    const at = contract.indexOf("## Contract v3.53: kit faults");
    expect(at).toBeGreaterThan(contract.indexOf("## Contract v3.52"));
    const v353 = contract.slice(at);
    for (const s of ["POST /kit-faults", "qualifying", "sighting", "not_hub_repo", "wrong_lane", "forbidden", "rate_limited", "429", "Retry-After", "0033", "kit_faults"])
      expect(v353, s).toContain(s);
    expect(contract).toMatch(/\| POST \/kit-faults .* \| v3\.53 \|/);
    expect(v353.slice(0, v353.indexOf("## Contract v3.54"))).toMatch(/evidence and `fix_wanted` sit in `<<<data:/);
  });
});
