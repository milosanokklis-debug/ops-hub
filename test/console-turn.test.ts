import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { accessToken, call, deviceReq, makeDevice, personCall, type TestDevice } from "./helpers";
import { consoleRow, resetConsoles } from "./console-helpers";

interface Pending { state: string; turn: string | null; stop: boolean; turn_id: string | null; holder: string | null }
interface Claim { turn_id: string; token: string; expires_at: string; kind: string; session_id: string | null; messages: { seq: number; role: string; body: { text?: string; type?: string } }[] }

/** A signed device call, with the console turn token when given. */
async function dcall(d: TestDevice, method: string, path: string, body?: unknown, token?: string): Promise<Response> {
  const req = await deviceReq(d, method, path, body);
  if (token !== undefined) req.headers.set("X-Console-Token", token);
  return call(req);
}
const pending = async (d: TestDevice) => (await (await dcall(d, "GET", "/console/pending")).json()) as Pending;
const claim = async (d: TestDevice) => {
  const r = await dcall(d, "POST", "/console/claim", {});
  return r.status === 204 ? null : ((await r.json()) as Claim);
};
const owner = (lane: string, text: string) => personCall("POST", `/consoles/${lane}/messages`, { text });

let n = 0;
async function workJob(): Promise<string> {
  const id = `ct-job-${++n}-${crypto.randomUUID().slice(0, 8)}`;
  const at = new Date().toISOString();
  await env.DB.prepare(
    `INSERT INTO jobs (id, lane, repo, path, title, prompt, idempotency_key, state, attempts, created_at, updated_at, flow)
     VALUES (?, 'work', 'owner/ct', ?, 'Turn job', 'p', ?, 'building', 0, ?, ?, 'v3')`,
  ).bind(id, `src/${id}`, id, at, at).run();
  return id;
}
/** An urgent (v3.22) event: it follows the 20 s / 120 s debounce. */
const eventAt = (jobId: string, msAgo: number) =>
  env.DB.prepare("INSERT INTO events (at, actor, type, subject_id, data) VALUES (?, 'device:x', 'job.failed', ?, '{}')")
    .bind(new Date(Date.now() - msAgo).toISOString(), jobId).run();

let w: TestDevice;
let p: TestDevice;
beforeEach(async () => {
  await resetConsoles();
  w = await makeDevice("work");
  p = await makeDevice("personal");
});

