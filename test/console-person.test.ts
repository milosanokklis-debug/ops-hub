import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { deviceCall, makeDevice, personCall } from "./helpers";
import { consoleRow, resetConsoles } from "./console-helpers";

interface Console { lane: string; state: string; session_id: string | null; reset_at: string | null; turn: unknown; last_seq: number; pending: { owner: boolean; events: number } }
interface Message { seq: number; lane: string; role: string; kind: string; body: { text?: string }; created_at: string }

const get = async (lane: string) => (await (await personCall("GET", `/consoles/${lane}`)).json()) as Console;
const post = (lane: string, text: string) => personCall("POST", `/consoles/${lane}/messages`, { text });
const messages = async (lane: string, q = "") => {
  const r = await personCall("GET", `/consoles/${lane}/messages${q}`);
  expect(r.status).toBe(200);
  return (await r.json()) as Message[];
};

beforeEach(resetConsoles);

describe("person console routes (v3.16)", () => {
  it("AC-3.1 a person reads each lane's console; unknown lane 404; a device gets 404", async () => {
    for (const lane of ["work", "personal"]) {
      const r = await personCall("GET", `/consoles/${lane}`);
      expect(r.status).toBe(200);
      const c = (await r.json()) as Console;
      expect(c).toMatchObject({ lane, state: "idle", session_id: null, reset_at: null, turn: null, pending: { owner: false, events: 0 } });
    }
    expect((await personCall("GET", "/consoles/other")).status).toBe(404);
    const d = await makeDevice("work");
    expect((await deviceCall(d, "GET", "/consoles/work")).status).toBe(404);
    expect((await deviceCall(d, "POST", "/consoles/work/messages", { text: "x" })).status).toBe(404);
  });

  it("AC-3.2 an owner message queues that lane only; ?after returns later messages of that lane, oldest first", async () => {
    const before = await get("work");
    const r = await post("work", "status of the build?");
    expect(r.status).toBe(201);
    const m = (await r.json()) as Message;
    expect(m).toMatchObject({ lane: "work", role: "owner", kind: "text", body: { text: "status of the build?" } });
    const c = await get("work");
    expect(c.state).toBe("queued");
    expect(c.pending.owner).toBe(true);
    expect(c.last_seq).toBe(m.seq);
    expect((await get("personal")).state).toBe("idle");
    const m2 = (await (await post("work", "second")).json()) as Message;
    const pm = (await (await post("personal", "personal one")).json()) as Message;
    const after = await messages("work", `?after=${before.last_seq}`);
    expect(after.map((x) => x.seq)).toEqual([m.seq, m2.seq]);
    expect((await messages("work", `?after=${m.seq}`)).map((x) => x.seq)).toEqual([m2.seq]);
    expect((await messages("work")).some((x) => x.seq === pm.seq)).toBe(false);
    expect((await messages("personal", `?after=${before.last_seq}`)).map((x) => x.seq)).toEqual([pm.seq]);
    expect((await messages("work", `?before=${m2.seq}&limit=1`)).map((x) => x.seq)).toEqual([m.seq]);
  });

  it("AC-3.3 stop on a queued console drops the waiting work and goes idle; stop on a running console makes it stopping", async () => {
    await post("work", "do a thing");
    const r = await personCall("POST", "/consoles/work/stop", {});
    expect(r.status).toBe(200);
    const c = (await r.json()) as Console;
    expect(c.state).toBe("idle");
    expect(c.pending.owner).toBe(false);
    const last = (await messages("work")).at(-1)!;
    expect(last.role).toBe("system");
    const exp = new Date(Date.now() + 600_000).toISOString();
    await env.DB.prepare("UPDATE consoles SET state = 'running', turn_id = 't1', turn_kind = 'owner', turn_device_id = 'd', turn_token_hash = 'h', turn_claimed_at = ?, turn_expires_at = ? WHERE lane = 'work'")
      .bind(new Date().toISOString(), exp).run();
    const s = (await (await personCall("POST", "/consoles/work/stop", {})).json()) as Console;
    expect(s.state).toBe("stopping");
    expect((await consoleRow("work"))?.state).toBe("stopping");
  });

  it("AC-3.4 reset clears session_id, sets reset_at and appends a system message", async () => {
    await env.DB.prepare("UPDATE consoles SET session_id = 'sess-1' WHERE lane = 'personal'").run();
    expect((await get("personal")).session_id).toBe("sess-1");
    const r = await personCall("POST", "/consoles/personal/reset", {});
    expect(r.status).toBe(200);
    const c = (await r.json()) as Console;
    expect(c.session_id).toBeNull();
    expect(c.reset_at).toBeTruthy();
    expect((await messages("personal")).at(-1)).toMatchObject({ role: "system", kind: "text" });
    expect((await consoleRow("personal"))?.resets).toBe(1);
  });

  it("history paging reads seq < before from the (lane, seq) index", async () => {
    for (let i = 1; i <= 10; i++) await post("personal", `m${i}`);
    const seqs = async (q: string) => (await messages("personal", q)).map((m) => m.seq);
    const all = await seqs("");
    const prepare = vi.spyOn(env.DB, "prepare");
    const older = await seqs(`?before=${all[5]}&limit=3`);
    const sql = prepare.mock.calls.map((c) => String(c[0])).filter((q) => q.includes("FROM console_messages"));
    prepare.mockRestore();
    expect(older).toEqual(all.slice(2, 5));
    expect(await seqs("?limit=3")).toEqual(all.slice(-3));
    expect(sql.some((q) => q.includes("lane = ? AND terminal = ? AND seq < ? ORDER BY seq DESC LIMIT ?"))).toBe(true);
    expect(sql.some((q) => q.includes("IS NULL"))).toBe(false);
  });

  it("AC-3.5 bad bodies and queries are 422 bad_body", async () => {
    const bad = [
      await personCall("POST", "/consoles/work/messages", { text: "" }),
      await personCall("POST", "/consoles/work/messages", { text: "x", extra: 1 }),
      await personCall("POST", "/consoles/work/messages", { text: "x".repeat(20_001) }),
      await personCall("POST", "/consoles/work/stop", { now: true }),
      await personCall("POST", "/consoles/work/reset", { x: 1 }),
      await personCall("GET", "/consoles/work/messages?after=abc"),
      await personCall("GET", "/consoles/work/messages?limit=0"),
      await personCall("GET", "/consoles/work/messages?limit=501"),
      await personCall("GET", "/consoles/work/messages?after=1&before=5"),
      await personCall("GET", "/consoles/work/messages?since=1"),
      await personCall("GET", "/consoles/work?x=1"),
    ];
    for (const r of bad) {
      expect(r.status).toBe(422);
      expect(((await r.json()) as { error: string }).error).toBe("bad_body");
    }
  });
});

