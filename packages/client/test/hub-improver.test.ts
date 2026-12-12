import { describe, expect, it } from "vitest";
import { deviceClient, generateDeviceKeys } from "../src/index.js";

describe("v3.64 hub-improver project proposal", () => {
  it("proposeProject posts the signed body to the holder route", async () => {
    const seen: { method: string; path: string; body: unknown; signed: boolean }[] = [];
    const f = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init);
      seen.push({ method: req.method, path: new URL(req.url).pathname, body: JSON.parse(await req.text()), signed: !!req.headers.get("X-Signature") });
      return Response.json({});
    }) as typeof fetch;
    const keys = await generateDeviceKeys();
    const d = deviceClient({ baseUrl: "https://hub.example", deviceId: "dev-1", privateKey: keys.privateKey, fetch: f });
    const p = { title: "T", proposal: "P", repos: ["o/a"], idempotency_key: "hub-improver:J1" };
    await d.proposeProject("J1", p);
    expect(seen).toEqual([{ method: "POST", path: "/d/v1/queue/J1/project", body: p, signed: true }]);
  });
});
