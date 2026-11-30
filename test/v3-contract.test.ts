import { describe, expect, it } from "vitest";
import contract from "../docs/contract.md?raw";

describe("Shared contract v3 document", () => {
  it("AC-1.1 names every v3 state, the flag kinds, the v1 mapping and the v3 routes", () => {
    expect(contract).toContain("# Shared contract v3");
    for (const s of ["draft", "qualifying", "needs_answers", "awaiting_approval", "approved", "building", "review", "done", "failed", "dead"])
      expect(contract, s).toContain(`\`${s}\``);
    for (const f of ["stalled", "question", "helpmee", "devops"]) expect(contract, f).toContain(`\`${f}\``);
    expect(contract).toContain("### v3.1 Two flows");
    expect(contract).toMatch(/\| `ready` \| `approved`/);
    for (const r of ["POST /jobs/:id/submit", "POST /jobs/:id/approve", "POST /jobs/:id/reject", "POST /queue/:id/qualify", "POST /queue/:id/progress",
      "POST /jobs/:id/flags", "POST /jobs/:id/flags/:kind/clear"])
      expect(contract, r).toContain(`| ${r} |`);
    for (const field of ["audience", "answered_by", "session_ref", "branch", "last_activity_at", "handoff", "brief", "tier", "reasoning", "decision_note", "created_by", "device_answer_personal", "device_self_approve"])
      expect(contract, field).toContain(`| ${field} |`);
    expect(contract).toContain("### v3.11 Device permissions");
    expect(contract).toContain("### v3.13 Lane isolation");
    expect(contract).toContain("### v3.14 Updates after a merge");
    for (const field of ["device_answer_work", "device_self_approve_work"]) expect(contract, field).toContain(`| ${field} |`);
    expect(contract).toContain("### v3.17 Steven answers Qualifier questions");
    expect(contract).toMatch(/\| POST \/questions\/:id\/answer \| .*`needs_answers`.* \| v3\.17 \|/);
    expect(contract).toContain("answered qualifier question <qid> as device:<id> (BigBossSteven, v3.17)");
    expect(contract).not.toContain("Proposals and settings are readable by both lanes' devices");
  });
});
