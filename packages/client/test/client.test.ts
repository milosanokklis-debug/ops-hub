import { describe, expect, it } from "vitest";
import type { Estimate } from "../src/index.js";
import { deviceClient, generateDeviceKeys, HubError, personClient, verifySignature, canonicalString } from "../src/index.js";

interface Seen { method: string; url: string; headers: Headers; body: string }

function fakeFetch(reply: (s: Seen) => Response = () => Response.json({ ok: 1 })) {
  const seen: Seen[] = [];
  const f = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init);
    const s = { method: req.method, url: req.url, headers: req.headers, body: await req.text() };
    seen.push(s);
    return reply(s);
  }) as typeof fetch;
  return { f, seen };
}

const BASE = "https://hub.example";

describe("typed calls", () => {
  it("AC-2.3 device client hits every device endpoint under /d/v1, signed", async () => {
    const keys = await generateDeviceKeys();
    const { f, seen } = fakeFetch();
    const c = deviceClient({ baseUrl: BASE + "/", deviceId: "dev-1", privateKey: keys.privateKey, fetch: f });
    const task = { source: "manual", source_id: "m1", lane: "personal", kind: "personal", title: "t", url: null, due_at: null, estimate_min: null, status: "open", important: false, meta: {} } as const;
    await c.upsertTask(task);
    await c.listTasks({ status: "open", important: true, due_before: "2026-12-01T00:00:00Z" });
    await c.patchTask("t 1", { status: "done" });
    await c.listJobs();
    await c.renew("j1");
    await c.ask("j1", "why?");
    await c.report("j1", { note: "n", state: "review" });
    await c.complete("j1", { result: "done", pr_url: "https://x/pr/1" });
    await c.heartbeat({ running_jobs: 1, disk_free_gb: 20 });
    expect(seen.map((s) => `${s.method} ${new URL(s.url).pathname}`)).toEqual([
      "POST /d/v1/tasks/upsert",
      "GET /d/v1/tasks",
      "PATCH /d/v1/tasks/t%201",
      "GET /d/v1/jobs",
      "POST /d/v1/queue/j1/renew",
      "POST /d/v1/queue/j1/ask",
      "POST /d/v1/queue/j1/report",
      "POST /d/v1/queue/j1/complete",
      "POST /d/v1/heartbeat",
    ]);
    expect(new URL(seen[1].url).search).toBe("?status=open&important=true&due_before=2026-12-01T00%3A00%3A00Z");
    expect(JSON.parse(seen[0].body)).toEqual(task);
    expect(JSON.parse(seen[5].body)).toEqual({ text: "why?" });
    for (const s of seen) {
      const u = new URL(s.url);
      const msg = await canonicalString(s.method, u.pathname + u.search, s.headers.get("x-timestamp")!, s.body);
      expect(s.headers.get("x-device-id")).toBe("dev-1");
      expect(await verifySignature(keys.publicKey, s.headers.get("x-signature")!, msg)).toBe(true);
    }
  });

  it("AC-2.3 claim returns the job, or null on 204", async () => {
    const keys = await generateDeviceKeys();
    let n = 0;
    const { f, seen } = fakeFetch(() => (n++ === 0 ? Response.json({ id: "j1", state: "claimed" }) : new Response(null, { status: 204 })));
    const c = deviceClient({ baseUrl: BASE, deviceId: "d", privateKey: keys.privateKey, fetch: f });
    expect(await c.claim()).toEqual({ id: "j1", state: "claimed" });
    expect(await c.claim()).toBeNull();
    expect(seen[0].method + " " + new URL(seen[0].url).pathname).toBe("POST /d/v1/queue/claim");
  });

  it("AC-2.3 person client hits every person endpoint under /v1 with its headers", async () => {
    const { f, seen } = fakeFetch(() => Response.json({ id: "x" }));
    const c = personClient({ baseUrl: BASE, headers: { "CF-Access-Client-Id": "cid" }, fetch: f });
    await c.upsertTask({ source: "manual", source_id: "m", lane: "work", kind: "email", title: "t", url: null, due_at: null, estimate_min: null, status: "open", important: true, meta: {} });
    await c.listTasks({ lane: "work" });
    await c.patchTask("t1", { estimate_min: 30 });
    await c.createJob({ lane: "work", repo: "o/r", path: "p", title: "t", prompt: "q", idempotency_key: "k" });
    await c.listJobs();
    await c.answerQuestion("q1", "yes");
    await c.registerDevice({ name: "pc", lane: "work", public_key: "AAAA" });
    await c.listDevices();
    await c.listEvents({ since: "42" });
    expect(seen.map((s) => `${s.method} ${new URL(s.url).pathname}${new URL(s.url).search}`)).toEqual([
      "POST /v1/tasks/upsert",
      "GET /v1/tasks?lane=work",
      "PATCH /v1/tasks/t1",
      "POST /v1/jobs",
      "GET /v1/jobs",
      "POST /v1/questions/q1/answer",
      "POST /v1/devices",
      "GET /v1/devices",
      "GET /v1/events?since=42",
    ]);
    expect(JSON.parse(seen[5].body)).toEqual({ answer: "yes" });
    for (const s of seen) expect(s.headers.get("cf-access-client-id")).toBe("cid");
  });

  it("AC-2.3 a non-2xx reply throws HubError with status, error and detail", async () => {
    const { f } = fakeFetch(() => Response.json({ error: "lease_lost", detail: "gone" }, { status: 409 }));
    const keys = await generateDeviceKeys();
    const c = deviceClient({ baseUrl: BASE, deviceId: "d", privateKey: keys.privateKey, fetch: f });
    const err = await c.renew("j1").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HubError);
    expect(err).toMatchObject({ status: 409, error: "lease_lost", detail: "gone" });
  });

  it("v3.35 an Estimate with min_minutes/max_minutes typechecks and round-trips through listJobs", async () => {
    const estimate: Estimate = { bucket: "M", reason: "like #x", basis_job_ids: [], low_confidence: false, min_minutes: 15, max_minutes: 30 };
    const { f } = fakeFetch(() => Response.json([{ id: "j1", estimate }]));
    const jobs = await personClient({ baseUrl: BASE, fetch: f }).listJobs();
    expect(jobs[0].estimate).toEqual(estimate);
    expect(jobs[0].estimate?.max_minutes).toBe(30);
  });

  it("v3.47 listJobs sends open and progress_since; changes(since) reads GET /changes", async () => {
    const { f, seen } = fakeFetch((s) => (s.url.includes("/changes") ? Response.json({ seq: 7, changed: true }) : Response.json([])));
    const c = personClient({ baseUrl: BASE, fetch: f });
    expect(typeof c.changes).toBe("function");
    await c.listJobs({ open: "1" });
    await c.listJobs({ open: "1", progress_since: 12 });
    expect(await c.changes(5)).toEqual({ seq: 7, changed: true });
    await c.changes();
    expect(seen.map((s) => s.url.slice(BASE.length))).toEqual(["/v1/jobs?open=1", "/v1/jobs?open=1&progress_since=12", "/v1/changes?since=5", "/v1/changes"]);
  });
});
