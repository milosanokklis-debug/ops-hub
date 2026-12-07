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
    expect(sql.some((q) => q.includes("lane = ? AND seq < ? ORDER BY seq DESC LIMIT ?"))).toBe(true);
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
