import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { deviceClient, generateDeviceKeys, personClient } from "../src/index.js";

interface Seen { method: string; path: string; body: unknown; token: string | null; signed: boolean }

function fakeFetch() {
  const seen: Seen[] = [];
  const f = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init);
    const u = new URL(req.url);
    const text = await req.text();
    seen.push({ method: req.method, path: u.pathname + u.search, body: text ? JSON.parse(text) : undefined, token: req.headers.get("X-Console-Token"), signed: !!req.headers.get("X-Signature") });
    return Response.json({});
  }) as typeof fetch;
  return { f, seen };
}

describe("v3.25 drive, chat and merge permission calls", () => {
  it("AC-4.1 person calls use the contract paths and bodies", async () => {
    const { f, seen } = fakeFetch();
    const c = personClient({ baseUrl: "https://hub.example", fetch: f });
    await c.postJobChat("J1", "hi");
    await c.jobChat("J1", { after: 3, limit: 10 });
    await c.setDrive("J1", "plan");
    await c.allowMerge("J1", "ship it");
    await c.allowMerge("J1");
    await c.createJob({ lane: "work", repo: "o/r", path: ".", title: "t", prompt: "p", idempotency_key: "k", drive: "plan" });
    expect(seen.map((s) => `${s.method} ${s.path}`)).toEqual([
      "POST /v1/jobs/J1/chat", "GET /v1/jobs/J1/chat?after=3&limit=10", "POST /v1/jobs/J1/drive", "POST /v1/jobs/J1/allow-merge", "POST /v1/jobs/J1/allow-merge", "POST /v1/jobs",
    ]);
    expect(seen[0].body).toEqual({ text: "hi" });
    expect(seen[2].body).toEqual({ drive: "plan" });
    expect(seen[3].body).toEqual({ note: "ship it" });
    expect(seen[4].body).toEqual({});
    expect((seen[5].body as { drive: string }).drive).toBe("plan");
  });

  it("AC-4.2 device calls are signed; console drive and allow-merge send the turn token", async () => {
    const keys = await generateDeviceKeys();
    const { f, seen } = fakeFetch();
    const d = deviceClient({ baseUrl: "https://hub.example", deviceId: "dev-1", privateKey: keys.privateKey, fetch: f });
    await d.jobChat("J1", { after: 5 });
    await d.appendJobChat("J1", [{ kind: "text", body: { text: "plan" }, id: "r:1" }]);
    await d.readJobChat("J1", 7);
    const t = d.consoleTurn("tok");
    await t.setDrive("J1", "auto");
    await t.allowMerge("J1");
    expect(seen.map((s) => `${s.method} ${s.path}`)).toEqual([
      "GET /d/v1/jobs/J1/chat?after=5", "POST /d/v1/queue/J1/chat", "POST /d/v1/queue/J1/chat/read", "POST /d/v1/console/jobs/J1/drive", "POST /d/v1/console/jobs/J1/allow-merge",
    ]);
    expect(seen.every((s) => s.signed)).toBe(true);
    expect(seen[1].body).toEqual({ messages: [{ kind: "text", body: { text: "plan" }, id: "r:1" }] });
    expect(seen[2].body).toEqual({ seq: 7 });
    expect(seen[3]).toMatchObject({ body: { drive: "auto" }, token: "tok" });
    expect(seen[4]).toMatchObject({ body: {}, token: "tok" });
  });

  it("AC-4.3 the client package is version 0.21.0", () => {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };
    expect(pkg.version).toBe("0.21.0");
  });
});
