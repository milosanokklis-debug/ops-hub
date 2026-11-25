import { describe, expect, it } from "vitest";
import { deviceClient, generateDeviceKeys, personClient } from "../src/index.js";

function fakeFetch() {
  const seen: { method: string; path: string; body: string; signed: boolean }[] = [];
  const f = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init);
    seen.push({ method: req.method, path: new URL(req.url).pathname, body: await req.text(), signed: req.headers.has("x-signature") || req.headers.has("authorization") || [...req.headers.keys()].some((k) => /sig|device/i.test(k)) });
    return Response.json([]);
  }) as typeof fetch;
  return { f, seen };
}

describe("conversation calls", () => {
  it("AC-2.1 device and person clients call the conversation routes", async () => {
    const keys = await generateDeviceKeys();
    const d = fakeFetch();
    const dc = deviceClient({ baseUrl: "https://hub.example", deviceId: "dev-1", privateKey: keys.privateKey, fetch: d.f });
    await dc.getConversation("c 1");
    await dc.addMessage("c 1", { role: "assistant", text: "hi", data: { k: 1 } });
    expect(d.seen.map((s) => `${s.method} ${s.path}`)).toEqual(["GET /d/v1/conversations/c%201", "POST /d/v1/conversations/c%201/messages"]);
    expect(JSON.parse(d.seen[1].body)).toEqual({ role: "assistant", text: "hi", data: { k: 1 } });
    expect(d.seen.every((s) => s.signed)).toBe(true);
    const p = fakeFetch();
    const pc = personClient({ baseUrl: "https://hub.example", fetch: p.f });
    await pc.getConversation("c 1");
    await pc.addMessage("c 1", { role: "user", text: "yo" });
    expect(p.seen.map((s) => `${s.method} ${s.path}`)).toEqual(["GET /v1/conversations/c%201", "POST /v1/conversations/c%201/messages"]);
    expect(JSON.parse(p.seen[1].body)).toEqual({ role: "user", text: "yo" });
  });
});
