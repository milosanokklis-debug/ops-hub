import { env } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { call, countRows, deviceCall, makeDevice, personCall } from "./helpers";
import { enqueue } from "../src/notify";
import { callWith, fakeFcm, linkReq, serviceAccount, signLink, tick } from "./loop-helpers";

afterEach(() => vi.restoreAllMocks());

const nowSec = () => Math.floor(Date.now() / 1000);
const H = 3_600_000;
const hhmm = (ms: number) => new Intl.DateTimeFormat("en-GB", { timeZone: "America/New_York", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(ms);

async function phone() {
  // The morning summary and check-in fire for 3 hours after their time; keep both 12 hours away so these tests do not depend on the clock.
  const now = Date.now();
  expect((await personCall("PUT", "/settings", { summary_time: hhmm(now + 12 * H), checkin_time: hhmm(now + 12 * H) })).status).toBe(200);
  const d = await makeDevice("personal");
  const token = `fcm-${crypto.randomUUID()}`;
  expect((await deviceCall(d, "POST", "/push/register", { token, platform: "android" })).status).toBe(200);
  return { d, token };
}

async function newTask(over: Record<string, unknown> = {}) {
  const body = { source: "manual", source_id: crypto.randomUUID(), lane: "personal", kind: "homework", title: "Problem set", url: null, due_at: null, estimate_min: 90, status: "open", important: false, meta: {}, ...over };
  return (await (await personCall("POST", "/tasks/upsert", body)).json()) as { id: string; status: string; estimate_min: number };
}

describe("notifier", () => {
  it("AC-6.1 a proposal push reaches every token once with string data and Approve/Reject links; unregistered tokens are dropped", async () => {
    const a = await phone();
    const b = await phone();
    const fcm = fakeFcm();
    fcm.unregistered.add(b.token);
    const p = (await (await personCall("POST", "/proposals", { kind: "move", title: "Move Study to 15:00" })).json()) as { id: string };
    await tick(Date.now(), { FCM_SERVICE_ACCOUNT: await serviceAccount() });
    const got = fcm.to(a.token);
    expect(got.length).toBe(1);
    const data = got[0].data;
    for (const v of Object.values(data)) expect(typeof v).toBe("string");
    expect(data.kind).toBe("proposal");
    expect(data.title.length).toBeGreaterThan(0);
    expect(data.body).toContain("Move Study to 15:00");
    const actions = JSON.parse(data.actions) as { label: string; url: string }[];
    expect(actions.map((x) => x.label)).toEqual(["Approve", "Reject"]);
    for (const x of actions) expect(x.url).toMatch(/^https:\/\/[^/]+\/p\/a\/[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
    expect(JSON.parse(data.items)).toEqual([]);

    const n = (await (await personCall("GET", "/notifications")).json()) as { id: string; kind: string; state: string; sent_at: string | null }[];
    const mine = n.find((x) => x.id === data.notification_id)!;
    expect(mine.kind).toBe("proposal");
    expect(mine.state).toBe("sent");
    expect(typeof mine.sent_at).toBe("string");
    expect(await countRows("push_tokens", "token = ?", b.token)).toBe(0);

    await tick(Date.now(), { FCM_SERVICE_ACCOUNT: await serviceAccount() });
    expect(fcm.to(a.token).length).toBe(1);
    expect(p.id).toBeTruthy();
  });

  it("AC-6.1 a 404 without UNREGISTERED keeps the token and retries later", async () => {
    const a = await phone();
    const fcm = fakeFcm();
    fcm.plain404.add(a.token);
    await personCall("POST", "/proposals", { kind: "other", title: `Plain 404 ${a.token}` });
    await tick(Date.now(), { FCM_SERVICE_ACCOUNT: await serviceAccount() });
    expect(await countRows("push_tokens", "token = ?", a.token)).toBe(1);
  });

  it("AC-6.2 without FCM secrets the notification stays queued with last_error no_channel", async () => {
    await phone();
    await personCall("POST", "/proposals", { kind: "add", title: "Add reading time" });
    await tick(Date.now(), { FCM_SERVICE_ACCOUNT: undefined });
    const n = (await (await personCall("GET", "/notifications?state=queued")).json()) as { title: string; body: string; last_error: string | null }[];
    const mine = n.find((x) => x.body.includes("Add reading time"))!;
    expect(mine).toBeTruthy();
    expect(mine.last_error).toBe("no_channel");
    const d = await makeDevice("personal");
    const one = await deviceCall(d, "GET", `/notifications/${(n.find((x) => x.body.includes("Add reading time")) as unknown as { id: string }).id}`);
    expect(one.status).toBe(200);
    const w = await makeDevice("work");
    expect((await deviceCall(w, "GET", "/notifications")).status).toBe(403);
  });
});

describe("one-tap links", () => {
  it("AC-6.3 a signed progress link changes the task; tampered, expired and unsigned links are 401; a repeat is applied false", async () => {
    const t = await newTask({ estimate_min: 90 });
    const tok = await signLink({ n: "n-test", a: "partly", t: t.id, e: nowSec() + 3600 });
    const r = await call(linkReq(tok, "POST", { minutes_left: 25 }));
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ ok: true, applied: true, task: { id: t.id, status: "in_progress", estimate_min: 25 } });
    const again = await call(linkReq(tok, "POST", { minutes_left: 5 }));
    expect(again.status).toBe(200);
    expect(await again.json()).toMatchObject({ ok: true, applied: false, reason: "already_applied" });
    expect(((await (await personCall("GET", "/tasks?status=in_progress")).json()) as { id: string; estimate_min: number }[]).find((x) => x.id === t.id)!.estimate_min).toBe(25);

    const done = await signLink({ n: "n-test", a: "done", t: t.id, e: nowSec() + 3600 });
    expect(await (await call(linkReq(done))).json()).toMatchObject({ applied: true, task: { status: "done" } });
    const late = await signLink({ n: "n-test", a: "not_started", t: t.id, e: nowSec() + 3600 });
    expect(await (await call(linkReq(late))).json()).toMatchObject({ applied: false, reason: "task_closed" });

    const [p, s] = tok.split(".");
    const flipped = s.slice(0, -2) + (s.endsWith("AA") ? "BB" : "AA");
    expect((await call(linkReq(`${p}.${flipped}`))).status).toBe(401);
    expect((await call(linkReq(p))).status).toBe(401);
    expect((await call(linkReq(await signLink({ n: "n", a: "done", t: t.id, e: nowSec() + 3600 }, "wrong-secret")))).status).toBe(401);
    expect((await call(linkReq(await signLink({ n: "n", a: "done", t: t.id, e: nowSec() - 1 })))).status).toBe(401);
    expect((await call(linkReq(await signLink({ n: "n", a: "fly", t: t.id, e: nowSec() + 60 })))).status).toBe(401);

    // Base64url spare bits: another spelling of the same signature must not verify, so it cannot replay the link.
    const fresh = await signLink({ n: "n-alt", a: "not_started", t: (await newTask()).id, e: nowSec() + 3600 });
    const [fp, fs] = fresh.split(".");
    const last = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    const i = last.indexOf(fs[fs.length - 1]);
    const variant = `${fp}.${fs.slice(0, -1)}${last[i ^ 1]}`;
    expect((await call(linkReq(fresh))).status).toBe(200);
    expect((await call(linkReq(variant))).status).toBe(401);

    // A payload naming both a task and a proposal is refused.
    expect((await call(linkReq(await signLink({ n: "n", a: "done", t: t.id, p: "p1", e: nowSec() + 60 })))).status).toBe(401);
    // A link whose apply fails (unknown task) is not burned: the repeat fails the same way.
    const ghost = await signLink({ n: "n", a: "done", t: "no-such-task", e: nowSec() + 60 });
    expect((await call(linkReq(ghost))).status).toBe(404);
    expect((await call(linkReq(ghost))).status).toBe(404);

    const page = await call(linkReq(tok, "GET"));
    expect(page.status).toBe(200);
    expect(page.headers.get("content-type")).toMatch(/text\/html/);
    expect(page.headers.get("cache-control")).toBe("no-store");
    expect(page.headers.get("referrer-policy")).toBe("no-referrer");
    expect(page.headers.get("x-frame-options")).toBe("DENY");
    expect(await page.text()).toContain('method="post"');
    expect((await call(linkReq(tok, "PUT"))).status).toBe(405);
  });

  it("AC-6.3 the Approve url from the proposal notification approves the proposal; a repeat says already decided", async () => {
    const p = (await (await personCall("POST", "/proposals", { kind: "delete", title: `Drop block ${crypto.randomUUID()}` })).json()) as { id: string; title: string };
    const list = (await (await personCall("GET", "/notifications")).json()) as { body: string; actions: { label: string; url: string }[] }[];
    const n = list.find((x) => x.body.includes(p.title))!;
    const approve = n.actions.find((x) => x.label === "Approve")!.url;
    const reject = n.actions.find((x) => x.label === "Reject")!.url;
    const r = await call(new Request(approve, { method: "POST" }));
    expect(await r.json()).toMatchObject({ ok: true, applied: true, proposal: { id: p.id, state: "approved", decided_by: "link" } });
    expect(await (await call(new Request(reject, { method: "POST" }))).json()).toMatchObject({ applied: false, reason: "already_decided" });
    expect(((await (await personCall("GET", "/proposals?state=approved")).json()) as { id: string }[]).some((x) => x.id === p.id)).toBe(true);
  });

  it("AC-6.4 with LINK_SECRET unset every link is 401", async () => {
    const t = await newTask();
    const tok = await signLink({ n: "n", a: "done", t: t.id, e: nowSec() + 60 });
    expect((await callWith(linkReq(tok), { LINK_SECRET: "" })).status).toBe(401);
    expect((await callWith(linkReq(tok), { LINK_SECRET: undefined })).status).toBe(401);
    const row = await env.DB.prepare("SELECT status FROM tasks WHERE id = ?").bind(t.id).first<{ status: string }>();
    expect(row!.status).toBe("open");
  });
});

describe("web push (contract v3.87)", () => {
  it("step 2: a web token gets a webpush message, an android token the unchanged android block; both carry data.link", async () => {
    const { token: androidToken } = await phone();
    const d = await makeDevice("personal");
    const webToken = `web-${crypto.randomUUID()}`;
    expect((await deviceCall(d, "POST", "/push/register", { token: webToken, platform: "web" })).status).toBe(200);
    const fcm = fakeFcm();
    const key = `console:personal:1:${crypto.randomUUID()}`;
    await env.DB.batch(enqueue(env.DB, { kind: "console", dedupe_key: key, title: "Personal console replied", body: key, link: "/ops/voice" }, Date.now()));
    await tick(Date.now(), { FCM_SERVICE_ACCOUNT: await serviceAccount() });
    const web = fcm.to(webToken).find((m) => m.data.body === key)!;
    const android = fcm.to(androidToken).find((m) => m.data.body === key)!;
    expect(web.webpush).toEqual({ headers: { Urgency: "high", TTL: "3600" } });
    expect(web.android).toBeUndefined();
    expect(android.android).toEqual({ priority: "HIGH" });
    expect(android.webpush).toBeUndefined();
    expect(web.data).toEqual(android.data);
    expect(web.data).toMatchObject({ kind: "console", title: "Personal console replied", body: key, link: "/ops/voice" });
  });
});
