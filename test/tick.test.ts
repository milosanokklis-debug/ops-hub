import { env } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import { tick } from "./loop-helpers";

// The first query each heavy loop sends (vi.mock does not reach the Worker's modules in this pool).
const HEAVY = {
  ops: "SELECT d.id, d.name, h.at FROM devices d",
  projects: "SELECT id, lane, title, drive, verify_requested_at FROM projects WHERE state = 'active'",
  auditors: "FROM improvement_agents a WHERE a.enabled = 1 AND a.next_run_at <= ?",
  afterfix: "WHERE j.state = 'done' AND f.after_fix IS NULL",
};

describe("v3.43 heavy minute loops run every 5 minutes", () => {
  it("skips ops, projects, auditors and afterfix at minute 1 and runs each once at minute 5", async () => {
    const at = (min: number) => Date.parse(`2026-06-01T10:${String(min).padStart(2, "0")}:00.000Z`);
    const spy = vi.spyOn(env.DB, "prepare");
    const runs = (sig: string) => spy.mock.calls.filter(([sql]) => sql.includes(sig)).length;
    try {
      await tick(at(1));
      for (const [name, sig] of Object.entries(HEAVY)) expect(runs(sig), `${name} at minute 1`).toBe(0);
      await tick(at(5));
      for (const [name, sig] of Object.entries(HEAVY)) expect(runs(sig), `${name} at minute 5`).toBe(1);
    } finally {
      spy.mockRestore();
    }
  });
});
