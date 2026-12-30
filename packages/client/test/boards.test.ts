import { describe, expect, it } from "vitest";
import { deviceClient, generateDeviceKeys, personClient, type BoardChat } from "../src/index.js";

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

it("v3.113 getBoardChat reads the conversation with a board's manager, its memory and its results", async () => {
  const at = "2026-12-28T10:00:00.000Z";
  const chat: BoardChat = {
    board: { id: "p 1", lane: "work", kind: "project", name: "P", mode: "managed", goal: "g", state: "active" },
    messages: [
      { seq: 1, board_id: "p 1", kind: "message", job_id: null, text: "Aim higher", actor: "person:o", created_at: at, read_at: at, reply_to: null, proposal: null },
      { seq: 2, board_id: "p 1", kind: "log", job_id: null, text: "Save this", actor: "device:d", created_at: at, read_at: null, reply_to: 1, proposal: { goal: "Higher" } },
    ],
    memory: [{ id: 4, kind: "decision", text: "Login first", message_seq: 1, actor: "device:d", created_at: at }],
    results: [{ seq: 9, job_id: "j1", text: "manager: retry: network", actor: "device:d", created_at: at }],
  };
  const seen: string[] = [];
  const f = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init);
    seen.push(`${req.method} ${new URL(req.url).pathname}`);
    return Response.json(chat);
  }) as typeof fetch;
  const got = await personClient({ baseUrl, fetch: f }).getBoardChat("p 1");
  expect(seen).toEqual(["GET /v1/boards/p%201/chat"]);
  expect(got).toEqual(chat);
});

it("v3.122 the PM log calls build the path with an encoded id, the lane and the cursor", async () => {
  const { f, seen } = fakeFetch();
  const c = personClient({ baseUrl, fetch: f });
  await c.getBoardPmLog("p 1");
  await c.getBoardPmLog("p1", { before: "1767000000000-12" });
  await c.getBoardPmLog("p1", { after: "12" });
  await c.getLanePmLog({ lane: "hub" });
  await c.getLanePmLog({ lane: "hub", after: "12" });
  expect(seen.map(([call]) => call)).toEqual([
    "GET /v1/boards/p%201/pm-log",
    "GET /v1/boards/p1/pm-log?before=1767000000000-12",
    "GET /v1/boards/p1/pm-log?after=12",
    "GET /v1/pm-log?lane=hub",
    "GET /v1/pm-log?lane=hub&after=12",
  ]);
});
