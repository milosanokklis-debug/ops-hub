import { describe, expect, it } from "vitest";
import { deviceCall, makeDevice } from "./helpers";

const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString();

describe("v3.41 POST /runs agent and roles", () => {
  it("stores agent and keeps it when a later post leaves it out", async () => {
    const d = await makeDevice("hub");
    const start = { run_key: "audit-1", role: "auditor", started_at: ago(10) };
    const r1 = await deviceCall(d, "POST", "/runs", { ...start, agent: "agent-audit" });
    expect(r1.status).toBe(200);
    expect(await r1.json()).toMatchObject({ role: "auditor", agent: "agent-audit" });
    expect((await deviceCall(d, "POST", "/runs", { ...start, ended_at: ago(1), outcome: "done" })).status).toBe(200);
    const runs = (await (await deviceCall(d, "GET", "/runs")).json()) as Record<string, unknown>[];
    expect(runs.find((r) => r.run_key === "audit-1")).toMatchObject({ role: "auditor", agent: "agent-audit", outcome: "done" });
  });

  it("accepts every new role, a null agent and agents like qol:scholarships; rejects a bad agent", async () => {
    const d = await makeDevice("personal");
    const base = { started_at: ago(5) };
    for (const [i, role] of ["qa", "planner", "scribe", "auditor", "qol"].entries())
      expect((await deviceCall(d, "POST", "/runs", { ...base, run_key: `r${i}`, role, agent: "qol:scholarships" })).status, role).toBe(200);
    const plain = await deviceCall(d, "POST", "/runs", { ...base, run_key: "plain", role: "builder", agent: null });
    expect(await plain.json()).toMatchObject({ agent: null });
    for (const agent of ["Bad Agent!", "-x", "", "a".repeat(65), 3])
      expect((await deviceCall(d, "POST", "/runs", { ...base, run_key: "bad", role: "qa", agent })).status, String(agent)).toBe(422);
  });
});
