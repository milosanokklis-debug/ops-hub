import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { deviceCall, makeDevice, personCall } from "./helpers";

const SWITCHES = ["device_answer_personal", "device_self_approve", "device_answer_work", "device_self_approve_work", "device_answer_hub", "device_self_approve_hub"];

describe("hub lane (v3.38)", () => {
  it("a hub device reads only the _hub permission switches; personal and work views are unchanged", async () => {
    const own = (s: Record<string, unknown>) => SWITCHES.filter((k) => k in s);
    const h = await deviceCall(await makeDevice("hub"), "GET", "/settings");
    expect(h.status).toBe(200);
    const hs = (await h.json()) as Record<string, unknown>;
    expect(own(hs)).toEqual(["device_answer_hub", "device_self_approve_hub"]);
    expect(hs).toMatchObject({ device_answer_hub: false, device_self_approve_hub: false, project_usage_cap_pct_hub: 50 });
    const p = (await (await deviceCall(await makeDevice("personal"), "GET", "/settings")).json()) as Record<string, unknown>;
    expect(own(p)).toEqual(["device_answer_personal", "device_self_approve"]);
    const w = (await (await deviceCall(await makeDevice("work"), "GET", "/settings")).json()) as Record<string, unknown>;
    expect(own(w)).toEqual(["device_answer_work", "device_self_approve_work"]);
    expect(own((await (await personCall("GET", "/settings")).json()) as Record<string, unknown>)).toEqual(SWITCHES);
  });

  it("a person sets the hub settings; bad values are 422", async () => {
    const r = await personCall("PUT", "/settings", { device_answer_hub: true, device_self_approve_hub: true, project_usage_cap_pct_hub: 30 });
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ device_answer_hub: true, device_self_approve_hub: true, project_usage_cap_pct_hub: 30 });
    for (const bad of [{ device_answer_hub: "yes" }, { device_self_approve_hub: 1 }, { project_usage_cap_pct_hub: 101 }, { project_usage_cap_pct_hub: -1 }]) {
      expect((await personCall("PUT", "/settings", bad)).status).toBe(422);
    }
    await personCall("PUT", "/settings", { device_answer_hub: false, device_self_approve_hub: false, project_usage_cap_pct_hub: 50 });
  });

  it("a person creates a job on each of personal, work and hub", async () => {
    for (const lane of ["personal", "work", "hub"]) {
      const n = crypto.randomUUID().slice(0, 8);
      const r = await personCall("POST", "/jobs", {
        lane, repo: "milosanokklis-debug/ops-hub", path: `hub/${n}`, title: "T", prompt: "P", idempotency_key: `hl-${n}`, flow: "v3",
      });
      expect(r.status, lane).toBe(201);
      expect(((await r.json()) as { lane: string }).lane).toBe(lane);
    }
  });

  it("a hub device's push register is 403 wrong_lane", async () => {
    const r = await deviceCall(await makeDevice("hub"), "POST", "/push/register", { token: "t-hub", platform: "web" });
    expect(r.status).toBe(403);
    expect(((await r.json()) as { error: string }).error).toBe("wrong_lane");
  });

  it("a command to { lane: hub } reaches only hub devices", async () => {
    const h = await makeDevice("hub");
    const p = await makeDevice("personal");
    const r = await personCall("POST", "/commands", { kind: "update", devices: { lane: "hub" } });
    expect(r.status).toBe(200);
    const ids = ((await r.json()) as { device_id: string }[]).map((c) => c.device_id);
    expect(ids).toContain(h.id);
    expect(ids).not.toContain(p.id);
    const lanes = await env.DB.prepare("SELECT DISTINCT lane FROM devices WHERE id IN (SELECT value FROM json_each(?))").bind(JSON.stringify(ids)).all();
    expect(lanes.results).toEqual([{ lane: "hub" }]);
  });
});
