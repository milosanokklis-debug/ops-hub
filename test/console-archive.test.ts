import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { call, deviceReq, makeDevice, personCall, type TestDevice } from "./helpers";
import { resetConsoles } from "./console-helpers";

// v3.22: archive records of console sessions, listed and read back on request.
interface Archive { id: string; lane: string; session_id: string; reason: string; note: string | null; from_seq: number; to_seq: number; created_at: string }
interface Msg { seq: number; role: string; kind: string; body: { text?: string } }

async function dcall(d: TestDevice, method: string, path: string, body?: unknown, token?: string): Promise<Response> {
  const req = await deviceReq(d, method, path, body);
  if (token !== undefined) req.headers.set("X-Console-Token", token);
  return call(req);
}
const owner = (text: string) => personCall("POST", "/consoles/work/messages", { text });
async function turn(d: TestDevice): Promise<string> {
  const r = await dcall(d, "POST", "/console/claim", {});
  return ((await r.json()) as { token: string }).token;
}
const finish = (d: TestDevice, token: string) => dcall(d, "POST", "/console/finish", { outcome: "done" }, token);
const reply = (d: TestDevice, token: string, text: string, kind = "text") =>
  dcall(d, "POST", "/console/messages", { messages: [{ kind, body: { text } }] }, token);

let w: TestDevice;
beforeEach(async () => {
  await resetConsoles();
  await env.DB.prepare("DELETE FROM console_archives").run();
  w = await makeDevice("work");
});

