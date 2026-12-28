import { describe, expect, it } from "vitest";
import { deviceClient, generateDeviceKeys, personClient } from "../src/index.js";

interface Seen { method: string; path: string; body: unknown }

function fakeFetch(reply: unknown = []) {
  const seen: Seen[] = [];
  const f = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init);
    const u = new URL(req.url);
    const text = await req.text();
    seen.push({ method: req.method, path: u.pathname + u.search, body: text ? JSON.parse(text) : undefined });
    return Response.json(reply);
  }) as typeof fetch;
  return { f, seen };
}

describe("connections (v3.66)", () => {
  it("person calls use the contract paths and bodies", async () => {
    const { f, seen } = fakeFetch();
    const c = personClient({ baseUrl: "https://hub.example/", fetch: f });
    await c.connections({ lane: "hub" });
    await c.connections();
    await c.testConnections({ lane: "hub", device: "zeepo" });
    await c.connectionHelpmee("dev 1", "claude.ai Figma");
    expect(seen).toEqual([
      { method: "GET", path: "/v1/connections?lane=hub", body: undefined },
      { method: "GET", path: "/v1/connections", body: undefined },
      { method: "POST", path: "/v1/connections/test", body: { lane: "hub", device: "zeepo" } },
      { method: "POST", path: "/v1/connections/dev%201/claude.ai%20Figma/helpmee", body: {} },
    ]);
  });

  it("v3.105: the Claude sign-in calls use the contract paths and bodies", async () => {
    const { f, seen } = fakeFetch({});
    const c = personClient({ baseUrl: "https://hub.example/", fetch: f });
    await c.startClaudeLogin("dev-1");
    await c.startMcpLogin("dev-1", "hub-fake");
    await c.claudeLogin("l 1");
    await c.sendClaudeLoginCode("l1", "abc#def");
    await c.cancelClaudeLogin("l1");
    expect(seen).toEqual([
      { method: "POST", path: "/v1/claude-logins", body: { device: "dev-1" } },
      { method: "POST", path: "/v1/claude-logins", body: { device: "dev-1", connection: "hub-fake" } },
      { method: "GET", path: "/v1/claude-logins/l%201", body: undefined },
      { method: "POST", path: "/v1/claude-logins/l1/code", body: { code: "abc#def" } },
      { method: "POST", path: "/v1/claude-logins/l1/cancel", body: {} },
    ]);
  });

  it("v3.110: the credential and branch repair calls use the contract paths and bodies", async () => {
    const { f, seen } = fakeFetch({});
    const c = personClient({ baseUrl: "https://hub.example/", fetch: f });
    await c.startCredential("dev-1", "planner-access");
    await c.credential("c 1");
    await c.sendCredential("c1", "BASE64");
    await c.cancelCredential("c1");
    await c.branchRepairs("j 1");
    await c.branchRepair("r1");
    await c.approveBranchRepair("r1", { tip: "a", target: "b" });
    await c.declineBranchRepair("r1");
    expect(seen).toEqual([
      { method: "POST", path: "/v1/credentials", body: { device: "dev-1", name: "planner-access" } },
      { method: "GET", path: "/v1/credentials/c%201", body: undefined },
      { method: "POST", path: "/v1/credentials/c1/sealed", body: { sealed: "BASE64" } },
      { method: "POST", path: "/v1/credentials/c1/cancel", body: {} },
      { method: "GET", path: "/v1/jobs/j%201/branch-repairs", body: undefined },
      { method: "GET", path: "/v1/branch-repairs/r1", body: undefined },
      { method: "POST", path: "/v1/branch-repairs/r1/approve", body: { tip: "a", target: "b" } },
      { method: "POST", path: "/v1/branch-repairs/r1/decline", body: {} },
    ]);
  });

  it("a device reports its set with an optional command id", async () => {
    const keys = await generateDeviceKeys();
    const { f, seen } = fakeFetch({ ok: true });
    const c = deviceClient({ baseUrl: "https://hub.example", deviceId: "dev-1", privateKey: keys.privateKey, fetch: f });
    const item = { name: "github:me", kind: "github" as const, state: "connected" as const, checked_at: "2026-12-16T10:00:00Z" };
    await c.reportConnections([item], "c1");
    await c.reportConnections([]);
    await c.reportConnections([], undefined, "ops-pc");
    expect(seen).toEqual([
      { method: "POST", path: "/d/v1/connections", body: { connections: [item], command_id: "c1" } },
      { method: "POST", path: "/d/v1/connections", body: { connections: [] } },
      { method: "POST", path: "/d/v1/connections", body: { connections: [], source: "ops-pc" } },
    ]);
  });
});
