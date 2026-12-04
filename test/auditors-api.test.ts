import { describe, expect, it } from "vitest";
import { deviceCall, makeDevice, personCall } from "./helpers";
import { consoleCall, consoleTurn } from "./console-helpers";

interface Auditor {
  key: string; enabled: boolean; cadence: string; targets: unknown; last_run_at: string | null; next_run_at: string | null; current_target: string | null;
  running_job_id: string | null; selftest: { state: string | null; at: string | null; details: unknown }; stats: Record<string, number>;
}
interface List { kill_switch: boolean; auditors: Auditor[] }

const list = async () => (await (await personCall("GET", "/admin/auditors")).json()) as List;
const one = async (key: string) => (await list()).auditors.find((a) => a.key === key)!;

describe("auditor registry (v3.42)", () => {
  it("lists the 3 seeded auditors, disabled, with the kill switch off and zero stats", async () => {
    const l = await list();
    expect(l.kill_switch).toBe(false);
    expect(l.auditors.map((a) => [a.key, a.enabled, a.cadence])).toEqual([["agent-audit", false, "weekly"], ["hub-audit", false, "weekly"], ["lane-sweep", false, "daily"]]);
    expect(l.auditors[0]).toMatchObject({ running_job_id: null, selftest: { state: null, at: null, details: null },
      stats: { fix_jobs_started: 0, fix_jobs_merged: 0, cost_usd: 0, fix_cost_usd: 0, findings_open: 0 } });
  });

  it("lets the owner enable, set the cadence and run now; enabling sets next_run_at to now", async () => {
    const t0 = Date.now();
    const r = await personCall("PATCH", "/admin/auditors/hub-audit", { enabled: true, cadence: "daily" });
    expect(r.status).toBe(200);
    let a = await one("hub-audit");
    expect(a).toMatchObject({ enabled: true, cadence: "daily" });
    expect(Date.parse(a.next_run_at!)).toBeGreaterThanOrEqual(t0 - 1000);
    expect(Date.parse(a.next_run_at!)).toBeLessThanOrEqual(Date.now());

    const t1 = Date.now();
    expect((await personCall("PATCH", "/admin/auditors/agent-audit", { run_now: true })).status).toBe(200);
    a = await one("agent-audit");
    expect(a.enabled).toBe(false);
    expect(Date.parse(a.next_run_at!)).toBeGreaterThanOrEqual(t1 - 1000);
  });

  it("flips the kill switch", async () => {
    expect((await personCall("PATCH", "/admin/auditors", { kill_switch: true })).status).toBe(200);
    expect((await list()).kill_switch).toBe(true);
    await personCall("PATCH", "/admin/auditors", { kill_switch: false });
    expect((await list()).kill_switch).toBe(false);
  });

  it("answers 404 for an unknown key and 422 for a bad body", async () => {
    expect((await personCall("PATCH", "/admin/auditors/nope", { enabled: true })).status).toBe(404);
    for (const body of [{ cadence: "yearly" }, { enabled: "yes" }, { run_now: false }, { other: 1 }])
      expect((await personCall("PATCH", "/admin/auditors/hub-audit", body)).status, JSON.stringify(body)).toBe(422);
    expect((await personCall("PATCH", "/admin/auditors", { kill_switch: "on" })).status).toBe(422);
    expect((await personCall("POST", "/admin/auditors/nope/selftest", { passed: true })).status).toBe(404);
  });

  it("refuses a hub device PATCH, a personal device GET and a console turn with 403 forbidden", async () => {
    const hub = await makeDevice("hub");
    const forbidden = async (r: Response) => {
      expect(r.status).toBe(403);
      expect(((await r.json()) as { error: string }).error).toBe("forbidden");
    };
    await forbidden(await deviceCall(hub, "PATCH", "/admin/auditors/hub-audit", { enabled: true }));
    await forbidden(await deviceCall(hub, "PATCH", "/admin/auditors", { kill_switch: true }));
    await forbidden(await deviceCall(await makeDevice("personal"), "GET", "/admin/auditors"));
    const turn = await consoleTurn(hub);
    await forbidden(await consoleCall(hub, "GET", "/admin/auditors", undefined, turn));
    await forbidden(await consoleCall(hub, "PATCH", "/admin/auditors/hub-audit", { enabled: true }, turn));
    expect((await deviceCall(hub, "GET", "/admin/auditors")).status).toBe(200);
  });

  it("stores a self-test result from a hub device", async () => {
    const hub = await makeDevice("hub");
    const r = await deviceCall(hub, "POST", "/admin/auditors/lane-sweep/selftest", { passed: false, details: { step: "dry run", error: "boom" } });
    expect(r.status).toBe(200);
    const a = await one("lane-sweep");
    expect(a.selftest.state).toBe("failed");
    expect(a.selftest.details).toEqual({ step: "dry run", error: "boom" });
    expect(a.selftest.at).not.toBeNull();
    expect((await deviceCall(await makeDevice("work"), "POST", "/admin/auditors/lane-sweep/selftest", { passed: true })).status).toBe(403);
  });
});
