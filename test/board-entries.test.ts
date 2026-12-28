import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { accessToken, deviceCall, makeDevice, personCall, type TestDevice } from "./helpers";
import { newProject } from "./project-helpers";

interface Entry { seq: number; board_id: string; kind: string; job_id: string | null; text: string; actor: string; created_at: string; read_at: string | null }
let work: TestDevice;
let hub: TestDevice;

beforeAll(async () => {
  work = await makeDevice("work");
  hub = await makeDevice("hub");
});

const refusal = async (r: Response) => [r.status, ((await r.json()) as { error: string }).error];
const say = (board: string, text: string, token?: string) => personCall("POST", `/boards/${board}/messages`, { text }, token);
const unread = async (d: TestDevice) => {
  const r = await deviceCall(d, "GET", "/boards/messages");
  expect(r.status).toBe(200);
  return (await r.json()) as Entry[];
};
const boardLog = async (board: string) => ((await (await personCall("GET", `/boards/${board}`)).json()) as { log: Entry[] }).log;
const managed = () => newProject({ mode: "managed", goal: "Ship it" });

describe("owner messages to a board (v3.109)", () => {
  it("the owner's message is unread for its lane until a device marks it read", async () => {
    const p = await managed();
    const sent = await say(p.id, "  Do the login first  ");
    expect(sent.status).toBe(201);
    const m = (await sent.json()) as Entry;
    expect(m).toMatchObject({ board_id: p.id, kind: "message", job_id: null, text: "Do the login first", actor: "person:owner@example.edu", read_at: null });
    const standing = (await (await say("general-work", "What is stuck?")).json()) as Entry;

    expect((await unread(work)).map((x) => x.seq)).toEqual([m.seq, standing.seq]);
    expect(await unread(hub)).toEqual([]);

    const read = await deviceCall(work, "POST", `/boards/messages/${m.seq}/read`, {});
    expect(read.status).toBe(200);
    const readAt = ((await read.json()) as Entry).read_at;
    expect(readAt).not.toBeNull();
    expect((await unread(work)).map((x) => x.seq)).toEqual([standing.seq]);
    const again = await deviceCall(work, "POST", `/boards/messages/${m.seq}/read`, {});
    expect([again.status, ((await again.json()) as Entry).read_at]).toEqual([200, readAt]);
    expect(await boardLog(p.id)).toEqual([{ ...m, read_at: readAt }]);
  });

  it("only the owner writes one: a device, another person and a service token are 403", async () => {
    const p = await managed();
    expect(await refusal(await deviceCall(work, "POST", `/boards/${p.id}/messages`, { text: "x" }))).toEqual([403, "forbidden"]);
    expect(await refusal(await say(p.id, "x", await accessToken({ email: "friend@example.edu" })))).toEqual([403, "forbidden"]);
    expect(await refusal(await say(p.id, "x", await accessToken({ sub: "", common_name: "other.access" })))).toEqual([403, "forbidden"]);
    expect(await boardLog(p.id)).toEqual([]);
  });

  it("a classic or archived project is 409, an unknown board 404, a blank text 422", async () => {
    expect(await refusal(await say((await newProject()).id, "x"))).toEqual([409, "bad_state"]);
    const p = await managed();
    await env.DB.prepare("UPDATE projects SET state = 'archived' WHERE id = ?").bind(p.id).run();
    expect(await refusal(await say(p.id, "x"))).toEqual([409, "bad_state"]);
    expect((await say("nope", "x")).status).toBe(404);
    expect((await say("general-work", "   ")).status).toBe(422);
  });

  it("a device of another lane does not mark a message read, and an unknown message is 404", async () => {
    const m = (await (await say("general-work", "x")).json()) as Entry;
    expect(await refusal(await deviceCall(hub, "POST", `/boards/messages/${m.seq}/read`, {}))).toEqual([403, "wrong_lane"]);
    expect((await unread(work)).map((x) => x.seq)).toContain(m.seq);
    expect((await deviceCall(work, "POST", "/boards/messages/999999/read", {})).status).toBe(404);
    const log = (await (await deviceCall(work, "POST", "/boards/general-work/log", { text: "manager: note: x" })).json()) as Entry;
    expect((await deviceCall(work, "POST", `/boards/messages/${log.seq}/read`, {})).status).toBe(404);
  });
});

describe("the log of a standing board (v3.109)", () => {
  it("a lane device's entry shows on the board and, when it starts with manager:, as pm", async () => {
    await env.DB.prepare("INSERT INTO jobs (id, lane, repo, path, title, prompt, idempotency_key, state, created_at, updated_at, flow, standing_board) VALUES ('l-1', 'hub', 'o/r', '.', 't', 'p', 'l-1', 'building', '2026-12-10', '2026-12-10', 'v3', 'hub-fixes')").run();
    const r = await deviceCall(hub, "POST", "/boards/hub-fixes/log", { text: "manager: retry: the network was down", job_id: "l-1" });
    expect(r.status).toBe(201);
    const e = (await r.json()) as Entry;
    expect(e).toMatchObject({ board_id: "hub-fixes", kind: "log", job_id: "l-1", actor: `device:${hub.id}` });
    await deviceCall(hub, "POST", "/boards/hub-fixes/log", { text: "something else" });
    expect((await boardLog("hub-fixes")).map((x) => x.text)).toEqual(["something else", "manager: retry: the network was down"]);
    const overview = (await (await personCall("GET", "/boards")).json()) as { id: string; pm: unknown }[];
    expect(overview.find((b) => b.id === "hub-fixes")!.pm).toEqual({ at: e.created_at, actor: e.actor, text: e.text });
    expect(await unread(hub)).toEqual([]);
  });

  it("the board carries only its newest 20 entries", async () => {
    for (let i = 1; i <= 22; i++) await deviceCall(hub, "POST", "/boards/general-hub/log", { text: `manager: note: ${i}` });
    const log = await boardLog("general-hub");
    expect([log.length, log[0].text, log[19].text]).toEqual([20, "manager: note: 22", "manager: note: 3"]);
  });

  it("a person is refused, a project is 409, another lane 403 and a job of another board 422", async () => {
    expect((await personCall("POST", "/boards/hub-fixes/log", { text: "x" })).status).toBe(404);
    const p = await managed();
    expect(await refusal(await deviceCall(work, "POST", `/boards/${p.id}/log`, { text: "x" }))).toEqual([409, "bad_state"]);
    expect(await refusal(await deviceCall(work, "POST", "/boards/hub-fixes/log", { text: "x" }))).toEqual([403, "wrong_lane"]);
    expect((await deviceCall(hub, "POST", "/boards/general-hub/log", { text: "x", job_id: "l-1" })).status).toBe(422);
  });
});
