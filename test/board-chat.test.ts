import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { countRows, deviceCall, makeDevice, personCall, type TestDevice } from "./helpers";
import { newProject } from "./project-helpers";

interface Said { seq: number; board_id: string; kind: string; text: string; actor: string; read_at: string | null; reply_to: number | null; proposal: unknown }
interface Item { id: number; kind: string; text: string; message_seq: number | null; actor: string; created_at: string }
interface Result { seq: number; job_id: string | null; text: string; actor: string; created_at: string }
interface Chat { board: { id: string; mode: string | null }; messages: Said[]; memory: Item[]; results: Result[] }
let work: TestDevice;
let hub: TestDevice;

beforeAll(async () => {
  work = await makeDevice("work");
  hub = await makeDevice("hub");
});

const refusal = async (r: Response) => [r.status, ((await r.json()) as { error: string }).error];
const managed = () => newProject({ mode: "managed", goal: "Ship it" });
const say = async (board: string, text = "Do the login first") => (await (await personCall("POST", `/boards/${board}/messages`, { text })).json()) as Said;
const reply = (board: string, b: unknown, d = work) => deviceCall(d, "POST", `/boards/${board}/replies`, b);
const remember = (board: string, b: unknown, d = work) => deviceCall(d, "POST", `/boards/${board}/memory`, b);
const forget = (board: string, id: number, d = work) => deviceCall(d, "POST", `/boards/${board}/memory/${id}/remove`, {});
const chat = async (board: string, d = work) => {
  const r = await deviceCall(d, "GET", `/boards/${board}/chat`);
  expect(r.status).toBe(200);
  return (await r.json()) as Chat;
};
const saved = async (r: Response) => {
  expect(r.status).toBe(201);
  return (await r.json()) as Item;
};

describe("the manager's reply (v3.113)", () => {
  it("shows in the chat under its message, for the device and the owner, and not in the board's log", async () => {
    const p = await managed();
    const m = await say(p.id);
    const r = await reply(p.id, { reply_to: m.seq, text: "  The login runs first now.  " });
    expect(r.status).toBe(201);
    const answer = (await r.json()) as Said;
    expect(answer).toMatchObject({ board_id: p.id, kind: "log", text: "The login runs first now.", reply_to: m.seq, proposal: null, actor: `device:${work.id}` });

    const seen = await chat(p.id);
    expect(seen.board).toMatchObject({ id: p.id, mode: "managed" });
    expect(seen.messages).toEqual([{ ...m, reply_to: null, proposal: null }, answer]);
    expect(await (await personCall("GET", `/boards/${p.id}/chat`)).json()).toEqual(seen);
    const board = (await (await personCall("GET", `/boards/${p.id}`)).json()) as { log: unknown[] };
    expect(board.log).toEqual([m]);
  });

  it("on a standing board is never the overview's last manager entry nor a result", async () => {
    const m = await say("general-work");
    await deviceCall(work, "POST", "/boards/general-work/log", { text: "manager: note: seen" });
    expect((await reply("general-work", { reply_to: m.seq, text: "manager: all is well" })).status).toBe(201);
    const overview = (await (await personCall("GET", "/boards")).json()) as { id: string; pm: { text: string } }[];
    expect(overview.find((b) => b.id === "general-work")!.pm.text).toBe("manager: note: seen");
    expect((await chat("general-work")).results.map((x) => x.text)).toEqual(["manager: note: seen"]);
  });

  it("answers only an owner message of this board", async () => {
    const [a, b] = [await managed(), await managed()];
    const m = await say(a.id);
    const log = (await (await deviceCall(work, "POST", "/boards/general-work/log", { text: "manager: note: x" })).json()) as Said;
    const answer = (await (await reply(a.id, { reply_to: m.seq, text: "ok" })).json()) as Said;
    expect(await refusal(await reply(b.id, { reply_to: m.seq, text: "x" }))).toEqual([422, "bad_body"]);
    for (const seq of [999_999, log.seq, answer.seq, null, "1", 1.5]) expect((await reply(a.id, { reply_to: seq, text: "x" })).status, String(seq)).toBe(422);
    expect((await reply(a.id, { reply_to: m.seq, text: "  " })).status).toBe(422);
    expect((await chat(b.id)).messages).toEqual([]);
  });

  it("a person, the owner included, cannot post one or write memory; another lane is 403", async () => {
    const p = await managed();
    const m = await say(p.id);
    expect((await personCall("POST", `/boards/${p.id}/replies`, { reply_to: m.seq, text: "x" })).status).toBe(404);
    expect((await personCall("POST", `/boards/${p.id}/memory`, { kind: "open", text: "x" })).status).toBe(404);
    const item = await saved(await remember(p.id, { kind: "open", text: "x" }));
    expect((await personCall("POST", `/boards/${p.id}/memory/${item.id}/remove`, {})).status).toBe(404);
    for (const r of [await reply(p.id, { reply_to: m.seq, text: "x" }, hub), await remember(p.id, { kind: "open", text: "x" }, hub), await forget(p.id, item.id, hub), await deviceCall(hub, "GET", `/boards/${p.id}/chat`)]) {
      expect(await refusal(r)).toEqual([403, "wrong_lane"]);
    }
    expect((await chat(p.id)).messages).toHaveLength(1);
  });

  it("a classic or archived project is 409 on every write, an unknown board 404", async () => {
    const classic = await newProject();
    const archived = await managed();
    const m = await say(archived.id);
    await env.DB.prepare("UPDATE projects SET state = 'archived' WHERE id = ?").bind(archived.id).run();
    for (const id of [classic.id, archived.id]) {
      expect(await refusal(await reply(id, { reply_to: m.seq, text: "x" }))).toEqual([409, "bad_state"]);
      expect(await refusal(await remember(id, { kind: "open", text: "x" }))).toEqual([409, "bad_state"]);
      expect(await refusal(await forget(id, 1))).toEqual([409, "bad_state"]);
    }
    expect((await deviceCall(work, "GET", "/boards/nope/chat")).status).toBe(404);
  });
});

