import { describe, expect, it } from "vitest";
import { DEFAULT_AGENT, RUN_ROLES } from "../src/routes/runs";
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
    expect(await plain.json()).toMatchObject({ agent: "ops-builder" });
    for (const agent of ["Bad Agent!", "-x", "", "a".repeat(65), 3])
      expect((await deviceCall(d, "POST", "/runs", { ...base, run_key: "bad", role: "qa", agent })).status, String(agent)).toBe(422);
  });
});

describe("job 839dfb2e: a missing agent is filled from the role", () => {
  const stored = async (d: Awaited<ReturnType<typeof makeDevice>>, key: string) =>
    ((await (await deviceCall(d, "GET", "/runs")).json()) as Record<string, unknown>[]).find((r) => r.run_key === key);

  it("(a) stores the role's default agent when none is sent", async () => {
    const d = await makeDevice("hub");
    expect((await deviceCall(d, "POST", "/runs", { run_key: "qa-1", role: "qa", started_at: ago(5) })).status).toBe(200);
    expect(await stored(d, "qa-1")).toMatchObject({ role: "qa", agent: "qa-kevin" });
  });

  it("(b) a real agent on the end row overwrites the filled-in default", async () => {
    const d = await makeDevice("hub");
    const start = { run_key: "b-1", role: "builder", started_at: ago(10) };
    await deviceCall(d, "POST", "/runs", start);
    expect(await stored(d, "b-1")).toMatchObject({ agent: "ops-builder" });
    await deviceCall(d, "POST", "/runs", { ...start, ended_at: ago(1), outcome: "done", agent: "ui-builder" });
    expect(await stored(d, "b-1")).toMatchObject({ agent: "ui-builder" });
  });

  it("(c) a late post with no agent keeps the real one", async () => {
    const d = await makeDevice("hub");
    const start = { run_key: "c-1", role: "builder", started_at: ago(10) };
    await deviceCall(d, "POST", "/runs", { ...start, ended_at: ago(1), outcome: "done", agent: "ui-builder" });
    await deviceCall(d, "POST", "/runs", start);
    expect(await stored(d, "c-1")).toMatchObject({ agent: "ui-builder" });
  });

  it("(d) every role has a valid default agent", () => {
    expect(Object.keys(DEFAULT_AGENT).sort()).toEqual([...RUN_ROLES].sort());
    for (const role of RUN_ROLES) expect(DEFAULT_AGENT[role], role).toMatch(/^[a-z0-9][a-z0-9._:-]{0,63}$/);
  });
});
