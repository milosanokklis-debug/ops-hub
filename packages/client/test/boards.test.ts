import { describe, expect, it } from "vitest";
import { deviceClient, generateDeviceKeys, personClient } from "../src/index.js";

function fakeFetch() {
  const seen: [string, unknown][] = [];
  const f = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init);
    const url = new URL(req.url);
    const body = await req.text();
    seen.push([`${req.method} ${url.pathname}${url.search}`, body ? JSON.parse(body) : undefined]);
    return Response.json({ ok: 1 });
  }) as typeof fetch;
  return { f, seen };
}

const baseUrl = "https://hub.example";

describe("v3.104 board calls", () => {
  it("the person client sends each call with the contract method, path and body", async () => {
    const { f, seen } = fakeFetch();
    const c = personClient({ baseUrl, fetch: f });
    await c.listBoards();
    await c.listBoards({ lane: "work" });
    await c.getBoard("p 1");
    await c.setJobPriority("j1", 0);
    await c.moveJob("j1", "general-work");
    expect(seen).toEqual([
      ["GET /v1/boards", undefined],
      ["GET /v1/boards?lane=work", undefined],
      ["GET /v1/boards/p%201", undefined],
      ["POST /v1/jobs/j1/priority", { priority: 0 }],
      ["POST /v1/jobs/j1/board", { board_id: "general-work" }],
    ]);
  });

  it("the device client has the same calls, and a console turn changes a priority and moves a job", async () => {
    const { f, seen } = fakeFetch();
    const { privateKey } = await generateDeviceKeys();
    const d = deviceClient({ baseUrl, deviceId: "d1", privateKey, fetch: f });
    await d.listBoards();
    await d.getBoard("hub-fixes");
    await d.setJobPriority("j1", 3);
    await d.moveJob("j1", "p1");
    const turn = d.consoleTurn("tok");
    await turn.setJobPriority("j1", 1);
    await turn.moveJob("j1", "p1");
    expect(seen).toEqual([
      ["GET /d/v1/boards", undefined],
      ["GET /d/v1/boards/hub-fixes", undefined],
      ["POST /d/v1/jobs/j1/priority", { priority: 3 }],
      ["POST /d/v1/jobs/j1/board", { board_id: "p1" }],
      ["POST /d/v1/console/jobs/j1/priority", { priority: 1 }],
      ["POST /d/v1/console/jobs/j1/board", { board_id: "p1" }],
    ]);
  });
});
