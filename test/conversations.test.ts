import { describe, expect, it } from "vitest";
import { countRows, deviceCall, makeDevice, personCall } from "./helpers";

const cid = () => `conv-${crypto.randomUUID().slice(0, 8)}`;
interface Msg { id: string; conversation_id: string; role: string; text: string; data: unknown; at: string }

describe("conversations", () => {
  it("AC-1.1 a device post is read back by a person, oldest first", async () => {
    const d = await makeDevice("personal");
    const c = cid();
    const r1 = await deviceCall(d, "POST", `/conversations/${c}/messages`, { role: "user", text: "hi" });
    expect(r1.status).toBe(200);
    const m1 = (await r1.json()) as Msg;
    expect(m1.conversation_id).toBe(c);
    expect(m1.role).toBe("user");
    expect(m1.text).toBe("hi");
    expect(typeof m1.id).toBe("string");
    expect(Number.isNaN(Date.parse(m1.at))).toBe(false);
    await deviceCall(d, "POST", `/conversations/${c}/messages`, { role: "assistant", text: "hello", data: { a: 1 } });
    await deviceCall(d, "POST", `/conversations/${c}/messages`, { role: "tool", text: "ran" });
    const got = (await (await personCall("GET", `/conversations/${c}`)).json()) as Msg[];
    expect(got.map((m) => m.text)).toEqual(["hi", "hello", "ran"]);
    expect(got[0]).toEqual(m1);
    expect(got[1].data).toEqual({ a: 1 });
    expect(got[0].data).toEqual({});
  });

  it("AC-1.2 an unknown conversation is an empty list", async () => {
    const r = await personCall("GET", `/conversations/${cid()}`);
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual([]);
  });

  it("AC-1.3 a work-lane device gets 403 on both routes and stores nothing", async () => {
    const w = await makeDevice("work");
    const c = cid();
    for (const r of [await deviceCall(w, "GET", `/conversations/${c}`), await deviceCall(w, "POST", `/conversations/${c}/messages`, { role: "user", text: "x" })]) {
      expect(r.status).toBe(403);
      const body = await r.json() as { error: string; detail: string };
      expect(body.error).toBe("wrong_lane");
      expect(body.detail).toContain("conversations");
      expect(body.detail).not.toContain("push");
    }
    expect(await countRows("conversation_messages", "conversation_id = ?", c)).toBe(0);
  });

  it("AC-1.4 a bad body is 422 and stores nothing", async () => {
    const d = await makeDevice("personal");
    const c = cid();
    const bad: unknown[] = [
      { role: "system", text: "x" }, { text: "x" }, { role: "user", text: "" }, { role: "user" }, { role: "user", text: 5 },
      { role: "user", text: "x", data: [] }, { role: "user", text: "x", data: "s" }, { role: "user", text: "x", extra: 1 },
      { role: "user", text: "x", data: null }, { role: "user", text: "x".repeat(100_001) },
    ];
    for (const b of bad) expect((await deviceCall(d, "POST", `/conversations/${c}/messages`, b)).status, JSON.stringify(b)).toBe(422);
    const raw = await personCall("POST", `/conversations/${c}/messages`, undefined);
    expect(raw.status).toBe(422);
    expect(await countRows("conversation_messages", "conversation_id = ?", c)).toBe(0);
  });

  it("AC-1.5 a write adds one conversation.message event", async () => {
    const d = await makeDevice("personal");
    const c = cid();
    const m = (await (await deviceCall(d, "POST", `/conversations/${c}/messages`, { role: "user", text: "e" })).json()) as Msg;
    expect(await countRows("events", "type = 'conversation.message' AND subject_id = ?", m.id)).toBe(1);
    await deviceCall(d, "POST", `/conversations/${c}/messages`, { role: "user", text: "" });
    expect(await countRows("events", "type = 'conversation.message' AND data LIKE ?", `%${c}%`)).toBe(1);
  });

  it("AC-1.7 a post with data equals the row a GET returns, with one event", async () => {
    const d = await makeDevice("personal");
    const c = cid();
    const m = (await (await deviceCall(d, "POST", `/conversations/${c}/messages`, { role: "user", text: "x", data: { k: 1 } })).json()) as Msg;
    const got = (await (await personCall("GET", `/conversations/${c}`)).json()) as Msg[];
    expect(got).toEqual([m]);
    expect(m.data).toEqual({ k: 1 });
    expect(await countRows("events", "type = 'conversation.message' AND subject_id = ?", m.id)).toBe(1);
  });

  it("AC-1.6 conversations are separate, and a person post is readable by a device", async () => {
    const d = await makeDevice("personal");
    const a = cid();
    const b = cid();
    await personCall("POST", `/conversations/${a}/messages`, { role: "user", text: "from web" });
    await personCall("POST", `/conversations/${b}/messages`, { role: "user", text: "other" });
    const got = (await (await deviceCall(d, "GET", `/conversations/${a}`)).json()) as Msg[];
    expect(got.map((m) => m.text)).toEqual(["from web"]);
  });
});
