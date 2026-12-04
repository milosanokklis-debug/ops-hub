import { describe, expect, it } from "vitest";
import contract from "../docs/contract.md?raw";

const section = () => {
  const start = contract.indexOf("### v3.16 Lane console");
  expect(start, "v3.16 section").toBeGreaterThan(-1);
  const rest = contract.slice(start + 10);
  const next = rest.search(/\n### /);
  return next === -1 ? rest : rest.slice(0, next);
};

describe("contract v3.16 lane console", () => {
  it("AC-1.1 lists every person and device console route as a table row", () => {
    const s = section();
    for (const r of ["GET /consoles/:lane", "GET /consoles/:lane/messages", "POST /consoles/:lane/messages", "POST /consoles/:lane/stop", "POST /consoles/:lane/reset",
      "GET /console/pending", "POST /console/claim", "POST /console/messages", "POST /console/state", "POST /console/finish", "POST /console/renew",
      "GET /console/jobs", "GET /console/jobs/:id", "POST /console/jobs", "POST /console/jobs/:id/submit", "POST /console/jobs/:id/approve",
      "POST /console/jobs/:id/reject", "POST /console/jobs/:id/cancel", "POST /console/jobs/:id/flags", "POST /console/jobs/:id/flags/:kind/clear",
      "POST /console/jobs/:id/questions/:qid/answer", "POST /console/projects", "GET /console/projects"])
      expect(s, r).toMatch(new RegExp(`^\\| ${r.replace(/[/:]/g, (m) => `\\${m}`)}(\\?[^ ]*)? \\|`, "m"));
  });

  it("AC-1.2 names the states, roles, kinds, the token header, its error and its cap", () => {
    const s = section();
    for (const w of ["idle", "queued", "running", "stopping", "error", "owner", "console", "event", "system", "text", "tool", "status", "bad_turn_token", "X-Console-Token"])
      expect(s, w).toContain(`\`${w}\``);
    expect(s).toMatch(/30 min/);
  });
});
