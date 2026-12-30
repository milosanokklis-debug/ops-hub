import { expect, it } from "vitest";
import pkg from "../package.json";
import { personClient, type ManagedMode } from "../src/index.js";

it("v3.118: a person reads whether managed mode is ready, and the owner sets the default mode", async () => {
  const seen: unknown[] = [];
  const f = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init);
    const text = await req.text();
    seen.push([req.method, new URL(req.url).pathname, text && JSON.parse(text)]);
    return Response.json({ default_mode: "classic", ready: false, conditions: [{ key: "finished_work", state: "not_enough_data", projects: [] }] });
  }) as typeof fetch;
  const c = personClient({ baseUrl: "https://hub.example/", fetch: f });
  const m: ManagedMode = await c.getManagedMode();
  expect([m.default_mode, m.conditions[0].key]).toEqual(["classic", "finished_work"]);
  await c.setDefaultMode("managed", { confirm_not_ready: true });
  await c.setDefaultMode("classic");
  expect(seen).toEqual([
    ["GET", "/v1/managed-mode", ""],
    ["PUT", "/v1/managed-mode", { default_mode: "managed", confirm_not_ready: true }],
    ["PUT", "/v1/managed-mode", { default_mode: "classic" }],
  ]);
  expect(pkg.version).toBe("0.68.0");
});
