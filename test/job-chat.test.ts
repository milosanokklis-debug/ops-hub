import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { deviceCall, makeDevice, personCall, type TestDevice } from "./helpers";

// v3.25: the PLAN job's chat between the owner and its Qualifier.
interface Msg { seq: number; job_id: string; role: string; kind: string; body: Record<string, unknown>; actor: string | null }
interface Job {
  id: string; state: string; decision_note: string | null; chat: { last_seq: number; unread_owner: number };
  questions: { id: string; answer: string | null; answered_by: string | null }[];
}
let seq = 0;
const body = () => {
  const n = `${++seq}-${crypto.randomUUID().slice(0, 8)}`;
  return { lane: "work", repo: "owner/chat", path: `src/${n}`, title: "Chat", prompt: "p", idempotency_key: `chat-${n}` };
};
/** A PLAN job as a talk, plan or audit job is; the API makes a job without a talk agent only in AUTO. */
const newJob = async (drive: "plan" | "auto"): Promise<Job> => {
  const j = (await (await personCall("POST", "/jobs", body())).json()) as Job;
  await env.DB.prepare("UPDATE jobs SET drive = ? WHERE id = ?").bind(drive, j.id).run();
  return j;
};
const QUALIFY = { handoff: "# Handoff", brief: "Adds it.", agent: "ops-builder", tier: "opus", mode: "light", reasoning: "Small." };
const post = (d: TestDevice, path: string, b?: unknown) => deviceCall(d, "POST", path, b);
const getJob = async (id: string) => (await (await personCall("GET", `/jobs/${id}`)).json()) as Job;
const say = (id: string, text: string) => personCall("POST", `/jobs/${id}/chat`, { text });
const setState = (id: string, state: string) => env.DB.prepare("UPDATE jobs SET state = ? WHERE id = ?").bind(state, id).run();
const errorOf = async (r: Response) => ((await r.json()) as { error: string }).error;

/** A job of the given drive, submitted and claimed by Qualifier device d. */
async function qualifying(d: TestDevice, drive: "plan" | "auto" = "plan"): Promise<Job> {
  const j = await newJob(drive);
  expect((await personCall("POST", `/jobs/${j.id}/submit`)).status).toBe(200);
  expect((await post(d, "/queue/claim", { stage: "qualifying" })).status).toBe(200);
  return j;
}

let d: TestDevice;
beforeEach(async () => {
  await env.DB.prepare("UPDATE jobs SET state = 'done', lease_expires_at = NULL, claimed_by = NULL WHERE state NOT IN ('done', 'dead', 'failed')").run();
  d = await makeDevice("work");
});

describe("v3.25 owner chat messages and the job state", () => {
  it("AC-3.1 in needs_answers the message answers every open owner question and the job goes back to qualifying", async () => {
    const j = await qualifying(d);
    expect((await post(d, `/queue/${j.id}/ask`, { text: "D1 or KV?" })).status).toBe(200);
    const r = await say(j.id, "use D1");
    expect(r.status).toBe(201);
    expect(((await r.json()) as Msg)).toMatchObject({ role: "owner", kind: "text", body: { text: "use D1" }, actor: "person:owner@example.edu" });
    const got = await getJob(j.id);
    expect(got.state).toBe("qualifying");
    expect(got.questions[0]).toMatchObject({ answer: "use D1", answered_by: "person:owner@example.edu" });
    expect(got.chat.unread_owner).toBe(1);
  });

  it("AC-3.1 in awaiting_approval the message rejects with it as the note", async () => {
    const j = await qualifying(d);
    expect((await post(d, `/queue/${j.id}/qualify`, QUALIFY)).status).toBe(200);
    expect((await say(j.id, "split it in two")).status).toBe(201);
    const got = await getJob(j.id);
    expect(got).toMatchObject({ state: "qualifying", decision_note: "split it in two" });
    expect(await env.DB.prepare("SELECT 1 FROM events WHERE type = 'job.rejected' AND subject_id = ?").bind(j.id).first()).not.toBeNull();
  });

  it("AC-3.1 in draft and qualifying the message is stored, unread, with no state change", async () => {
    const j = await newJob("plan");
    expect((await say(j.id, "first thought")).status).toBe(201);
    const got = await getJob(j.id);
    expect(got.state).toBe("draft");
    expect(got.chat).toEqual({ last_seq: expect.any(Number), unread_owner: 1, read_seq: 0 });
  });

  it("AC-3.1 approved and later is 409 bad_state; an AUTO job is 409; text is 1 to 20000 chars", async () => {
    const j = await qualifying(d);
    for (const state of ["approved", "building", "review", "done"]) {
      await setState(j.id, state);
      const r = await say(j.id, "hi");
      expect(r.status, state).toBe(409);
      expect(await errorOf(r)).toBe("bad_state");
    }
    await setState(j.id, "qualifying");
    expect((await say(j.id, "")).status).toBe(422);
    expect((await say(j.id, "x".repeat(20_001))).status).toBe(422);
    const a = await newJob("auto");
    expect((await say(a.id, "hi")).status).toBe(409);
    expect((await deviceCall(d, "POST", `/jobs/${a.id}/chat`, { text: "hi" })).status).toBe(404);
  });
});

