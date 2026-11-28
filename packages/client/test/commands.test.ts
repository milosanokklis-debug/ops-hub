import { describe, expect, it } from "vitest";
import { deviceClient, generateDeviceKeys, personClient, type UpdateResult } from "../src/index.js";

interface Seen { method: string; path: string; body: unknown }

function fakeFetch(reply: () => Response = () => Response.json({ id: "c1" })) {
  const seen: Seen[] = [];
  const f = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init);
    const u = new URL(req.url);
    const text = await req.text();
    seen.push({ method: req.method, path: u.pathname + u.search, body: text ? JSON.parse(text) : undefined });
    return reply();
  }) as typeof fetch;
  return { f, seen };
}

const R: UpdateResult = {
  command_id: "c 1", trigger: "command", device: "agent@pc", status: "ok", started_at: "2026-11-28T10:00:00Z", finished_at: "2026-11-28T10:01:00Z",
  repos: [{ name: "r", path: "p", before: "a", after: "b", result: "updated", detail: "" }], steps: [{ name: "setup", result: "ok", detail: "" }], summary: "ok",
};

describe("device commands (v3.12)", () => {
  it("device calls use the contract paths and bodies", async () => {
    const keys = await generateDeviceKeys();
    const { f, seen } = fakeFetch();
    const c = deviceClient({ baseUrl: "https://hub.example", deviceId: "dev-1", privateKey: keys.privateKey, fetch: f });
    await c.claimCommand();
    await c.commandResult("c 1", R);
    await c.postUpdate({ ...R, command_id: null, trigger: "timer" });
    expect(seen.map((s) => `${s.method} ${s.path}`)).toEqual(["POST /d/v1/commands/claim", "POST /d/v1/commands/c%201/result", "POST /d/v1/updates"]);
    expect(seen[0].body).toBeUndefined();
    expect(seen[1].body).toEqual(R);
    expect(seen[2].body).toMatchObject({ command_id: null, trigger: "timer" });
  });

  it("claimCommand gives null on 204 with an empty body", async () => {
    const keys = await generateDeviceKeys();
    const { f } = fakeFetch(() => new Response(null, { status: 204 }));
    const c = deviceClient({ baseUrl: "https://hub.example", deviceId: "dev-1", privateKey: keys.privateKey, fetch: f });
    expect(await c.claimCommand()).toBeNull();
  });

  it("person calls use the contract paths and bodies", async () => {
    const { f, seen } = fakeFetch(() => Response.json([]));
    const c = personClient({ baseUrl: "https://hub.example", fetch: f });
    await c.createCommands({ kind: "update", devices: "all" });
    await c.createCommands({ kind: "update", devices: ["d1"] });
    await c.listCommands();
    await c.listCommands({ since: "2026-11-28T00:00:00Z" });
    await c.listUpdates({ since: "2026-11-28T00:00:00Z" });
    expect(seen.map((s) => `${s.method} ${s.path}`)).toEqual([
      "POST /v1/commands", "POST /v1/commands", "GET /v1/commands", "GET /v1/commands?since=2026-11-28T00%3A00%3A00Z", "GET /v1/updates?since=2026-11-28T00%3A00%3A00Z",
    ]);
    expect(seen[0].body).toEqual({ kind: "update", devices: "all" });
    expect(seen[1].body).toEqual({ kind: "update", devices: ["d1"] });
  });
});