describe("console view reads (one D1 query)", () => {
  it("GET a console runs one SELECT and reports last_seq", async () => {
    await env.DB.prepare("DELETE FROM console_messages WHERE lane = 'personal'").run();
    for (const t of ["a", "b", "c"]) await post("personal", t);
    const spy = vi.spyOn(env.DB, "prepare");
    const c = await get("personal");
    const selects = spy.mock.calls.map((a) => a[0]).filter((q) => /^\s*SELECT/i.test(q));
    spy.mockRestore();
    expect(selects).toHaveLength(1);
    expect(c.last_seq).toBe((await messages("personal")).at(-1)!.seq);
    expect(c).not.toHaveProperty("turn_token_hash");
  });
});

describe("console terminals (v3.59)", () => {
  interface Terminal { terminal: number; name: string; state: string; last_seq: number }
  const open = (lane: string, body: unknown = {}) => personCall("POST", `/consoles/${lane}/terminals`, body);
  const list = async (lane: string) => (await (await personCall("GET", `/consoles/${lane}/terminals`)).json()) as Terminal[];

  it("lists terminal 1, opens terminals 2 and 3 with default or given names, refuses a 4th with 409 terminal_cap", async () => {
    expect((await list("hub")).map((t) => [t.terminal, t.name])).toEqual([[1, "Terminal 1"]]);
    const r2 = await open("hub");
    expect(r2.status).toBe(201);
    expect(await r2.json()).toMatchObject({ terminal: 2, name: "Terminal 2", state: "idle" });
    expect(await (await open("hub", { name: "quick" })).json()).toMatchObject({ terminal: 3, name: "quick" });
    const r4 = await open("hub");
    expect(r4.status).toBe(409);
    expect(((await r4.json()) as { error: string }).error).toBe("terminal_cap");
    expect((await list("hub")).map((t) => t.terminal)).toEqual([1, 2, 3]);
    expect((await open("hub", { name: "x".repeat(41) })).status).toBe(422);
    const ren = await personCall("POST", "/consoles/hub/terminals/2", { name: "builds" });
    expect(ren.status).toBe(200);
    expect(await ren.json()).toMatchObject({ terminal: 2, name: "builds" });
  });

  it("messages, reads, stop and reset are scoped to ?terminal; without it they are terminal 1", async () => {
    await open("hub");
    const m2 = (await (await personCall("POST", "/consoles/hub/messages?terminal=2", { text: "in two" })).json()) as Message;
    const m1 = (await (await post("hub", "in one")).json()) as Message;
    expect((await messages("hub", "?terminal=1")).some((m) => m.seq === m2.seq)).toBe(false);
    expect((await messages("hub")).some((m) => m.seq === m1.seq)).toBe(true);
    expect((await messages("hub", "?terminal=2")).map((m) => m.seq)).toEqual([m2.seq]);
    const c2 = (await (await personCall("GET", "/consoles/hub?terminal=2")).json()) as Console & { terminal: number };
    expect(c2).toMatchObject({ terminal: 2, state: "queued", last_seq: m2.seq });
    const s2 = (await (await personCall("POST", "/consoles/hub/stop?terminal=2", {})).json()) as Console;
    expect(s2.pending.owner).toBe(false);
    expect((await get("hub")).pending.owner).toBe(true);
    await env.DB.prepare("UPDATE consoles SET session_id = 's2' WHERE lane = 'hub' AND terminal = 2").run();
    expect(((await (await personCall("POST", "/consoles/hub/reset?terminal=2", {})).json()) as Console).session_id).toBeNull();
    expect((await consoleRow("hub"))?.resets).toBe(0);
    expect((await personCall("GET", "/consoles/hub/messages?terminal=5")).status).toBe(404);
    expect((await personCall("POST", "/consoles/hub/messages?terminal=0", { text: "x" })).status).toBe(422);
  });

  it("closing terminal 2 archives its session (note closed from the page) and drops its waiting messages; terminal 1 cannot be closed", async () => {
    await env.DB.prepare("DELETE FROM console_archives").run();
    await open("hub");
    const m = (await (await personCall("POST", "/consoles/hub/messages?terminal=2", { text: "two" })).json()) as Message;
    await env.DB.prepare("UPDATE consoles SET session_id = 's2' WHERE lane = 'hub' AND terminal = 2").run();
    const one = await personCall("POST", "/consoles/hub/terminals/1/close", {});
    expect(one.status).toBe(422);
    const exp = new Date(Date.now() + 600_000).toISOString();
    await env.DB.prepare("UPDATE consoles SET turn_id = 't2', turn_expires_at = ?, state = 'running' WHERE lane = 'hub' AND terminal = 2").bind(exp).run();
    const busy = await personCall("POST", "/consoles/hub/terminals/2/close", {});
    expect(busy.status).toBe(409);
    expect(((await busy.json()) as { error: string }).error).toBe("turn_running");
    await env.DB.prepare("UPDATE consoles SET turn_id = NULL, turn_expires_at = NULL, state = 'idle' WHERE lane = 'hub' AND terminal = 2").run();
    const r = await personCall("POST", "/consoles/hub/terminals/2/close", {});
    expect(r.status).toBe(200);
    expect(((await r.json()) as Terminal[]).map((t) => t.terminal)).toEqual([1]);
    const a = await env.DB.prepare("SELECT terminal, session_id, reason, note, from_seq, to_seq FROM console_archives WHERE lane = 'hub' AND terminal = 2").first();
    expect(a).toMatchObject({ terminal: 2, session_id: "s2", reason: "owner", note: "closed from the page", to_seq: m.seq });
    expect((await personCall("POST", "/consoles/hub/messages?terminal=2", { text: "x" })).status).toBe(404);
    expect((await personCall("POST", "/consoles/hub/terminals/2/close", {})).status).toBe(404);
    expect((await env.DB.prepare("SELECT owner_waiting_at FROM consoles WHERE lane = 'hub' AND terminal = 2").first())).toEqual({ owner_waiting_at: null });
    expect((await (await open("hub")).json())).toMatchObject({ terminal: 3 });
  });
});

