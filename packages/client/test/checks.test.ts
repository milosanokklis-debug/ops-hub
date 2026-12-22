import { expect, it } from "vitest";
import { deviceClient, generateDeviceKeys, personClient } from "../src/index.js";

it("v3.97 the Taskmaster's calls send the contract's routes and bodies; an empty queue is null", async () => {
  const seen: string[] = [];
  const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const r = new Request(input, init);
    const path = r.url.slice("https://hub.example".length);
    seen.push(`${r.method} ${path} ${await r.text()}`.trim());
    return path.endsWith("/claim") ? new Response(null, { status: 204 }) : Response.json({});
  }) as typeof globalThis.fetch;
  const { privateKey } = await generateDeviceKeys();
  const device = deviceClient({ baseUrl: "https://hub.example", deviceId: "d1", privateKey, fetch });
  expect(await device.claimCheck(true)).toBeNull();
  await device.releaseCheck("c1", { token: "t", reason: "r" });
  await device.settleCheck("c1", { token: "t", outcome: "confirmed", versions: {}, items: [], cleaned_up: true });
  await device.fixCheck("c1", { token: "t", fingerprint: "f", title: "t", evidence: "e", fix_wanted: "w", repo: "o/r" });
  await device.addOwnerTodo("j1", { fingerprint: "f", title: "t", steps: "s", blocks: "b" });
  const person = personClient({ baseUrl: "https://hub.example", fetch });
  await person.listChecks({ lane: "hub", state: "waiting" });
  await person.jobCheck("j1");
  await person.listOwnerTodos({ state: "open" });
  await person.completeOwnerTodo("t1");
  await person.dismissOwnerTodo("t1");
  expect(seen).toEqual([
    'POST /d/v1/checks/claim {"idle":true}',
    'POST /d/v1/checks/c1/release {"token":"t","reason":"r"}',
    'POST /d/v1/checks/c1/result {"token":"t","outcome":"confirmed","versions":{},"items":[],"cleaned_up":true}',
    'POST /d/v1/checks/c1/fix {"token":"t","fingerprint":"f","title":"t","evidence":"e","fix_wanted":"w","repo":"o/r"}',
    'POST /d/v1/jobs/j1/owner-todos {"fingerprint":"f","title":"t","steps":"s","blocks":"b"}',
    "GET /v1/checks?lane=hub&state=waiting",
    "GET /v1/jobs/j1/check",
    "GET /v1/owner-todos?state=open",
    "POST /v1/owner-todos/t1/done {}",
    "POST /v1/owner-todos/t1/dismiss {}",
  ]);
});