describe("a proposal (v3.113)", () => {
  it("is stored with the reply and leaves the goal and limits unchanged", async () => {
    const p = await managed();
    const m = await say(p.id, "Aim for the beta, and you may spend");
    const proposal = { goal: " Ship the beta ", limits: { rules: { money: "allow" } } };
    expect((await reply(p.id, { reply_to: m.seq, text: "Save this to change it.", proposal })).status).toBe(201);
    expect((await chat(p.id)).messages[1].proposal).toEqual({ goal: "Ship the beta", limits: { rules: { money: "allow" }, notes: [] } });
    expect(await (await personCall("GET", `/projects/${p.id}`)).json()).toMatchObject({ goal: "Ship it", limits: null, limits_draft: null });
  });

  it("is checked as the goal and the limits are, and a standing board has none", async () => {
    const p = await managed();
    const m = await say(p.id);
    for (const proposal of [null, [], {}, { mode: "classic" }, { goal: " " }, { goal: null }, { limits: { rules: { fly: "ask" } } }, { limits: {} }]) {
      expect((await reply(p.id, { reply_to: m.seq, text: "x", proposal })).status, JSON.stringify(proposal)).toBe(422);
    }
    const s = await say("general-work");
    expect((await reply("general-work", { reply_to: s.seq, text: "x", proposal: { goal: "g" } })).status).toBe(422);
  });
});

