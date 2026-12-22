import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { HubError, personClient } from "../src/index.js";

interface Seen { method: string; path: string; body: unknown }

function fakeFetch(reply: unknown = [], status = 200) {
  const seen: Seen[] = [];
  const f = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init);
    const u = new URL(req.url);
    const text = await req.text();
    seen.push({ method: req.method, path: u.pathname + u.search, body: text ? JSON.parse(text) : undefined });
    return Response.json(reply, { status });
  }) as typeof fetch;
  return { f, seen };
}

describe("PC timer agents (v3.73)", () => {
  it("person calls use the contract paths and bodies", async () => {
    const { f, seen } = fakeFetch();
    const c = personClient({ baseUrl: "https://hub.example/", fetch: f });
    const body = { settings: { canvas_url: "https://x.instructure.com", context_notes: "" }, schedule: { days: [], times: ["05:30"] }, paused: false, base_version: 3 };
    await c.listPcAgents();
    await c.putPcAgent("dev 1", "canvas", body);
    await c.putPcAgent("dev 1", "canvas", { ...body, note: "earlier" });
    await c.pcAgentHistory("dev 1", "email", { limit: 10 });
    await c.pcAgentHistory("dev 1", "email");
    await c.revertPcAgent("dev 1", "email", { version: 1, base_version: 2 });
    await c.runPcAgent("dev 1", "scholarships");
    expect(seen).toEqual([
      { method: "GET", path: "/v1/pc-agents", body: undefined },
      { method: "PUT", path: "/v1/pc-agents/dev%201/canvas", body },
      { method: "PUT", path: "/v1/pc-agents/dev%201/canvas", body: { ...body, note: "earlier" } },
      { method: "GET", path: "/v1/pc-agents/dev%201/email/history?limit=10", body: undefined },
      { method: "GET", path: "/v1/pc-agents/dev%201/email/history", body: undefined },
      { method: "POST", path: "/v1/pc-agents/dev%201/email/revert", body: { version: 1, base_version: 2 } },
      { method: "POST", path: "/v1/pc-agents/dev%201/scholarships/run", body: {} },
    ]);
  });

  it("a 422 carries the refused field on HubError", async () => {
    const { f } = fakeFetch({ error: "bad_body", detail: "schedule.times[0] must be HH:MM (24 h), each once", field: "schedule.times[0]" }, 422);
    const c = personClient({ baseUrl: "https://hub.example", fetch: f });
    const e = await c.runPcAgent("d", "email").catch((x: unknown) => x);
    expect(e).toBeInstanceOf(HubError);
    expect((e as HubError).field).toBe("schedule.times[0]");
  });

  it("the client package is version 0.47.0", () => {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };
    expect(pkg.version).toBe("0.47.0");
  });
});

describe("Canvas sign-in from the site (v3.75)", () => {
  it("canvasLogin posts the label; pcAgentRequest reads one request", async () => {
    const { f, seen } = fakeFetch({ id: "r1", action: "login", label: "school2", state: "pending", result: null });
    const c = personClient({ baseUrl: "https://hub.example", fetch: f });
    const row = await c.canvasLogin("dev", "school2");
    expect(row.action).toBe("login");
    await c.pcAgentRequest("r 1");
    expect(seen).toEqual([
      { method: "POST", path: "/v1/pc-agents/dev/canvas/login", body: { label: "school2" } },
      { method: "GET", path: "/v1/pc-agents/requests/r%201", body: undefined },
    ]);
  });
});
