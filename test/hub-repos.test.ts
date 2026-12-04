import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { deviceCall, makeDevice, personCall } from "./helpers";

const DEFAULTS = [
  "milosanokklis-debug/ops-controller", "milosanokklis-debug/ops-hub", "milosanokklis-debug/ops-pc-agents", "milosanokklis-debug/personal-planner",
];
const get = async () => (await (await personCall("GET", "/settings/hub-repos")).json()) as { repos: string[] };

describe("hub_repos (v3.38)", () => {
  it("a fresh hub returns the 4 defaults; a person PATCH replaces the list, dedupes it and logs an event", async () => {
    expect(await get()).toEqual({ repos: DEFAULTS });
    const repos = [...DEFAULTS, "https://github.com/owner/extra.git", "Owner/Extra"];
    const r = await personCall("PATCH", "/settings/hub-repos", { repos });
    expect(r.status).toBe(200);
    const want = { repos: [...DEFAULTS, "owner/extra"] };
    expect(await r.json()).toEqual(want);
    expect(await get()).toEqual(want);
    const ev = await env.DB.prepare("SELECT data FROM events WHERE type = 'settings.hub_repos' ORDER BY id DESC").first<{ data: string }>();
    expect(JSON.parse(ev!.data)).toEqual(want);
    // GET /settings is unchanged: hub_repos is not a Settings key.
    expect(Object.keys((await (await personCall("GET", "/settings")).json()) as object)).not.toContain("hub_repos");
    await personCall("PATCH", "/settings/hub-repos", { repos: DEFAULTS });
  });

  it("a device of any lane cannot read or change it", async () => {
    for (const lane of ["personal", "work", "hub"] as const) {
      const d = await makeDevice(lane);
      expect((await deviceCall(d, "GET", "/settings/hub-repos")).status, lane).toBe(404);
      expect((await deviceCall(d, "PATCH", "/settings/hub-repos", { repos: ["owner/x"] })).status, lane).toBe(404);
    }
    expect(await get()).toEqual({ repos: DEFAULTS });
  });

  it.each([
    ["an empty list", { repos: [] }],
    ["a bad name", { repos: ["not a repo"] }],
    ["a non-array", { repos: "owner/x" }],
    ["a non-string entry", { repos: [5] }],
    ["more than 50 entries", { repos: Array.from({ length: 51 }, (_, i) => `owner/r${i}`) }],
    ["an unknown key", { repos: ["owner/x"], extra: 1 }],
  ])("%s is 422", async (_name, body) => {
    expect((await personCall("PATCH", "/settings/hub-repos", body)).status).toBe(422);
    expect(await get()).toEqual({ repos: DEFAULTS });
  });
});
