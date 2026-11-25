import { describe, expect, it } from "vitest";
import contract from "../docs/contract.md?raw";

describe("Shared contract v2 document", () => {
  it("hub-loops AC-1.1 lists the v1 routes and every v2 addition and rule", () => {
    for (const v1 of ["POST /tasks/upsert", "GET /tasks", "PATCH /tasks/:id", "POST /jobs", "GET /jobs", "POST /queue/claim", "POST /queue/:id/renew", "POST /queue/:id/ask",
      "POST /questions/:id/answer", "POST /queue/:id/report", "POST /queue/:id/complete", "POST /heartbeat", "POST /devices", "GET /devices", "GET /events", "GET /health"])
      expect(contract, v1).toContain(`| ${v1} |`);
    for (const v2 of ["POST /tasks/:id/progress", "GET /quick/today", "GET /quick/next", "GET /quick/due", "GET /intake", "POST /push/register", "GET /settings", "PUT /settings",
      "PUT /usage", "PUT /schedule", "GET /schedule", "POST /proposals", "POST /proposals/:id/decide", "GET /notifications", "POST /p/a/:token", "POST /p/github"])
      expect(contract, v2).toContain(`| ${v2} |`);
    expect(contract).toContain("POST /p/mcp");
    for (const rule of ["### v2.1 Upsert status rule", "### v2.3 Replan requests", "type=replan.requested", "### v2.5 Intake age", "### v2.7 Push delivery", "items_truncated", "### v2.8 Signed one-tap links"])
      expect(contract, rule).toContain(rule);
  });
});
