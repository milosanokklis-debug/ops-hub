import { describe, expect, it } from "vitest";
import contract from "../docs/contract.md?raw";

const section = () => {
  const start = contract.indexOf("### v3.25 Job drive, Qualifier chat and merge permission");
  expect(start, "v3.25 section").toBeGreaterThan(-1);
  const rest = contract.slice(start + 10);
  const next = rest.search(/\n### /);
  return next === -1 ? rest : rest.slice(0, next);
};

describe("contract v3.25", () => {
  it("AC-4.4 lists every new route as a table row", () => {
    const s = section();
    for (const r of ["POST /jobs/:id/drive", "POST /console/jobs/:id/drive", "POST /jobs/:id/allow-merge", "POST /console/jobs/:id/allow-merge",
      "GET /jobs/:id/chat", "POST /jobs/:id/chat", "POST /queue/:id/chat", "POST /queue/:id/chat/read"])
      expect(s, r).toMatch(new RegExp(`^\\| ${r.replace(/[/:]/g, (m) => `\\${m}`)}(\\?[^ ]*)? \\|`, "m"));
  });

  it("AC-4.4 the v3.2 field table names the new job fields", () => {
    const start = contract.indexOf("### v3.2 Job fields (v3)");
    const t = contract.slice(start, contract.indexOf("### v3.3 "));
    for (const f of ["drive", "merge_allowed_at", "merge_allowed_by", "chat"]) expect(t, f).toContain(`| ${f} |`);
  });

  it("AC-4 a PLAN job merges like AUTO; allow-merge is legacy", () => {
    expect(contract).not.toContain("the listener merges once `merge_allowed_at` is set");
    expect(contract).toContain("no effect on merging");
  });
});
