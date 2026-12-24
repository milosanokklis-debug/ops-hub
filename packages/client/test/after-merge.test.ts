import { expect, it } from "vitest";
import { deviceClient, generateDeviceKeys, personClient } from "../src/index.js";

it("f25e64b8 setAfterMerge sends the v3.101 calls of a person and of an owner's console turn", async () => {
  const seen: { call: string; turn: string | null; body: unknown }[] = [];
  const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const r = new Request(input, init);
    seen.push({ call: `${r.method} ${new URL(r.url).pathname}`, turn: r.headers.get("X-Console-Token"), body: await r.json() });
    return Response.json({ id: "j1", after_merge: ["3"] });
  }) as typeof globalThis.fetch;
  const input = { items: ["3"], reason: "only in prod" };
  const { privateKey } = await generateDeviceKeys();
  expect(await personClient({ baseUrl: "https://hub.example", fetch }).setAfterMerge("j1", input)).toMatchObject({ after_merge: ["3"] });
  await deviceClient({ baseUrl: "https://hub.example", deviceId: "d1", privateKey, fetch }).consoleTurn("tok").setAfterMerge("j1", input);
  expect(seen).toEqual([
    { call: "POST /v1/jobs/j1/after-merge", turn: null, body: input },
    { call: "POST /d/v1/console/jobs/j1/after-merge", turn: "tok", body: input },
  ]);
});
