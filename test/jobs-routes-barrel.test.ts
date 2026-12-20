import src from "../src/routes/jobs.ts?raw";
import { describe, expect, it } from "vitest";
import * as jobsModule from "../src/routes/jobs";

describe("routes/jobs barrel", () => {
  it("does not re-export jobs/shared and exports only jobRoutes", () => {
    expect(src).not.toMatch(/export\s*\{[^}]*\}\s*from\s*"\.\/jobs\/shared"/);
    expect(Object.keys(jobsModule)).toEqual(["jobRoutes"]);
  });
});