describe("v3.25 the Qualifier and the chat", () => {
  it("AC-3.2 qualify and ask are 409 while an owner message is unread; after /chat/read they go through", async () => {
    const j = await qualifying(d);
    expect((await say(j.id, "think about caching")).status).toBe(201);
    const q = await post(d, `/queue/${j.id}/qualify`, QUALIFY);
    expect(q.status).toBe(409);
    expect(await errorOf(q)).toBe("bad_state");
    expect((await post(d, `/queue/${j.id}/ask`, { text: "Q?" })).status).toBe(409);
    const msgs = (await (await deviceCall(d, "GET", `/jobs/${j.id}/chat?after=0`)).json()) as Msg[];
    expect(msgs.map((m) => m.body.text)).toEqual(["think about caching"]);
    const rd = await post(d, `/queue/${j.id}/chat/read`, { seq: msgs[0].seq });
    expect(rd.status).toBe(200);
    expect(((await rd.json()) as { unread_owner: number }).unread_owner).toBe(0);
    expect((await post(d, `/queue/${j.id}/qualify`, QUALIFY)).status).toBe(200);
  });

  it("AC-3.2 an AUTO job qualifies as before and has an empty chat summary", async () => {
    const j = await qualifying(d, "auto");
    const r = await post(d, `/queue/${j.id}/qualify`, QUALIFY);
    expect(r.status).toBe(200);
    expect(((await r.json()) as Job).chat).toEqual({ last_seq: 0, unread_owner: 0, read_seq: 0 });
  });

  it("AC-3.3 after ask released the lease the chat device still appends; another device is 403", async () => {
    const j = await qualifying(d);
    expect((await post(d, `/queue/${j.id}/ask`, { text: "Which?" })).status).toBe(200);
    const msgs = [{ kind: "text", body: { text: "Here is my plan." }, id: "run1:1" }];
    const r = await post(d, `/queue/${j.id}/chat`, { messages: msgs });
    expect(r.status).toBe(200);
    // A retried batch is not stored twice.
    expect((await post(d, `/queue/${j.id}/chat`, { messages: msgs })).status).toBe(200);
    const other = await makeDevice("work");
    const o = await post(other, `/queue/${j.id}/chat`, { messages: [{ kind: "text", body: { text: "x" } }] });
    expect(o.status).toBe(403);
    const list = (await (await personCall("GET", `/jobs/${j.id}/chat`)).json()) as Msg[];
    expect(list.map((m) => [m.role, m.body.text])).toEqual([["qualifier", "Here is my plan."]]);
  });

  it("AC-3.3 append validates the batch", async () => {
    const j = await qualifying(d);
    const bad = async (b: unknown) => expect((await post(d, `/queue/${j.id}/chat`, b)).status).toBe(422);
    await bad({ messages: [] });
    await bad({ messages: Array.from({ length: 101 }, () => ({ kind: "text", body: { text: "x" } })) });
    await bad({ messages: [{ kind: "html", body: { text: "x" } }] });
    await bad({ messages: [{ kind: "text", body: "x" }] });
    await bad({ messages: [{ kind: "text", body: { text: "x".repeat(17_000) } }] });
  });

  it("AC-3.3 /chat/read never moves back, and another device may not mark read", async () => {
    const j = await qualifying(d);
    await say(j.id, "one");
    await say(j.id, "two");
    const msgs = (await (await personCall("GET", `/jobs/${j.id}/chat`)).json()) as Msg[];
    expect((await post(d, `/queue/${j.id}/chat/read`, { seq: msgs[1].seq })).status).toBe(200);
    const back = await post(d, `/queue/${j.id}/chat/read`, { seq: msgs[0].seq });
    expect(await back.json()).toEqual({ last_seq: msgs[1].seq, unread_owner: 0, read_seq: msgs[1].seq });
    const other = await makeDevice("work");
    expect((await post(other, `/queue/${j.id}/chat/read`, { seq: msgs[1].seq })).status).toBe(403);
  });

  it("AC-3.4 a person pages the chat with after, before and limit; a device of the other lane is 403", async () => {
    const j = await qualifying(d);
    for (const t of ["a", "b", "c"]) await say(j.id, t);
    const all = (await (await personCall("GET", `/jobs/${j.id}/chat`)).json()) as Msg[];
    expect(all.map((m) => m.body.text)).toEqual(["a", "b", "c"]);
    const after = (await (await personCall("GET", `/jobs/${j.id}/chat?after=${all[0].seq}&limit=1`)).json()) as Msg[];
    expect(after.map((m) => m.body.text)).toEqual(["b"]);
    const before = (await (await personCall("GET", `/jobs/${j.id}/chat?before=${all[2].seq}&limit=1`)).json()) as Msg[];
    expect(before.map((m) => m.body.text)).toEqual(["b"]);
    const p = await makeDevice("personal");
    expect((await deviceCall(p, "GET", `/jobs/${j.id}/chat`)).status).toBe(403);
  });
});

describe("v3.25 the chat device ends at the next claim", () => {
  it("AC-3.3 after a build claim the old Qualifier device can no longer append", async () => {
    const j = await qualifying(d);
    expect((await post(d, `/queue/${j.id}/qualify`, QUALIFY)).status).toBe(200);
    expect((await personCall("POST", `/jobs/${j.id}/approve`, {})).status).toBe(200);
    const b = await makeDevice("work");
    expect((await post(b, "/queue/claim", { stage: "approved" })).status).toBe(200);
    expect((await post(d, `/queue/${j.id}/chat`, { messages: [{ kind: "text", body: { text: "late" } }] })).status).toBe(403);
  });
});
