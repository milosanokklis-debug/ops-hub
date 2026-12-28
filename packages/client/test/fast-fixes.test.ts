import { expect, it } from "vitest";
import pkg from "../package.json";
import { deviceClient, generateDeviceKeys, type FastFix } from "../src/index.js";

it("v3.115: a device opens a fast fix record and moves it on", async () => {
  const seen: unknown[] = [];
  const f = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init);
    seen.push([req.method, new URL(req.url).pathname, JSON.parse(await req.text())]);
    return Response.json({ id: "f1", state: "open" });
  }) as typeof fetch;
  const c = deviceClient({ baseUrl: "https://hub.example/", deviceId: "d1", privateKey: (await generateDeviceKeys()).privateKey, fetch: f });
  const input = { job_id: "j1", repo: "o/r", reason: "w", fast_pr: "https://github.com/o/r/pull/1", fast_sha: "a", starter: "devops" as const };
  const made: FastFix = await c.openFastFix(input);
  expect(made.id).toBe("f1");
  await c.setFastFix("f1", { state: "merged" });
  expect(seen).toEqual([["POST", "/d/v1/fast-fixes", input], ["POST", "/d/v1/fast-fixes/f1", { state: "merged" }]]);
  expect(pkg.version).toBe("0.64.0");
});
