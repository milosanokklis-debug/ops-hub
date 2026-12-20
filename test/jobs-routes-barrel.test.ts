import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import * as jobsModule from "../src/routes/jobs";

describe("routes/jobs barrel", () => {
  it("does not re-export jobs/shared and exports only jobRoutes", () => {
    const src = readFileSync("src/routes/jobs.ts", "utf8");
    expect(src).not.toMatch(/export\s*\{[^}]*\}\s*from\s*"\.\/jobs\/shared"/);
    expect(Object.keys(jobsModule)).toEqual(["jobRoutes"]);
  });
});