describe("person routes make one D1 call", () => {
  /** The console statements a request prepares, and how many of them ran in a batch (the usage and change-stamp writes run apart, after the response). */
  async function d1Calls(run: () => Promise<Response>) {
    const prepare = vi.spyOn(env.DB, "prepare");
    const batch = vi.spyOn(env.DB, "batch");
    const res = await run();
    const prepared = prepare.mock.calls.filter((c) => /console/.test(String(c[0]))).length;
    const batched = batch.mock.calls.reduce((n, c) => n + c[0].length, 0);
    const batches = batch.mock.calls.length;
    prepare.mockRestore();
    batch.mockRestore();
    return { res, batches, alone: prepared - batched };
  }
  const open2 = () => personCall("POST", "/consoles/work/terminals", {});
  const close2 = () => personCall("POST", "/consoles/work/terminals/2/close", {});
  const count = async (sql: string) => (await env.DB.prepare(sql).first<{ n: number }>())!.n;

  it("a messages poll is one batch; a closed terminal is still 404", async () => {
    await post("work", "hello");
    const ok = await d1Calls(() => personCall("GET", "/consoles/work/messages?after=0"));
    expect(ok.res.status).toBe(200);
    expect((await ok.res.json() as Message[]).length).toBeGreaterThan(0);
    expect(ok).toMatchObject({ batches: 1, alone: 0 });
    await open2();
    await close2();
    const closed = await d1Calls(() => personCall("GET", "/consoles/work/messages?terminal=2"));
    expect(closed.res.status).toBe(404);
  });

  it("reset is one guarded batch; on a closed terminal it writes nothing", async () => {
    await open2();
    await post("work", "one");
    await personCall("POST", "/consoles/work/messages?terminal=2", { text: "two" });
    await env.DB.prepare("UPDATE consoles SET session_id = 's2' WHERE lane = 'work' AND terminal = 2").run();
    const ok = await d1Calls(() => personCall("POST", "/consoles/work/reset?terminal=2", {}));
    expect(ok.res.status).toBe(200);
    expect(await ok.res.json()).toMatchObject({ terminal: 2, session_id: null });
    expect(ok).toMatchObject({ batches: 1, alone: 0 });
    expect(await count("SELECT COUNT(*) AS n FROM console_archives WHERE lane = 'work' AND terminal = 2 AND session_id = 's2'")).toBe(1);

    await env.DB.prepare("UPDATE consoles SET session_id = 's3' WHERE lane = 'work' AND terminal = 2").run();
    await close2();
    const archives = await count("SELECT COUNT(*) AS n FROM console_archives WHERE lane = 'work' AND terminal = 2");
    const msgs = await count("SELECT COUNT(*) AS n FROM console_messages WHERE lane = 'work' AND terminal = 2");
    const before = await env.DB.prepare("SELECT resets, session_id FROM consoles WHERE lane = 'work' AND terminal = 2").first();
    expect((await personCall("POST", "/consoles/work/reset?terminal=2", {})).status).toBe(404);
    expect(await count("SELECT COUNT(*) AS n FROM console_archives WHERE lane = 'work' AND terminal = 2")).toBe(archives);
    expect(await count("SELECT COUNT(*) AS n FROM console_messages WHERE lane = 'work' AND terminal = 2")).toBe(msgs);
    expect(await env.DB.prepare("SELECT resets, session_id FROM consoles WHERE lane = 'work' AND terminal = 2").first()).toEqual(before);
  });

  it("rename is one guarded batch; a closed terminal keeps its name and answers 404", async () => {
    await open2();
    const ok = await d1Calls(() => personCall("POST", "/consoles/work/terminals/2", { name: "builds" }));
    expect(ok.res.status).toBe(200);
    expect(await ok.res.json()).toMatchObject({ terminal: 2, name: "builds" });
    expect(ok).toMatchObject({ batches: 1, alone: 0 });
    await close2();
    expect((await personCall("POST", "/consoles/work/terminals/2", { name: "late" })).status).toBe(404);
    expect(await env.DB.prepare("SELECT name FROM consoles WHERE lane = 'work' AND terminal = 2").first()).toEqual({ name: "builds" });
  });
});

describe("v3.80 concierge messages", () => {
  it("stores via concierge on the owner message and returns it on read; without via the body is {text}; another via is 422", async () => {
    const r = await personCall("POST", "/consoles/work/messages", { text: "hi", via: "concierge" });
    expect(r.status).toBe(201);
    expect(((await r.json()) as Message).body).toEqual({ text: "hi", via: "concierge" });
    expect((await messages("work")).at(-1)?.body).toEqual({ text: "hi", via: "concierge" });
    expect(((await (await post("work", "plain")).json()) as Message).body).toEqual({ text: "plain" });
    const bad = await personCall("POST", "/consoles/work/messages", { text: "hi", via: "x" });
    expect(bad.status).toBe(422);
    expect(((await bad.json()) as { error: string }).error).toBe("bad_body");
  });
});
