import { env } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { countRows, deviceCall, makeDevice, personCall } from "./helpers";

const iso = (ms: number) => new Date(ms).toISOString();
const H = 3_600_000;
const M = 60_000;

let seq = 0;
const task = (over: Record<string, unknown> = {}) => ({
  source: "canvas", source_id: `s-${++seq}-${crypto.randomUUID().slice(0, 6)}`, lane: "personal", kind: "homework", title: `Task ${seq}`,
  url: null, due_at: null, estimate_min: 60, status: "open", important: false, meta: {}, ...over,
});

async function newTask(over: Record<string, unknown> = {}) {
  const r = await personCall("POST", "/tasks/upsert", task(over));
  expect(r.status).toBe(200);
  return (await r.json()) as { id: string; title: string; status: string; estimate_min: number | null };
}

async function eventsOf(type: string, subject: string) {
  const all = (await (await personCall("GET", `/events?type=${type}`)).json()) as { subject_id: string; data: Record<string, unknown> }[];
  return all.filter((e) => e.subject_id === subject);
}

/** Local HH:MM in America/New_York (the default settings.timezone). */
const hhmm = (ms: number) => new Intl.DateTimeFormat("en-GB", { timeZone: "America/New_York", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(ms);

afterEach(() => vi.restoreAllMocks());

describe("schedule sync", () => {
  it("AC-4.1 a re-sync without a block removes it; kept blocks keep id and checked_at", async () => {
    const base = Date.now() + 30 * 24 * H;
    const from = iso(base), to = iso(base + 24 * H);
    const b = (id: string, h: number, over: Record<string, unknown> = {}) => ({ id, start_at: iso(base + h * H), end_at: iso(base + (h + 1) * H), title: `Block ${id}`, task_ids: [], job_id: null, ...over });
    const ids = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
    const r1 = await personCall("PUT", "/schedule", { from, to, blocks: [b(ids[0], 1), b(ids[1], 3), b(ids[2], 5, { job_id: "job-1" })], events: [{ start_at: iso(base + 2 * H), end_at: iso(base + 2.5 * H), title: "Dentist" }] });
    expect(r1.status).toBe(200);
    expect(await r1.json()).toMatchObject({ blocks: 3, events: 1 });
    await env.DB.prepare("UPDATE blocks SET checked_at = ? WHERE id = ?").bind(iso(base), ids[0]).run();

    const r2 = await personCall("PUT", "/schedule", { from, to, blocks: [b(ids[0], 1, { title: "Renamed" }), b(ids[2], 5, { job_id: "job-1" })], events: [] });
    expect(r2.status).toBe(200);
    const g = (await (await personCall("GET", `/schedule?from=${from}&to=${to}`)).json()) as { blocks: { id: string; title: string; checked_at: string | null; lane: string }[]; events: unknown[]; synced_at: string };
    expect(g.blocks.map((x) => x.id)).toEqual([ids[0], ids[2]]);
    expect(g.blocks[0].title).toBe("Renamed");
    expect(g.blocks[0].checked_at).toBe(iso(base));
    expect(g.blocks[0].lane).toBe("personal");
    expect(g.blocks[1].lane).toBe("work");
    expect(g.events).toEqual([]);
    expect(typeof g.synced_at).toBe("string");

    // A personal device sees no work blocks.
    const d = await makeDevice("personal");
    const dg = (await (await deviceCall(d, "GET", `/schedule?from=${from}&to=${to}`)).json()) as { blocks: { id: string }[] };
    expect(dg.blocks.map((x) => x.id)).toEqual([ids[0]]);

    for (const bad of [
      { from: to, to: from, blocks: [], events: [] },
      { from, to: iso(base + 40 * 24 * H), blocks: [], events: [] },
      { from, to, blocks: [b(ids[0], 1), b(ids[0], 2)], events: [] },
      { from, to, blocks: [b("x", 30)], events: [] },
      { from, to, blocks: [{ ...b("y", 1), end_at: iso(base + H) }], events: [] },
    ]) expect((await personCall("PUT", "/schedule", bad)).status).toBe(422);
    expect((await deviceCall(d, "PUT", "/schedule", { from, to, blocks: [], events: [] })).status).toBe(404);
  });

  it("a full-size sync sends a small fixed batch and keeps data right", async () => {
    const base = Date.now() + 30 * 24 * H;
    const from = iso(base), to = iso(base + 24 * H);
    const blocks = Array.from({ length: 500 }, (_, i) => ({
      id: `full-${i}`, start_at: iso(base + i * 60_000), end_at: iso(base + (i + 1) * 60_000), title: `B${i}`,
      task_ids: i % 2 ? [`t${i}`, "t'x"] : [], job_id: i % 3 === 0 ? `job-${i}` : i % 3 === 1 ? null : undefined,
    }));
    const events = Array.from({ length: 500 }, (_, i) => ({ start_at: iso(base + i * 60_000), end_at: iso(base + (i + 1) * 60_000), title: `E${i}` }));
    const batch = vi.spyOn(env.DB, "batch");
    const r = await personCall("PUT", "/schedule", { from, to, blocks, events });
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ blocks: 500, events: 500 });
    expect(batch.mock.calls[0][0].length).toBeLessThanOrEqual(10);

    await env.DB.prepare("UPDATE blocks SET checked_at = ? WHERE id = 'full-7'").bind(iso(base)).run();
    expect((await personCall("PUT", "/schedule", { from, to, blocks, events })).status).toBe(200);
    const g = (await (await personCall("GET", `/schedule?from=${from}&to=${to}`)).json()) as { blocks: { id: string; task_ids: string[]; lane: string; job_id: string | null; checked_at: string | null }[]; events: unknown[] };
    expect(g.blocks).toHaveLength(500);
    expect(g.events).toHaveLength(500);
    const byId = Object.fromEntries(g.blocks.map((x) => [x.id, x]));
    expect(byId["full-7"].task_ids).toEqual(["t7", "t'x"]);
    expect(byId["full-7"].checked_at).toBe(iso(base));
    expect(byId["full-3"]).toMatchObject({ lane: "work", job_id: "job-3", task_ids: ["t3", "t'x"] });
    expect(byId["full-4"]).toMatchObject({ lane: "personal", job_id: null });
    expect(byId["full-5"]).toMatchObject({ lane: "personal", job_id: null });
  });
});

