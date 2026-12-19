import { describe, expect, it } from "vitest";
import contract from "../docs/contract.md?raw";

describe("contract v3.75 (project consoles and workspaces)", () => {
  it("documents the routes, the scoping, the workspace kind and the order, with a top-table row", () => {
    const at = contract.indexOf("## Contract v3.75: project consoles and workspaces");
    expect(at).toBeGreaterThan(contract.indexOf("## Contract v3.73"));
    const s = contract.slice(at);
    for (const w of ["GET /projects/:id/console", "POST /projects/:id/console", "GET /console/project", "POST /console/project/changes", "`no_console`",
      "`wrong_project`", "`project_console`", "`not_project_console`", "`kind`", "`workspace`", "local-builder", "`no_repo`", "0049", "0.33.0", "project_id"])
      expect(s, w).toContain(w);
    expect(contract).toMatch(/\| .*GET, POST \/projects\/:id\/console.* \| v3\.75 \|/);
  });
});
