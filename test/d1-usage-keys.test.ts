import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { flushUsage, meter } from "../src/d1-budget";
import { hubLoops } from "../src/tick";
import { call, deviceReq, makeDevice } from "./helpers";
import { linkReq, signLink, tick } from "./loop-helpers";

// Minute 0 of the current hour: every gated loop runs.
const NOW = Math.floor(Date.now() / 3_600_000) * 3_600_000;
const TODAY = new Date(NOW).toISOString().slice(0, 10);

interface KeyRow { key: string; rows_read: number; rows_written: number; calls: number }
const keyRows = async () =>
  (await env.DB.prepare("SELECT key, rows_read, rows_written, calls FROM d1_usage_keys WHERE day = ? ORDER BY key").bind(TODAY).all<KeyRow>()).results;
const total = async () =>
  (await env.DB.prepare("SELECT rows_read FROM d1_usage WHERE day = ?").bind(TODAY).first<number>("rows_read")) ?? 0;

/** env.DB that records each batch and each statement run outside a batch. */
function recordingDb() {
  const seen = { batches: 0, single: 0 };
  const db = new Proxy(env.DB, {
    get(t, p) {
      if (p === "batch") return (s: D1PreparedStatement[]) => { seen.batches++; return t.batch(s); };
      if (p === "prepare") return (sql: string) => {
        const st = t.prepare(sql);
        const wrap = (s: D1PreparedStatement): D1PreparedStatement => new Proxy(s, {
          get(ts, tp) {
            if (tp === "bind") return (...v: unknown[]) => wrap(ts.bind(...v));
            if (tp === "run" || tp === "all" || tp === "first" || tp === "raw") seen.single++;
            const v = Reflect.get(ts, tp);
            return typeof v === "function" ? v.bind(ts) : v;
          },
        });
        return wrap(st);
      };
      const v = Reflect.get(t, p);
      return typeof v === "function" ? v.bind(t) : v;
    },
  });
  return { db, seen };
}

describe("D1 rows read per loop and per route (d1_usage_keys)", () => {
  beforeEach(async () => {
    await flushUsage(env.DB, NOW, true);
    await env.DB.batch([env.DB.prepare("DELETE FROM d1_usage"), env.DB.prepare("DELETE FROM d1_usage_keys")]);
  });

  it("a request and a minute-0 tick store a route row and loop rows that add up to the day's total", async () => {
    const d = await makeDevice("work");
    expect((await call(await deviceReq(d, "GET", "/changes?since=1"))).status).toBe(200);
    await tick(NOW);
    await flushUsage(env.DB, NOW, true);

    const rows = await keyRows();
    const keys = rows.map((r) => r.key);
    expect(keys).toContain("route:GET /d/v1/changes");
    const loopNames = new Set(["guard", ...hubLoops(env, NOW, () => {}).map(([n]) => n)]);
    for (const k of keys.filter((k) => k.startsWith("loop:"))) expect(loopNames, k).toContain(k.slice(5));
    expect(keys).toEqual(expect.arrayContaining(["loop:lease", "loop:deliver", "loop:cron"]));
    for (const k of keys) expect(k).toMatch(/^(route|loop):/);
    for (const r of rows) expect(r.calls, r.key).toBeGreaterThan(0);
    expect(rows.reduce((s, r) => s + r.rows_read, 0)).toBe(await total());
    expect(await total()).toBeGreaterThan(0);
  });

  it("step 1: the public routes count under their own keys, which never hold a token", async () => {
    const mcp = (path: string, auth: Record<string, string>) => call(new Request(`https://hub.test${path}`, {
      method: "POST", headers: { "content-type": "application/json", ...auth },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_jobs", arguments: {} } }),
    }));
    await env.DB.prepare(
      `INSERT INTO jobs (id, lane, repo, path, title, prompt, idempotency_key, state, attempts, created_at, updated_at, flow)
       VALUES ('key-job', 'personal', 'o/r', '.', 't', 'p', 'key-job', 'draft', 0, ?1, ?1, 'v3')`,
    ).bind(new Date(NOW).toISOString()).run();
    expect((await mcp("/p/mcp", { authorization: "Bearer test-mcp-personal" })).status).toBe(200);
    expect((await mcp("/p/mcp/test-mcp-personal", {})).status).toBe(200);

    const token = await signLink({ n: "n-key", a: "done", t: "no-such-task", e: Math.floor(Date.now() / 1000) + 60 });
    expect((await call(linkReq(token))).status).toBe(404);

    const body = JSON.stringify({ action: "opened", pull_request: { html_url: "https://github.com/o/r/pull/1", merged: false, number: 1 } });
    const hmac = await crypto.subtle.importKey("raw", new TextEncoder().encode("test-github-secret"), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const mac = [...new Uint8Array(await crypto.subtle.sign("HMAC", hmac, new TextEncoder().encode(body)))];
    expect((await call(new Request("https://hub.test/p/github", {
      method: "POST", body,
      headers: { "X-GitHub-Event": "pull_request", "X-GitHub-Delivery": "key-delivery", "X-Hub-Signature-256": `sha256=${mac.map((b) => b.toString(16).padStart(2, "0")).join("")}` },
    }))).status).toBe(202);
    await flushUsage(env.DB, NOW, true);

    const rows = await keyRows();
    expect(rows.map((r) => r.key)).toEqual(["route:POST /p/a/:id", "route:POST /p/github", "route:POST /p/mcp"]);
    expect(rows.find((r) => r.key === "route:POST /p/mcp")!.calls).toBe(2);
    expect(rows.reduce((n, r) => n + r.rows_read, 0)).toBe(await total());
  });

  it("the flush writes the total and every key in one batch", async () => {
    await meter(env, "route:GET /d/v1/changes").DB.prepare("SELECT 1 FROM devices").all();
    await meter(env, "loop:lease").DB.prepare("SELECT 1 FROM jobs").all();
    const { db, seen } = recordingDb();
    await flushUsage(db, NOW, true);
    expect(seen).toEqual({ batches: 1, single: 0 });
    expect((await keyRows()).map((r) => r.key)).toEqual(["loop:lease", "route:GET /d/v1/changes"]);
  });

  it("keys past the cap go under route:other, so odd paths cannot grow the map", async () => {
    await env.DB.prepare("INSERT INTO kv (key, value) VALUES ('d1keys', 'x') ON CONFLICT (key) DO NOTHING").run();
    for (let i = 0; i < 60; i++) await meter(env, `route:GET /x${i}`).DB.prepare("SELECT value FROM kv WHERE key = 'd1keys'").all();
    await flushUsage(env.DB, NOW, true);
    const rows = await keyRows();
    expect(rows.length).toBeLessThanOrEqual(40);
    expect(rows.map((r) => r.key)).toContain("route:other");
    expect(rows.reduce((s, r) => s + r.rows_read, 0)).toBe(await total());
  });

  it("the cap folds only route keys: after many routes a tick still counts its loops under their own keys", async () => {
    await env.DB.prepare("INSERT INTO kv (key, value) VALUES ('d1keys', 'x') ON CONFLICT (key) DO NOTHING").run();
    for (let i = 0; i < 60; i++) await meter(env, `route:GET /y${i}`).DB.prepare("SELECT value FROM kv WHERE key = 'd1keys'").all();
    await tick(NOW);
    await flushUsage(env.DB, NOW, true);
    const keys = (await keyRows()).map((r) => r.key);
    expect(keys).toEqual(expect.arrayContaining(["loop:lease", "loop:deliver", "loop:cron", "route:other"]));
    expect(keys.filter((k) => k.startsWith("route:")).length).toBeLessThanOrEqual(40);
  });
});