describe("progress", () => {
  it("AC-4.2 partly, done and not_started change the task as the contract says", async () => {
    const t = await newTask({ estimate_min: 120 });
    const r = await personCall("POST", `/tasks/${t.id}/progress`, { answer: "partly", minutes_left: 40 });
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ id: t.id, status: "in_progress", estimate_min: 40 });
    const ev = await eventsOf("replan.requested", t.id);
    expect(ev.map((e) => e.data)).toEqual([{ task_id: t.id, reason: "partly" }]);
    expect(await countRows("progress", "task_id = ?", t.id)).toBe(1);

    const n = await newTask({ estimate_min: 50 });
    const rn = await personCall("POST", `/tasks/${n.id}/progress`, { answer: "not_started" });
    expect(await rn.json()).toMatchObject({ status: "open", estimate_min: 50 });
    expect(await eventsOf("replan.requested", n.id)).toEqual([]);

    const d = await makeDevice("personal");
    const rd = await deviceCall(d, "POST", `/tasks/${t.id}/progress`, { answer: "done" });
    expect(await rd.json()).toMatchObject({ status: "done" });
    expect((await personCall("POST", `/tasks/${t.id}/progress`, { answer: "partly" })).status).toBe(409);
    expect((await personCall("POST", `/tasks/${t.id}/progress`, { answer: "done" })).status).toBe(200);
    expect((await personCall("POST", `/tasks/${n.id}/progress`, { answer: "not_started", minutes_left: 5 })).status).toBe(422);
    expect((await personCall("POST", `/tasks/${n.id}/progress`, { answer: "maybe" })).status).toBe(422);
    expect((await personCall("POST", `/tasks/nope/progress`, { answer: "done" })).status).toBe(404);
    const w = await makeDevice("work");
    expect((await deviceCall(w, "POST", `/tasks/${n.id}/progress`, { answer: "done" })).status).toBe(403);
  });
});

describe("replan requests", () => {
  it("AC-4.3 new task due within 72 h and a changed estimate each log one replan.requested; PATCH logs none", async () => {
    const body = task({ due_at: iso(Date.now() + 48 * H) });
    const t = (await (await personCall("POST", "/tasks/upsert", body)).json()) as { id: string };
    expect((await eventsOf("replan.requested", t.id)).map((e) => e.data.reason)).toEqual(["new_due_soon"]);
    await personCall("POST", "/tasks/upsert", body); // no change, no request
    await personCall("POST", "/tasks/upsert", { ...body, estimate_min: 90 });
    expect((await eventsOf("replan.requested", t.id)).map((e) => e.data.reason)).toEqual(["new_due_soon", "estimate_changed"]);
    await personCall("PATCH", `/tasks/${t.id}`, { estimate_min: 10 });
    expect((await eventsOf("replan.requested", t.id)).length).toBe(2);
    const far = (await (await personCall("POST", "/tasks/upsert", task({ due_at: iso(Date.now() + 100 * H) }))).json()) as { id: string };
    expect(await eventsOf("replan.requested", far.id)).toEqual([]);
  });

  it("AC-4.3 with replan_url set the hub POSTs a signed body; a failing URL logs replan.failed and the request still succeeds", async () => {
    const url = "https://planner.example/api/ops/replan";
    expect((await personCall("PUT", "/settings", { replan_url: url })).status).toBe(200);
    const seen: { url: string; body: string; sig: string | null }[] = [];
    let status = 200;
    const real = globalThis.fetch;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const req = new Request(input as RequestInfo, init);
      if (!req.url.startsWith("https://planner.example/")) return real(input as RequestInfo, init);
      seen.push({ url: req.url, body: await req.text(), sig: req.headers.get("X-Ops-Hub-Signature-256") });
      return new Response("x", { status });
    });
    try {
      const t = await newTask({ estimate_min: 100 });
      expect((await personCall("POST", `/tasks/${t.id}/progress`, { answer: "partly", minutes_left: 20 })).status).toBe(200);
      expect(seen.length).toBe(1);
      expect(seen[0].url).toBe(url);
      const sent = JSON.parse(seen[0].body) as { task_id: string; reason: string; event_id: number };
      expect(sent.task_id).toBe(t.id);
      expect(sent.reason).toBe("partly");
      expect(typeof sent.event_id).toBe("number");
      const key = await crypto.subtle.importKey("raw", new TextEncoder().encode("test-replan-secret"), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
      const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(seen[0].body)));
      expect(seen[0].sig).toBe("sha256=" + [...mac].map((b) => b.toString(16).padStart(2, "0")).join(""));
      expect((await eventsOf("replan.sent", t.id)).length).toBe(1);

      status = 404;
      const t2 = await newTask({ estimate_min: 100 });
      expect((await personCall("POST", `/tasks/${t2.id}/progress`, { answer: "partly" })).status).toBe(200);
      const failed = await eventsOf("replan.failed", t2.id);
      expect(failed.length).toBe(1);
      expect(failed[0].data.status).toBe(404);
    } finally {
      await personCall("PUT", "/settings", { replan_url: null });
    }
  });
});