describe("a board's memory (v3.113)", () => {
  it("is this board's alone: board B neither shows, replaces nor removes board A's item", async () => {
    const [a, b] = [await managed(), await managed()];
    const m = await say(a.id);
    const item = await saved(await remember(a.id, { kind: "decision", text: "  Login before billing ", message_seq: m.seq }));
    expect(item).toMatchObject({ kind: "decision", text: "Login before billing", message_seq: m.seq, actor: `device:${work.id}` });
    expect((await chat(a.id)).memory).toEqual([item]);

    expect((await chat(b.id)).memory).toEqual([]);
    expect(await refusal(await remember(b.id, { kind: "decision", text: "x", replaces: item.id }))).toEqual([404, "not_found"]);
    expect(await refusal(await forget(b.id, item.id))).toEqual([404, "not_found"]);
    expect((await remember(b.id, { kind: "decision", text: "x", message_seq: m.seq })).status).toBe(422);
    expect((await chat(a.id)).memory).toEqual([item]);
    expect((await chat(b.id)).memory).toEqual([]);
  });

  it("replaces swaps one item, remove drops one, and an item removed is 404", async () => {
    const p = await managed();
    const old = await saved(await remember(p.id, { kind: "open", text: "Which vendor?" }));
    const kept = await saved(await remember(p.id, { kind: "preference", text: "Short answers" }));
    const next = await saved(await remember(p.id, { kind: "decision", text: "Vendor A", replaces: old.id }));
    expect(next).toMatchObject({ id: old.id, kind: "decision", text: "Vendor A" });
    expect((await chat(p.id)).memory).toEqual([next, kept]);
    expect((await forget(p.id, next.id)).status).toBe(200);
    expect((await chat(p.id)).memory).toEqual([kept]);
    expect((await forget(p.id, next.id)).status).toBe(404);
  });

  it("holds 30 items: item 31 is refused, a swap still works", async () => {
    const p = await managed();
    let last = 0;
    for (let i = 1; i <= 30; i++) last = (await saved(await remember(p.id, { kind: "open", text: `point ${i}` }))).id;
    expect(await refusal(await remember(p.id, { kind: "open", text: "point 31" }))).toEqual([409, "memory_full"]);
    await saved(await remember(p.id, { kind: "open", text: "swapped", replaces: last }));
    expect(await countRows("board_memory", "board_id = ?", p.id)).toBe(30);
  });

  it("refuses a bad kind, a long or blank text, an unknown field and a message that is not the owner's with 422", async () => {
    const p = await managed();
    const m = await say(p.id);
    const answer = (await (await reply(p.id, { reply_to: m.seq, text: "ok" })).json()) as Said;
    const ok = { kind: "open", text: "x" };
    for (const b of [{ ...ok, kind: "note" }, { ...ok, text: "x".repeat(301) }, { ...ok, text: " " }, { ...ok, board_id: "x" }, { ...ok, message_seq: answer.seq }, { ...ok, message_seq: "1" }, { ...ok, replaces: "1" }]) {
      expect((await remember(p.id, b)).status, JSON.stringify(b).slice(0, 60)).toBe(422);
    }
    expect((await chat(p.id)).memory).toEqual([]);
  });
});

describe("GET /boards/:id/chat (v3.113)", () => {
  it("has the newest 30 messages and replies, oldest first, and the manager's newest 20 results, newest first", async () => {
    const p = await managed();
    for (let i = 1; i <= 16; i++) {
      const m = await say(p.id, `q${i}`);
      await reply(p.id, { reply_to: m.seq, text: `a${i}` });
    }
    for (let i = 1; i <= 22; i++) await deviceCall(work, "POST", `/projects/${p.id}/changes`, { kind: "note", text: `manager: note: ${i}` });
    await deviceCall(work, "POST", `/projects/${p.id}/changes`, { kind: "note", text: "somebody else" });
    const seen = await chat(p.id);
    expect(seen.messages.map((x) => x.text)).toEqual(Array.from({ length: 15 }, (_, i) => [`q${i + 2}`, `a${i + 2}`]).flat());
    expect(seen.results.map((x) => x.text)).toEqual(Array.from({ length: 20 }, (_, i) => `manager: note: ${22 - i}`));
    expect(Object.keys(seen.results[0]).sort()).toEqual(["actor", "created_at", "job_id", "seq", "text"]);
  });

  it("reads messages and replies through their index, not the log entries between them", async () => {
    const { results } = await env.DB.prepare("EXPLAIN QUERY PLAN SELECT seq FROM board_entries WHERE board_id = ? AND (kind = 'message' OR reply_to IS NOT NULL) ORDER BY seq DESC LIMIT 30").bind("b").all<{ detail: string }>();
    expect(results.map((r) => r.detail).join()).toContain("board_entries_chat");
  });
});