describe("console archives (v3.22)", () => {
  it("the device archives a session; list and messages show its text range; a second archive starts after the first", async () => {
    const start = (await env.DB.prepare("SELECT COALESCE(MAX(seq), 0) AS s FROM console_messages").first<{ s: number }>())!.s;
    await owner("one");
    let t = await turn(w);
    await reply(w, t, "answer one");
    await reply(w, t, "reading", "tool");
    await finish(w, t);
    await owner("two");
    t = await turn(w);
    const r = await dcall(w, "POST", "/console/archive", { session_id: "S1", reason: "idle", note: "open: none" }, t);
    expect(r.status).toBe(201);
    const a = (await r.json()) as Archive;
    expect(a).toMatchObject({ lane: "work", session_id: "S1", reason: "idle", note: "open: none", from_seq: 1 });
    expect(a.to_seq).toBeGreaterThan(start + 3);

    const list = (await (await dcall(w, "GET", "/console/archives", undefined, t)).json()) as Archive[];
    expect(list.map((x) => x.id)).toEqual([a.id]);
    const msgs = (await (await dcall(w, "GET", `/console/archives/${a.id}/messages`, undefined, t)).json()) as Msg[];
    const ours = msgs.filter((m) => m.seq > start);
    expect(ours.map((m) => [m.role, m.body.text])).toEqual([["owner", "one"], ["console", "answer one"], ["owner", "two"]]);
    expect(msgs.every((m) => m.kind === "text" && ["owner", "console"].includes(m.role))).toBe(true);
    const lim = (await (await dcall(w, "GET", `/console/archives/${a.id}/messages?limit=1`, undefined, t)).json()) as Msg[];
    expect(lim.length).toBe(1);

    await reply(w, t, "answer two");
    await finish(w, t);
    await owner("three");
    t = await turn(w);
    const b = (await (await dcall(w, "POST", "/console/archive", { session_id: "S2", reason: "context" }, t)).json()) as Archive;
    expect(b.from_seq).toBe(a.to_seq + 1);
    const persons = (await (await personCall("GET", "/consoles/work/archives")).json()) as Archive[];
    expect(persons.map((x) => x.id)).toEqual([b.id, a.id]);
    const pm = (await (await personCall("GET", `/consoles/work/archives/${b.id}/messages`)).json()) as Msg[];
    expect(pm.map((m) => m.body.text)).toEqual(["answer two", "three"]);
    expect((await personCall("GET", `/consoles/personal/archives/${b.id}/messages`)).status).toBe(404);
  });

  it("archive calls without a turn token are 401; a bad reason is 422", async () => {
    expect((await dcall(w, "POST", "/console/archive", { session_id: "S", reason: "idle" })).status).toBe(401);
    expect((await dcall(w, "GET", "/console/archives")).status).toBe(401);
    await owner("x");
    const t = await turn(w);
    expect((await dcall(w, "POST", "/console/archive", { session_id: "S", reason: "bored" }, t)).status).toBe(422);
  });

  it("another lane's archive is 404 to the device", async () => {
    await env.DB.prepare("INSERT INTO console_archives (id, lane, session_id, reason, from_seq, to_seq, created_at) VALUES ('pa', 'personal', 'P', 'idle', 1, 2, ?)")
      .bind(new Date().toISOString()).run();
    await owner("x");
    const t = await turn(w);
    expect((await dcall(w, "GET", "/console/archives/pa/messages", undefined, t)).status).toBe(404);
    expect((await (await dcall(w, "GET", "/console/archives", undefined, t)).json())).toEqual([]);
  });

  it("a person reset archives the set session with reason owner; with no session it writes none", async () => {
    await personCall("POST", "/consoles/work/reset", {});
    expect((await (await personCall("GET", "/consoles/work/archives")).json())).toEqual([]);
    await env.DB.prepare("UPDATE consoles SET session_id = 'S9' WHERE lane = 'work'").run();
    await personCall("POST", "/consoles/work/reset", {});
    const list = (await (await personCall("GET", "/consoles/work/archives")).json()) as Archive[];
    expect(list.map((x) => [x.session_id, x.reason])).toEqual([["S9", "owner"]]);
  });

  it("a retried archive in the same turn returns the stored one with 200", async () => {
    await owner("one");
    const t = await turn(w);
    const first = await dcall(w, "POST", "/console/archive", { session_id: "S1", reason: "idle" }, t);
    expect(first.status).toBe(201);
    const a = (await first.json()) as Archive;
    const again = await dcall(w, "POST", "/console/archive", { session_id: "S1", reason: "idle" }, t);
    expect(again.status).toBe(200);
    expect(((await again.json()) as Archive).id).toBe(a.id);
    const list = (await (await dcall(w, "GET", "/console/archives", undefined, t)).json()) as Archive[];
    expect(list.map((x) => x.id)).toEqual([a.id]);
  });

  it("an archive of an empty range is 409 nothing_to_archive and no inverted row is stored", async () => {
    await owner("one");
    const t = await turn(w);
    await owner("two");
    await env.DB.prepare("UPDATE consoles SET session_id = 'S0' WHERE lane = 'work'").run();
    await personCall("POST", "/consoles/work/reset", {});
    const r = await dcall(w, "POST", "/console/archive", { session_id: "S2", reason: "idle" }, t);
    expect(r.status).toBe(409);
    expect(((await r.json()) as { error: string }).error).toBe("nothing_to_archive");
    const bad = await env.DB.prepare("SELECT COUNT(*) AS n FROM console_archives WHERE from_seq > to_seq").first<{ n: number }>();
    expect(bad!.n).toBe(0);
  });

  it("a person reset with nothing after the last archive writes no archive", async () => {
    await env.DB.prepare("INSERT INTO console_archives (id, lane, session_id, reason, from_seq, to_seq, created_at) SELECT 'ra', 'work', 'S0', 'idle', 1, COALESCE(MAX(seq), 0), ? FROM console_messages WHERE lane = 'work'")
      .bind(new Date().toISOString()).run();
    await env.DB.prepare("UPDATE consoles SET session_id = 'S9' WHERE lane = 'work'").run();
    await personCall("POST", "/consoles/work/reset", {});
    const bad = await env.DB.prepare("SELECT COUNT(*) AS n FROM console_archives WHERE from_seq > to_seq").first<{ n: number }>();
    expect(bad!.n).toBe(0);
    expect(((await (await personCall("GET", "/consoles/work/archives")).json()) as Archive[]).map((x) => x.id)).toEqual(["ra"]);
  });

  it("v3.59 a terminal 2 reset archives terminal 2's range only; the lane list shows both terminals with their terminal", async () => {
    await owner("t1 text");
    await personCall("POST", "/consoles/work/terminals", {});
    await personCall("POST", "/consoles/work/messages?terminal=2", { text: "t2 text" });
    await owner("t1 later");
    await env.DB.prepare("UPDATE consoles SET session_id = 'S' || terminal WHERE lane = 'work'").run();
    await personCall("POST", "/consoles/work/reset?terminal=2", {});
    await personCall("POST", "/consoles/work/reset", {});
    const list = (await (await personCall("GET", "/consoles/work/archives")).json()) as (Archive & { terminal: number })[];
    expect(list.map((x) => [x.session_id, x.terminal]).sort()).toEqual([["S1", 1], ["S2", 2]]);
    const two = list.find((x) => x.terminal === 2)!;
    const pm = (await (await personCall("GET", `/consoles/work/archives/${two.id}/messages`)).json()) as Msg[];
    expect(pm.map((m) => m.body.text)).toEqual(["t2 text"]);
    const one = list.find((x) => x.terminal === 1)!;
    const m1 = (await (await personCall("GET", `/consoles/work/archives/${one.id}/messages`)).json()) as Msg[];
    expect(m1.map((m) => m.body.text).filter((t) => t?.startsWith("t1"))).toEqual(["t1 text", "t1 later"]);
  });
});