describe("quick answers", () => {
  it("AC-4.4 today, next and due answer with the fixed wording and only the caller's lane", async () => {
    const now = Date.now();
    // Clear today's window so the counts are this test's own.
    const from = iso(now - 24 * H), to = iso(now + 24 * H);
    const soon = { id: crypto.randomUUID(), start_at: iso(now + M), end_at: iso(now + 2 * M), title: "Read ch. 4", task_ids: [], job_id: null };
    const work = { id: crypto.randomUUID(), start_at: iso(now + 30 * 1000), end_at: iso(now + 3 * M), title: "Job block", task_ids: [], job_id: "j" };
    await env.DB.prepare("UPDATE tasks SET status = 'dropped' WHERE status IN ('open', 'in_progress')").run();
    expect((await personCall("PUT", "/schedule", { from, to, blocks: [soon, work], events: [] })).status).toBe(200);
    const due1 = await newTask({ title: "Lab report", due_at: iso(now + 90 * 1000) });
    await newTask({ title: "Essay", due_at: iso(now + 30 * H) });
    await newTask({ title: "Work thing", lane: "work", source: "manual", due_at: iso(now + 2 * M) });

    const d = await makeDevice("personal");
    const today = (await (await deviceCall(d, "GET", "/quick/today")).json()) as { text: string; items: { type: string; id: string }[] };
    expect(today.text).toBe("Today: 1 block, 1 task due.");
    expect(today.items).toEqual([
      { type: "block", id: soon.id, title: "Read ch. 4", start_at: soon.start_at, end_at: soon.end_at },
      { type: "task", id: due1.id, title: "Lab report", due_at: iso(now + 90 * 1000) },
    ]);

    const next = (await (await deviceCall(d, "GET", "/quick/next")).json()) as { text: string; items: { id: string }[] };
    expect(next.text).toBe(`Next: Read ch. 4 at ${hhmm(now + M)}.`);
    expect(next.items.map((i) => i.id)).toEqual([soon.id]);

    const due = (await (await deviceCall(d, "GET", "/quick/due")).json()) as { text: string; items: { title: string }[] };
    expect(due.text).toBe("Due in the next 48 hours: 2.");
    expect(due.items.map((i) => i.title)).toEqual(["Lab report", "Essay"]);

    const all = (await (await personCall("GET", "/quick/due")).json()) as { text: string };
    expect(all.text).toBe("Due in the next 48 hours: 3.");

    await env.DB.prepare("DELETE FROM blocks").run(); // other tests' future blocks too
    const none = (await (await deviceCall(d, "GET", "/quick/next")).json()) as { text: string; items: unknown[] };
    expect(none).toEqual({ text: "Nothing scheduled next.", items: [] });
  });
});

describe("intake age", () => {
  it("AC-4.5 every upsert call records last_seen_at for its source, no-op calls included", async () => {
    const body = task({ source: "scholarship" });
    await personCall("POST", "/tasks/upsert", body);
    const first = ((await (await personCall("GET", "/intake")).json()) as { source: string; last_seen_at: string }[]).find((s) => s.source === "scholarship")!;
    expect(first).toBeTruthy();
    await new Promise((r) => setTimeout(r, 5));
    await personCall("POST", "/tasks/upsert", body); // no-op
    const second = ((await (await personCall("GET", "/intake")).json()) as { source: string; last_seen_at: string }[]).find((s) => s.source === "scholarship")!;
    expect(second.last_seen_at > first.last_seen_at).toBe(true);
    expect(await countRows("events", "type = 'task.upserted' AND subject_id IN (SELECT id FROM tasks WHERE source_id = ?)", body.source_id)).toBe(1);
  });
});
