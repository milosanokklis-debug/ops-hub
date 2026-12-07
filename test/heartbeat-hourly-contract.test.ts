import { describe, expect, it } from "vitest";
import contract from "../docs/contract.md?raw";

describe("contract v3.54 (hourly metrics history)", () => {
  it("documents hourly metrics_history points, the rollup and migration 0034", () => {
    const at = contract.indexOf("## Contract v3.54: hourly metrics history");
    expect(at).toBeGreaterThan(contract.indexOf("## Contract v3.53"));
    const v354 = contract.slice(at);
    for (const s of ["GET /admin/health", "metrics_history", "hour start", "168", "min", "0034", "heartbeat_hourly", "15 minutes"])
      expect(v354, s).toContain(s);
    expect(contract).toMatch(/\| GET \/admin\/health .* \| v3\.54 \|/);
  });
});
