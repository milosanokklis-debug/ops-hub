import { describe, expect, it } from "vitest";
import { deviceCall, makeDevice, personCall } from "./helpers";

const win = { five_hour: { pct: 42.5, resets_at: 1_796_000_000, status: "allowed" }, seven_day: { pct: 101, resets_at: 1_796_400_000, status: null } };
const body = (o: Record<string, unknown> = {}) => ({ windows: win, source: "stream", observed_at: "2026-11-30T10:00:00Z", ...o });

describe("v3.18 PUT/GET /usage/windows", () => {
  it("stores the device's windows and reads them back by lane", async () => {
    const w = await makeDevice("work");
    const p = await makeDevice("personal");
    const r = await deviceCall(w, "PUT", "/usage/windows", body());
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ device_id: w.id, device_name: w.id, lane: "work", windows: win, source: "stream", observed_at: "2026-11-30T10:00:00.000Z" });
    expect((await deviceCall(p, "PUT", "/usage/windows", body({ windows: { five_hour: { pct: 3, resets_at: 1, status: "allowed" } } }))).status).toBe(200);

    const work = (await (await personCall("GET", "/usage/windows?lane=work")).json()) as { device_id: string }[];
    expect(work.map((x) => x.device_id)).toEqual([w.id]);
    const both = (await (await personCall("GET", "/usage/windows")).json()) as { device_id: string }[];
    expect(both.map((x) => x.device_id).sort()).toEqual([w.id, p.id].sort());
    // A device sees its own lane only, and asking for the other lane is 403.
    const own = (await (await deviceCall(p, "GET", "/usage/windows")).json()) as { device_id: string; windows: unknown }[];
    expect(own).toEqual([expect.objectContaining({ device_id: p.id, windows: { five_hour: { pct: 3, resets_at: 1, status: "allowed" } } })]);
    expect((await deviceCall(p, "GET", "/usage/windows?lane=work")).status).toBe(403);
    expect((await deviceCall(p, "GET", "/usage/windows?lane=personal")).status).toBe(200);
    expect((await personCall("GET", "/usage/windows?lane=other")).status).toBe(422);
  });

  it("latest observed_at wins; a stale reading is ignored", async () => {
    const w = await makeDevice("work");
    await deviceCall(w, "PUT", "/usage/windows", body());
    const stale = await deviceCall(w, "PUT", "/usage/windows", body({ observed_at: "2026-11-30T09:00:00Z", windows: {}, source: "statusline" }));
    expect(stale.status).toBe(200);
    expect(await stale.json()).toMatchObject({ windows: win, source: "stream", observed_at: "2026-11-30T10:00:00.000Z" });
    const newer = await deviceCall(w, "PUT", "/usage/windows", body({ observed_at: "2026-11-30T11:00:00Z", windows: { seven_day: { pct: null, resets_at: null, status: "rejected" } }, source: "statusline" }));
    expect(await newer.json()).toMatchObject({ windows: { seven_day: { pct: null, resets_at: null, status: "rejected" } }, source: "statusline", observed_at: "2026-11-30T11:00:00.000Z" });
  });

  it("clamps a future observed_at to the hub's now so a later real reading still wins", async () => {
    const w = await makeDevice("work");
    const before = Date.now();
    const ahead = await deviceCall(w, "PUT", "/usage/windows", body({ observed_at: new Date(before + 86_400_000).toISOString() }));
    expect(ahead.status).toBe(200);
    const stored = ((await ahead.json()) as { observed_at: string }).observed_at;
    expect(Date.parse(stored)).toBeGreaterThanOrEqual(before);
    expect(Date.parse(stored)).toBeLessThanOrEqual(Date.now());
    const real = await deviceCall(w, "PUT", "/usage/windows", body({ observed_at: new Date().toISOString(), windows: {}, source: "statusline" }));
    expect(await real.json()).toMatchObject({ windows: {}, source: "statusline" });
  });

  it("rejects unknown keys at every level and bad values", async () => {
    const w = await makeDevice("work");
    const bad = [
      body({ prompt: "x" }),
      body({ lane: "personal" }),
      body({ windows: { ...win, opus: win.five_hour } }),
      body({ windows: { five_hour: { ...win.five_hour, note: "x" } } }),
      body({ windows: { five_hour: { ...win.five_hour, pct: 1001 } } }),
      body({ windows: { five_hour: { ...win.five_hour, pct: -1 } } }),
      body({ windows: { five_hour: { ...win.five_hour, resets_at: 1.5 } } }),
      body({ windows: { five_hour: { ...win.five_hour, status: "x".repeat(33) } } }),
      body({ windows: [] }),
      body({ source: "forced" }),
      body({ observed_at: "yesterday" }),
    ];
    for (const b of bad) expect((await deviceCall(w, "PUT", "/usage/windows", b)).status, JSON.stringify(b)).toBe(422);
    // A person cannot write windows (device route only).
    expect((await personCall("PUT", "/usage/windows", body())).status).toBe(404);
  });

  it("leaves the lane flag routes PUT/GET /usage unchanged", async () => {
    const w = await makeDevice("work");
    await deviceCall(w, "PUT", "/usage/windows", body());
    const put = await deviceCall(w, "PUT", "/usage", { state: "near_limit", ttl_min: 5 });
    expect(put.status).toBe(200);
    expect(await put.json()).toMatchObject({ lane: "work", state: "near_limit" });
    const got = (await (await deviceCall(w, "GET", "/usage")).json()) as { lane: string; state: string }[];
    expect(got).toEqual([expect.objectContaining({ lane: "work", state: "near_limit" })]);
    expect((await deviceCall(w, "PUT", "/usage", { state: "ok", windows: {} })).status).toBe(422);
    await deviceCall(w, "PUT", "/usage", { state: "ok" });
  });
});