describe("device console turns (v3.16)", () => {
  it("AC-4.1 an owner message makes the work device's pending show an owner turn; the personal device sees none", async () => {
    expect((await pending(w)).turn).toBeNull();
    await owner("work", "hello");
    const pw = await pending(w);
    expect(pw).toMatchObject({ state: "queued", turn: "owner", stop: false, turn_id: null, holder: null });
    expect((await pending(p)).turn).toBeNull();
    expect((await personCall("GET", "/console/pending")).status).toBe(404);
  });

  it("AC-4.2 claim returns the turn, token, 30 min expiry, session and owner messages; the console runs; a second claim is 204", async () => {
    await env.DB.prepare("UPDATE consoles SET session_id = 'sess-w' WHERE lane = 'work'").run();
    await owner("work", "first");
    await owner("work", "second");
    await personCall("POST", "/consoles/work/reset", {});
    await owner("work", "third");
    const t0 = Date.now();
    const c = await claim(w);
    expect(c).not.toBeNull();
    expect(c!.kind).toBe("owner");
    expect(c!.session_id).toBeNull();
    expect(c!.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const ttl = Date.parse(c!.expires_at) - t0;
    expect(ttl).toBeGreaterThan(29 * 60_000);
    expect(ttl).toBeLessThanOrEqual(30 * 60_000 + 5_000);
    // Only owner and event messages are handed out (not the reset's system note).
    expect(c!.messages.map((m) => m.body.text)).toEqual(["first", "second", "third"]);
    expect(c!.messages.every((m) => m.role === "owner")).toBe(true);
    const row = await consoleRow("work");
    expect(row?.state).toBe("running");
    expect(row?.turn_token_hash).not.toBe(c!.token);
    expect(JSON.stringify(row)).not.toContain(c!.token);
    expect((await pending(w))).toMatchObject({ state: "running", turn: null, turn_id: c!.turn_id, holder: w.id });
    expect(await claim(w.id === w.id ? await makeDevice("work") : w)).toBeNull();
    expect(await claim(p)).toBeNull();
  });

  it("AC-4.3 append stores console messages, dedupes ids, and needs this lane's live token", async () => {
    await owner("work", "go");
    const c = (await claim(w))!;
    const batch = { messages: [{ kind: "text", body: { text: "hi" }, id: "m1" }, { kind: "tool", body: { name: "Bash", input: "ls" }, id: "m2" }, { kind: "status", role: "system", body: { text: "ok" } }] };
    const r = await dcall(w, "POST", "/console/messages", batch, c.token);
    expect(r.status).toBe(200);
    const res = (await r.json()) as { last_seq: number; state: string; stop: boolean };
    expect(res).toMatchObject({ state: "running", stop: false });
    expect((await dcall(w, "POST", "/console/messages", batch, c.token)).status).toBe(200);
    const msgs = (await (await personCall("GET", `/consoles/work/messages?after=${c.messages.at(-1)!.seq}`)).json()) as { role: string; kind: string; body: { text?: string } }[];
    expect(msgs.map((m) => [m.role, m.kind])).toEqual([["console", "text"], ["console", "tool"], ["system", "status"], ["system", "status"]]);
    // The personal lane gets a turn of its own; its token does not work for the work device.
    await owner("personal", "go");
    const pc = (await claim(p))!;
    for (const tok of [undefined, "", "not-a-token", pc.token]) {
      const bad = await dcall(w, "POST", "/console/messages", batch, tok);
      expect(bad.status).toBe(401);
      expect(((await bad.json()) as { error: string }).error).toBe("bad_turn_token");
    }
    // Another work device cannot use the claiming device's token.
    const w2 = await makeDevice("work");
    expect((await dcall(w2, "POST", "/console/messages", batch, c.token)).status).toBe(401);
    for (const body of [{ messages: [] }, { messages: [{ kind: "event", body: {} }] }, { messages: [{ kind: "text", body: "x" }] }, { messages: [{ kind: "text", role: "owner", body: {} }] }, { messages: [{ kind: "text", body: { t: "x".repeat(17_000) } }] }])
      expect((await dcall(w, "POST", "/console/messages", body, c.token)).status).toBe(422);
  });

  it("v3.89 spoken: an optional string on text messages is stored and returned; bad values are 422 bad_body", async () => {
    await owner("work", "go");
    const c = (await claim(w))!;
    const batch = { messages: [{ kind: "text", body: { text: "long", spoken: "Done. Two jobs approved." } }, { kind: "text", body: { text: "plain" } }] };
    expect((await dcall(w, "POST", "/console/messages", batch, c.token)).status).toBe(200);
    const msgs = (await (await personCall("GET", `/consoles/work/messages?after=${c.messages.at(-1)!.seq}`)).json()) as { body: Record<string, unknown> }[];
    expect(msgs.map((m) => m.body)).toEqual([{ text: "long", spoken: "Done. Two jobs approved." }, { text: "plain" }]);
    expect("spoken" in msgs[1].body).toBe(false);
    for (const m of [
      { kind: "text", body: { text: "x", spoken: 5 } },
      { kind: "text", body: { text: "x", spoken: "   " } },
      { kind: "text", body: { text: "x", spoken: "a".repeat(501) } },
      { kind: "status", body: { text: "x", spoken: "ok" } },
    ]) {
      const r = await dcall(w, "POST", "/console/messages", { messages: [m] }, c.token);
      expect(r.status).toBe(422);
      expect(((await r.json()) as { error: string }).error).toBe("bad_body");
    }
    expect((await dcall(w, "POST", "/console/messages", { messages: [{ kind: "text", body: { text: "x", spoken: "a".repeat(500) } }] }, c.token)).status).toBe(200);
  });

  it("AC-4.4 finish ends the turn and its token, saves session_id, and ignores a session from before a reset", async () => {
    await owner("work", "go");
    const c = (await claim(w))!;
    expect((await dcall(w, "POST", "/console/state", { session_id: "s-1", status: "running Bash" }, c.token)).status).toBe(200);
    expect((await (await personCall("GET", "/consoles/work")).json() as { status: string }).status).toBe("running Bash");
    const f = await dcall(w, "POST", "/console/finish", { outcome: "done" }, c.token);
    expect(f.status).toBe(200);
    expect(((await f.json()) as { state: string; session_id: string }).state).toBe("idle");
    expect((await consoleRow("work"))?.session_id).toBe("s-1");
    expect((await dcall(w, "POST", "/console/finish", { outcome: "done" }, c.token)).status).toBe(401);
    expect((await dcall(w, "POST", "/console/messages", { messages: [{ kind: "text", body: {} }] }, c.token)).status).toBe(401);
    // Outcome error leaves error, with the detail as a system error message.
    await owner("work", "again");
    const c2 = (await claim(w))!;
    await personCall("POST", "/consoles/work/reset", {});
    const f2 = await dcall(w, "POST", "/console/finish", { outcome: "error", session_id: "s-old", detail: "claude crashed" }, c2.token);
    expect(((await f2.json()) as { state: string }).state).toBe("error");
    const row = await consoleRow("work");
    expect(row?.session_id).toBeNull();
    const last = ((await (await personCall("GET", "/consoles/work/messages?limit=1")).json()) as { role: string; kind: string; body: { text: string } }[])[0];
    expect(last).toMatchObject({ role: "system", kind: "error", body: { text: "claude crashed" } });
    expect((await dcall(w, "POST", "/console/finish", { outcome: "maybe" }, "x")).status).toBe(401);
  });

  it("AC-4.5 an expired token is 401 and a new claim gets waiting work; renew moves expires_at forward", async () => {
    await owner("work", "go");
    const c = (await claim(w))!;
    const r = await dcall(w, "POST", "/console/renew", {}, c.token);
    expect(r.status).toBe(200);
    const renewed = (await r.json()) as { expires_at: string };
    expect(Date.parse(renewed.expires_at)).toBeGreaterThanOrEqual(Date.parse(c.expires_at));
    await env.DB.prepare("UPDATE consoles SET turn_expires_at = ?, turn_claimed_at = ? WHERE lane = 'work'")
      .bind(new Date(Date.now() + 60_000).toISOString(), new Date(Date.now() - 6 * 3_600_000 + 30_000).toISOString()).run();
    const capped = (await (await dcall(w, "POST", "/console/renew", {}, c.token)).json()) as { expires_at: string };
    expect(Date.parse(capped.expires_at)).toBeLessThan(Date.now() + 60_000);
    await env.DB.prepare("UPDATE consoles SET turn_expires_at = ? WHERE lane = 'work'").bind(new Date(Date.now() - 1000).toISOString()).run();
    expect((await dcall(w, "POST", "/console/messages", { messages: [{ kind: "text", body: {} }] }, c.token)).status).toBe(401);
    expect((await dcall(w, "POST", "/console/renew", {}, c.token)).status).toBe(401);
    expect((await pending(w)).state).toBe("error");
    // pending names only a held turn.
    expect((await pending(w))).toMatchObject({ turn_id: null, holder: null });
    const other = await makeDevice("work");
    expect(await claim(other)).toBeNull();
    await owner("work", "next");
    const c2 = (await claim(other))!;
    expect(c2.messages.map((m) => m.body.text)).toEqual(["next"]);
  });

  it("AC-4.5 a restarted device claims again: its old turn ends and its token dies", async () => {
    await owner("work", "go");
    const c = (await claim(w))!;
    expect(await claim(w)).toBeNull();
    expect((await dcall(w, "POST", "/console/renew", {}, c.token)).status).toBe(401);
    expect((await pending(w))).toMatchObject({ state: "idle", turn_id: null });
  });

  it("AC-4.6 event messages become an event turn only once settled (20 s quiet, or 120 s since the first)", async () => {
    const job = await workJob();
    await eventAt(job, 1_000);
    expect((await pending(w)).turn).toBeNull();
    expect(await claim(w)).toBeNull();
    await resetConsoles();
    await eventAt(job, 25_000);
    expect((await pending(w)).turn).toBe("event");
    expect((await pending(p)).turn).toBeNull();
    const c = (await claim(w))!;
    expect(c.kind).toBe("event");
    expect(c.messages.map((m) => [m.role, m.body.type])).toEqual([["event", "job.failed"]]);
    await dcall(w, "POST", "/console/finish", { outcome: "done" }, c.token);
    await eventAt(job, 130_000);
    await eventAt(job, 0);
    expect((await pending(w)).turn).toBe("event");
  });

  it("AC-4.7 a stopping console reports stop in pending and in the append response", async () => {
    await owner("work", "go");
    const c = (await claim(w))!;
    await personCall("POST", "/consoles/work/stop", {});
    expect((await pending(w))).toMatchObject({ state: "stopping", stop: true });
    const r = (await (await dcall(w, "POST", "/console/messages", { messages: [{ kind: "status", body: { text: "killing" } }] }, c.token)).json()) as { stop: boolean };
    expect(r.stop).toBe(true);
    const f = (await (await dcall(w, "POST", "/console/finish", { outcome: "stopped" }, c.token)).json()) as { state: string };
    expect(f.state).toBe("idle");
  });
});

describe("append reply reads (one D1 query)", () => {
  it("a batch of 2 replies with the new last_seq and no separate MAX(seq) read", async () => {
    await owner("work", "go");
    const c = (await claim(w))!;
    const spy = vi.spyOn(env.DB, "prepare");
    const r = await dcall(w, "POST", "/console/messages", { messages: [{ kind: "text", body: { text: "1" } }, { kind: "text", body: { text: "2" } }] }, c.token);
    const sqls = spy.mock.calls.map((a) => a[0]);
    spy.mockRestore();
    const max = (await env.DB.prepare("SELECT MAX(seq) AS s FROM console_messages WHERE lane = 'work'").first<{ s: number }>())!.s;
    expect(((await r.json()) as { last_seq: number }).last_seq).toBe(max);
    expect(sqls.filter((q) => /^\s*SELECT COALESCE\(MAX\(seq\)/i.test(q))).toHaveLength(0);
    expect(sqls.filter((q) => /^\s*SELECT .*FROM consoles/is.test(q) && /last_seq/.test(q))).toHaveLength(1);
  });
});

describe("pending poll reads", () => {
  it("GET /console/pending reads no console_messages", async () => {
    const spy = vi.spyOn(env.DB, "prepare");
    await pending(w);
    const sqls = spy.mock.calls.map((a) => a[0]);
    spy.mockRestore();
    expect(sqls.filter((q) => /console_messages/.test(q))).toHaveLength(0);
  });

  it("v3.59 closed terminals add no reads to the pending poll", async () => {
    for (let i = 0; i < 8; i++) {
      const t = ((await (await personCall("POST", "/consoles/work/terminals", {})).json()) as { terminal: number }).terminal;
      expect((await personCall("POST", `/consoles/work/terminals/${t}/close`, {})).status).toBe(200);
    }
    const spy = vi.spyOn(env.DB, "prepare");
    await pending(w);
    const sqls = spy.mock.calls.map((a) => a[0]);
    spy.mockRestore();
    let rows = 0;
    for (const q of sqls) rows += (await env.DB.prepare(q).bind("work").all()).meta.rows_read;
    expect(rows).toBeLessThanOrEqual(2);
  });
});

describe("console terminals on the device routes (v3.59)", () => {
  interface Term { terminal: number; turn: string | null; state: string; stop: boolean; turn_id: string | null; holder: string | null }
  const claimOn = async (d: TestDevice, terminal?: number) => {
    const r = await dcall(d, "POST", "/console/claim", terminal === undefined ? {} : { terminal });
    return r.status === 204 ? null : ((await r.json()) as Claim & { terminal: number });
  };

  it("claims terminals 1 and 2 separately; a token reaches only its own terminal; pending lists both", async () => {
    await personCall("POST", "/consoles/work/terminals", {});
    await owner("work", "long task");
    await personCall("POST", "/consoles/work/messages?terminal=2", { text: "quick question" });
    const pd = (await (await dcall(w, "GET", "/console/pending")).json()) as Pending & { terminals: Term[] };
    expect(pd.turn).toBe("owner");
    expect(pd.terminals.map((t) => [t.terminal, t.turn])).toEqual([[1, "owner"], [2, "owner"]]);
    const c1 = (await claimOn(w, 1))!;
    const c2 = (await claimOn(w, 2))!;
    expect(c1.messages.map((m) => m.body.text)).toEqual(["long task"]);
    expect(c2.messages.map((m) => m.body.text)).toEqual(["quick question"]);
    expect(c1.terminal).toBe(1);
    expect(c2.terminal).toBe(2);
    expect(c1.turn_id).not.toBe(c2.turn_id);
    expect(c1.token).not.toBe(c2.token);
    const pr = (await (await dcall(w, "GET", "/console/pending")).json()) as Pending & { terminals: Term[] };
    expect(pr.terminals.map((t) => [t.terminal, t.state, t.turn_id])).toEqual([[1, "running", c1.turn_id], [2, "running", c2.turn_id]]);
    const ap = await dcall(w, "POST", "/console/messages", { messages: [{ kind: "text", body: { text: "from one" } }] }, c1.token);
    expect(ap.status).toBe(200);
    const t2 = (await (await personCall("GET", "/consoles/work/messages?terminal=2")).json()) as { body: { text?: string } }[];
    expect(t2.map((m) => m.body.text)).not.toContain("from one");
    const t1 = (await (await personCall("GET", "/consoles/work/messages?terminal=1")).json()) as { body: { text?: string } }[];
    expect(t1.map((m) => m.body.text)).toContain("from one");
    await dcall(w, "POST", "/console/finish", { outcome: "done", session_id: "S2" }, c2.token);
    expect((await env.DB.prepare("SELECT terminal, session_id, state FROM consoles WHERE lane = 'work' ORDER BY terminal").all()).results)
      .toEqual([{ terminal: 1, session_id: null, state: "running" }, { terminal: 2, session_id: "S2", state: "idle" }]);
  });

  it("a claim without terminal is terminal 1; a closed or unknown terminal has nothing to claim; terminal must be an integer", async () => {
    await personCall("POST", "/consoles/work/terminals", {});
    await personCall("POST", "/consoles/work/messages?terminal=2", { text: "two" });
    expect(await claimOn(w)).toBeNull();
    await owner("work", "one");
    expect((await claimOn(w))!.messages.map((m) => m.body.text)).toEqual(["one"]);
    expect(await claimOn(w, 7)).toBeNull();
    expect((await dcall(w, "POST", "/console/claim", { terminal: "2" })).status).toBe(422);
    expect((await dcall(w, "POST", "/console/claim", { terminal: 0 })).status).toBe(422);
  });

  it("append, state and renew make two D1 calls: the turn check and one batch", async () => {
    await owner("work", "go");
    const c = (await claim(w))!;
    let calls = 0;
    const realPrepare = env.DB.prepare.bind(env.DB);
    const realBatch = env.DB.batch.bind(env.DB);
    vi.spyOn(env.DB, "prepare").mockImplementation((q: string) => {
      const st = realPrepare(q);
      const bind = st.bind.bind(st);
      st.bind = (...v: unknown[]) => {
        const bound = bind(...v);
        for (const m of ["first", "all", "run"] as const) {
          const f = bound[m].bind(bound);
          (bound as unknown as Record<string, unknown>)[m] = (...x: unknown[]) => (/change_seq|FROM devices/.test(q) || calls++, (f as (...y: unknown[]) => unknown)(...x));
        }
        return bound;
      };
      return st;
    });
    vi.spyOn(env.DB, "batch").mockImplementation((...a: Parameters<D1Database["batch"]>) => (calls++, realBatch(...a)));
    const run = async (path: string, body: unknown) => {
      calls = 0;
      const r = await dcall(w, "POST", path, body, c.token);
      expect(r.status).toBe(200);
      return { body: (await r.json()) as Record<string, unknown>, calls };
    };
    const a = await run("/console/messages", { messages: [{ kind: "text", body: { text: "hi" } }] });
    expect(a.calls).toBe(2);
    const top = await env.DB.prepare("SELECT MAX(seq) AS m FROM console_messages WHERE lane = 'work' AND terminal = 1").first<{ m: number }>();
    expect(a.body).toMatchObject({ last_seq: top!.m, state: "running", stop: false });
    const st = await run("/console/state", { status: "busy" });
    expect(st.calls).toBe(2);
    expect(st.body).toMatchObject({ state: "running", stop: false });
    const rn = await run("/console/renew", {});
    expect(rn.calls).toBe(2);
    expect(rn.body).toMatchObject({ state: "running", stop: false });
    expect(typeof rn.body.expires_at).toBe("string");
    vi.restoreAllMocks();
  });
});

describe("v3.80 concierge messages in the claim", () => {
  it("the claim hands the device the owner body with via concierge unchanged", async () => {
    await personCall("POST", "/consoles/work/messages", { text: "hi", via: "concierge" });
    await owner("work", "plain");
    const c = await claim(w);
    expect(c?.messages.map((m) => m.body)).toEqual([{ text: "hi", via: "concierge" }, { text: "plain" }]);
  });

  describe("v3.88 console notification", () => {
    const notices = (c: Claim) => env.DB.prepare("SELECT kind, title, body, link, state FROM notifications WHERE dedupe_key LIKE ?").bind(`console:%:${c.turn_id}`).all();
    const say = (d: TestDevice, token: string, text: string) => dcall(d, "POST", "/console/messages", { messages: [{ kind: "text", body: { text } }] }, token);

    it("step 3: a finished personal turn queues one console notification from its last text; a repeated finish adds none", async () => {
      await owner("personal", "go");
      const c = (await claim(p))!;
      await say(p, c.token, "first reply");
      await dcall(p, "POST", "/console/messages", { messages: [{ kind: "tool", body: { name: "Bash" } }] }, c.token);
      const long = `**Done.** ${"x".repeat(200)}`;
      await say(p, c.token, long);
      expect((await dcall(p, "POST", "/console/finish", { outcome: "done" }, c.token)).status).toBe(200);
      expect((await notices(c)).results).toEqual([{ kind: "console", title: "Personal console replied", body: `Done. ${"x".repeat(134)}`, link: "/ops/voice", state: "queued" }]);
      expect(await env.DB.prepare("SELECT dedupe_key FROM notifications WHERE dedupe_key LIKE ?").bind(`%${c.turn_id}`).first()).toEqual({ dedupe_key: `console:personal:1:${c.turn_id}` });
      expect((await dcall(p, "POST", "/console/finish", { outcome: "done" }, c.token)).status).toBe(401);
      expect((await notices(c)).results.length).toBe(1);
    });

    it("step 3: a work turn's notification has an empty body", async () => {
      await owner("work", "go");
      const c = (await claim(w))!;
      await say(w, c.token, "secret work text");
      await dcall(w, "POST", "/console/finish", { outcome: "done" }, c.token);
      expect((await notices(c)).results).toEqual([{ kind: "console", title: "Work console replied", body: "", link: "/ops/voice", state: "queued" }]);
    });

    it("step 3: a turn without text, or one that ends in error, queues none", async () => {
      await owner("personal", "go");
      const c = (await claim(p))!;
      await dcall(p, "POST", "/console/messages", { messages: [{ kind: "tool", body: { name: "Bash" } }] }, c.token);
      await dcall(p, "POST", "/console/finish", { outcome: "done" }, c.token);
      expect((await notices(c)).results).toEqual([]);
      await owner("personal", "again");
      const c2 = (await claim(p))!;
      await say(p, c2.token, "half a reply");
      await dcall(p, "POST", "/console/finish", { outcome: "error", detail: "crashed" }, c2.token);
      expect((await notices(c2)).results).toEqual([]);
    });
  });
});

describe("who typed a console message, and which messages a turn holds (v3.112)", () => {
  const marks = async (lane: string) =>
    (await env.DB.prepare("SELECT json_extract(body, '$.text') AS text, from_owner FROM console_messages WHERE lane = ? AND role = 'owner' ORDER BY seq DESC LIMIT 4").bind(lane).all<{ text: string; from_owner: number }>())
      .results.reverse().map((m) => [m.text, m.from_owner]);

  it("only a message the owner typed himself is marked: not one with via, one the Concierge sent or another service token's", async () => {
    const hub = await makeDevice("hub");
    const typed = await owner("work", "typed");
    expect(await typed.json()).not.toHaveProperty("from_owner");
    await personCall("POST", "/consoles/work/messages", { text: "spoken", via: "concierge" });
    await personCall("POST", "/consoles/concierge/messages", { text: "go" });
    const t = (await (await dcall(hub, "POST", "/console/claim", { console: "concierge" })).json()) as Claim;
    expect((await dcall(hub, "POST", "/concierge/lanes/work/console/messages", { text: "relayed" }, t.token)).status).toBe(201);
    expect((await personCall("POST", "/consoles/work/messages", { text: "service" }, await accessToken({ common_name: "some-agent.access" }))).status).toBe(201);
    expect(await marks("work")).toEqual([["typed", 1], ["spoken", 0], ["relayed", 0], ["service", 0]]);
  });

  it("a turn starts after the last message of the turn before it", async () => {
    const start = (await consoleRow("work"))!.consumed_seq;
    await owner("work", "one");
    const first = (await claim(w))!;
    expect((await consoleRow("work"))!).toMatchObject({ turn_from_seq: start, consumed_seq: first.messages[0].seq });
    await owner("work", "two");
    await dcall(w, "POST", "/console/finish", { outcome: "done" }, first.token);
    const second = (await claim(w))!;
    expect(second.messages.map((m) => m.body.text)).toEqual(["two"]);
    expect((await consoleRow("work"))!).toMatchObject({ turn_from_seq: first.messages[0].seq, consumed_seq: second.messages[0].seq });
  });
});
