import { env } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { call, deviceCall, makeDevice, personCall, personReq } from "./helpers";
import { fakeFcm, serviceAccount, tick, fiveMinTick } from "./loop-helpers";

afterEach(() => vi.restoreAllMocks());
const iso = (ms: number) => new Date(ms).toISOString();

async function rpcCall(name: string, args: Record<string, unknown>, token: string) {
  const r = await call(new Request("https://hub.test/p/mcp", { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) }));
  return ((await r.json()) as { result: { isError?: boolean; content: { text: string }[] } }).result;
}

async function queue(title: string) {
  await personCall("POST", "/proposals", { kind: "other", title });
  return (await env.DB.prepare("SELECT id FROM notifications WHERE body LIKE ?").bind(`%${title}%`).first<{ id: string }>())!.id;
}
const row = (id: string) => env.DB.prepare("SELECT state, last_error, attempts FROM notifications WHERE id = ?").bind(id).first<{ state: string; last_error: string | null; attempts: number }>();

describe("verifier gaps", () => {
  it("AC-11.2 the personal MCP token cannot answer a real work-lane question", async () => {
    const key = crypto.randomUUID();
    const job = (await (await personCall("POST", "/jobs", { lane: "work", repo: `o/r-${key}`, path: ".", title: "J", prompt: "p", idempotency_key: key })).json()) as { id: string };
    const qid = crypto.randomUUID();
    await env.DB.prepare("INSERT INTO questions (id, job_id, text, asked_at) VALUES (?, ?, 'Which branch?', ?)").bind(qid, job.id, iso(Date.now())).run();
    const r = await rpcCall("answer_question", { question_id: qid, answer: "main" }, "test-mcp-personal");
    expect(r.isError).toBe(true);
    expect((await env.DB.prepare("SELECT answer FROM questions WHERE id = ?").bind(qid).first<{ answer: string | null }>())!.answer).toBeNull();
    const ok = await rpcCall("answer_question", { question_id: qid, answer: "main" }, "test-mcp-work");
    expect(ok.isError).toBeFalsy();
  });

  it("v2 errors: a body over 1 MB is 413", async () => {
    const big = "x".repeat(1024 * 1024 + 10);
    const r = await call(new Request("https://hub.test/v1/proposals", { method: "POST", headers: { ...(await personReq("GET", "/x")).headers, "content-type": "application/json" }, body: big }));
    expect(r.status).toBe(413);
  });

  it("v2.7 a push over 3500 bytes drops items and sets items_truncated", async () => {
    const d = await makeDevice("personal");
    const token = `fcm-${crypto.randomUUID()}`;
    await deviceCall(d, "POST", "/push/register", { token, platform: "android" });
    const fcm = fakeFcm();
    const ids: string[] = [];
    for (let i = 0; i < 12; i++) {
      const t = (await (await personCall("POST", "/tasks/upsert", { source: "manual", source_id: crypto.randomUUID(), lane: "personal", kind: "homework", title: `Long task title number ${i} ${"y".repeat(40)}`, url: null, due_at: null, estimate_min: 30, status: "open", important: false, meta: {} })).json()) as { id: string };
      ids.push(t.id);
    }
    await personCall("PUT", "/settings", { quiet_hours: { start: "00:00", end: "00:00" } });
    const now = fiveMinTick();
    await personCall("PUT", "/schedule", { from: iso(now - 7200_000), to: iso(now), events: [], blocks: [{ id: crypto.randomUUID(), start_at: iso(now - 3600_000), end_at: iso(now - 60_000), title: "Big block", task_ids: ids, job_id: null }] });
    await tick(now, { FCM_SERVICE_ACCOUNT: await serviceAccount() });
    const m = fcm.to(token).find((x) => x.data.kind === "progress" && x.data.title.includes("Big block"))!;
    expect(m.data.items).toBe("[]");
    expect(m.data.items_truncated).toBe("true");
    const full = (await (await deviceCall(d, "GET", `/notifications/${m.data.notification_id}`)).json()) as { items: unknown[] };
    expect(full.items.length).toBe(12);
  });

  it("v2.7 parking: no tokens and no LINK_SECRET; 5 failed tries; 24 h stale", async () => {
    await env.DB.prepare("DELETE FROM push_tokens").run();
    const a = await queue(`Park A ${crypto.randomUUID()}`);
    const sa = await serviceAccount();
    await tick(Date.now(), { FCM_SERVICE_ACCOUNT: sa });
    expect((await row(a))!.last_error).toBe("no_tokens");
    await tick(Date.now(), { FCM_SERVICE_ACCOUNT: sa, LINK_SECRET: undefined });
    expect((await row(a))!.last_error).toBe("no_link_secret");

    const d = await makeDevice("personal");
    const token = `fcm-${crypto.randomUUID()}`;
    await deviceCall(d, "POST", "/push/register", { token, platform: "android" });
    const fcm = fakeFcm();
    fcm.plain404.add(token);
    await env.DB.prepare("UPDATE notifications SET state = 'sent' WHERE state IN ('queued', 'held')").run();
    const b = await queue(`Retry B ${crypto.randomUUID()}`);
    let t = Date.now();
    for (let i = 0; i < 5; i++) {
      await tick(t, { FCM_SERVICE_ACCOUNT: sa });
      t += 30 * 60_000;
    }
    expect(await row(b)).toMatchObject({ state: "failed", attempts: 5 });

    const c = await queue(`Stale C ${crypto.randomUUID()}`);
    await env.DB.prepare("UPDATE notifications SET last_error = 'no_tokens', created_at = ? WHERE id = ?").bind(iso(Date.now() - 25 * 3600_000), c).run();
    await tick(Date.now(), { FCM_SERVICE_ACCOUNT: undefined });
    expect((await row(c))!.state).toBe("failed");
  });
});
