import { describe, expect, it } from "vitest";
import contract from "../docs/contract.md?raw";

describe("contract v3.59 (lane console terminals)", () => {
  it("documents the terminal routes, fields, cap and back-compat, with a top-table row", () => {
    const at = contract.indexOf("## Contract v3.59: lane console terminals");
    expect(at).toBeGreaterThan(contract.indexOf("## Contract v3.58"));
    const s = contract.slice(at);
    for (const w of ["GET /consoles/:lane/terminals", "POST /consoles/:lane/terminals", "POST /consoles/:lane/terminals/:n", "POST /consoles/:lane/terminals/:n/close",
      "?terminal=", "`terminals:", "`{terminal?}`", "`terminal_cap`", "`turn_running`", "closed from the page", "at most 3", "0039", "Terminal 1"])
      expect(s, w).toContain(w);
    expect(contract).toMatch(/\| .*GET, POST \/consoles\/:lane\/terminals.* \| v3\.59 \|/);
  });
});
