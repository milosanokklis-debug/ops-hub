import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { conciergeToken, consoleCall, consoleTurn, relayedTurn } from "./console-helpers";
import { makeDevice, personCall, type TestDevice } from "./helpers";
import { clearLanes } from "./report-helpers";

/** Contract v3.122: the setting report_times, one time or off for each console. */
const DEFAULT = { personal: "08:00", work: "08:00", hub: "08:00", concierge: "08:00" };
let work: TestDevice;
let hub: TestDevice;
beforeEach(async () => {
  await clearLanes();
  [work, hub] = [await makeDevice("work"), await makeDevice("hub")];
});

const times = async () => ((await (await personCall("GET", "/settings")).json()) as { report_times: unknown }).report_times;
const LANE = "/console/report-time";
const CONCIERGE = "/concierge/report-time";
const set = (d: TestDevice, path: string, body: unknown, token: string) => consoleCall(d, "POST", path, body, token);

describe("report_times", () => {
  it("is 08:00 for every console until someone sets it", async () => {
    expect(await times()).toEqual(DEFAULT);
  });

  it("the website sets all four", async () => {
    const next = { personal: "07:15", work: null, hub: "23:59", concierge: "00:00" };
    expect((await personCall("PUT", "/settings", { report_times: next })).status).toBe(200);
    expect(await times()).toEqual(next);
    for (const bad of [null, "08:00", [], {}, { work: "09:00" }, { ...DEFAULT, work: "9:00" }, { ...DEFAULT, work: "off" }, { ...DEFAULT, other: "08:00" }]) {
      expect((await personCall("PUT", "/settings", { report_times: bad })).status, JSON.stringify(bad)).toBe(422);
    }
    expect(await times()).toEqual(next);
  });

  it("an owner turn sets its own console's time or turns it off, and leaves every other setting", async () => {
    await personCall("PUT", "/settings", { warn_due_within_hours: 5 });
    const lane = await set(work, LANE, { at: "09:30" }, await consoleTurn(work));
    expect([lane.status, await lane.json()]).toEqual([200, { console: "work", at: "09:30", timezone: "America/New_York" }]);
    const all = await set(hub, CONCIERGE, { at: null }, await conciergeToken(hub));
    expect([all.status, await all.json()]).toEqual([200, { console: "concierge", at: null, timezone: "America/New_York" }]);
    expect(await times()).toEqual({ ...DEFAULT, work: "09:30", concierge: null });
    expect(await (await personCall("GET", "/settings")).json()).toMatchObject({ warn_due_within_hours: 5 });
    const logged = await env.DB.prepare("SELECT actor, data FROM events WHERE type = 'settings.changed' ORDER BY id DESC LIMIT 2").all<{ actor: string; data: string }>();
    const action = await env.DB.prepare("SELECT actor, data FROM events WHERE type = 'concierge.action' AND subject_id = 'console:concierge' ORDER BY id DESC").first<{ actor: string; data: string }>();
    expect([action!.actor, JSON.parse(action!.data)]).toEqual(["concierge", { lane: null, command: "report-time", job_id: null, turn_id: expect.any(String), owner: "owner@example.edu" }]);
    expect(logged.results.map((e) => [e.actor, JSON.parse(e.data)])).toEqual([["concierge", { keys: ["report_times"] }], ["console:work", { keys: ["report_times"] }]]);
  });

  it("works on settings stored before report_times, and off is stored as off", async () => {
    await env.DB.prepare("INSERT INTO kv (key, value) VALUES ('settings', '{\"timezone\":\"Europe/Athens\"}')").run();
    const r = await set(work, LANE, { at: null }, await consoleTurn(work));
    expect(await r.json()).toEqual({ console: "work", at: null, timezone: "Europe/Athens" });
    expect(await times()).toEqual({ ...DEFAULT, work: null });
  });

  it("refuses another console's entry, a bad time and every turn the owner did not start", async () => {
    const own = await consoleTurn(work);
    for (const body of [{ at: "09:00", lane: "hub" }, { at: "09:00", console: "concierge" }, { at: "25:00" }, { at: "off" }, {}]) {
      expect((await set(work, LANE, body, own)).status, JSON.stringify(body)).toBe(422);
    }
    expect((await set(work, CONCIERGE, { at: "09:00" }, own)).status).toBe(401);
    expect((await set(work, LANE, { at: "09:00" }, await consoleTurn(work, "event"))).status).toBe(403);
    expect((await set(work, LANE, { at: "09:00" }, await relayedTurn(work, hub))).status).toBe(403);
    const token = await conciergeToken(hub);
    expect((await set(hub, CONCIERGE, { at: "09:00", lane: "work" }, token)).status).toBe(422);
    expect((await set(hub, LANE, { at: "09:00" }, token)).status).toBe(401);
    await env.DB.prepare("UPDATE consoles SET turn_kind = 'event' WHERE lane = 'concierge'").run();
    expect((await set(hub, CONCIERGE, { at: "09:00" }, token)).status).toBe(403);
    expect(await times()).toEqual(DEFAULT);
  });

  it("a project console may not change the lane's", async () => {
    const token = await consoleTurn(work);
    await env.DB.prepare("UPDATE consoles SET project_id = 'p-x' WHERE lane = 'work' AND terminal = 1").run();
    try {
      expect((await set(work, LANE, { at: "09:00" }, token)).status).toBe(403);
    } finally {
      await env.DB.prepare("UPDATE consoles SET project_id = NULL WHERE lane = 'work' AND terminal = 1").run();
    }
  });
});
