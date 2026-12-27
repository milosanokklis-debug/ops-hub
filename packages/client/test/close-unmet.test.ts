import { expect, it } from "vitest";
import { deviceClient, generateDeviceKeys, personClient } from "../src/index.js";

it("438a609b closeUnmet sends the v3.106 calls of a person and of an owner's console turn", async () => {
  const seen: { call: string; turn: string | null; body: unknown }[] = [];
  const not_met = { items: ["3"], reason: "the API is gone", follow_up: "j2", by: "person:o", at: "2026-12-26T10:00:00.000Z" };
  const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const r = new Request(input, init);
    seen.push({ call: `${r.method} ${new URL(r.url).pathname}`, turn: r.headers.get("X-Console-Token"), body: await r.json() });
    return Response.json({ id: "j1", not_met });
  }) as typeof globalThis.fetch;
  const input = { items: ["3"], reason: "the API is gone", follow_up: "j2" };
  const { privateKey } = await generateDeviceKeys();
  expect((await personClient({ baseUrl: "https://hub.example", fetch }).closeUnmet("j1", input)).not_met).toEqual(not_met);
  await deviceClient({ baseUrl: "https://hub.example", deviceId: "d1", privateKey, fetch }).consoleTurn("tok").closeUnmet("j1", input);
  expect(seen).toEqual([
    { call: "POST /v1/jobs/j1/close-unmet", turn: null, body: input },
    { call: "POST /d/v1/console/jobs/j1/close-unmet", turn: "tok", body: input },
  ]);
});
