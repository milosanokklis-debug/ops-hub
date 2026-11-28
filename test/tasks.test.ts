import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { countRows, deviceCall, makeDevice, personCall } from "./helpers";

let seq = 0;
function task(over: Record<string, unknown> = {}) {
  return { source: "canvas", source_id: `c-${++seq}-${crypto.randomUUID().slice(0, 6)}`, lane: "personal", kind: "homework", title: "Essay", url: "https://canvas.example/a/1", due_at: "2030-12-01T05:00:00.000Z", estimate_min: 90, status: "open", important: true, meta: { course: "ENG101" }, ...over };
}

const eventsFor = (id: string) => countRows("events", "subject_id = ?", id);

describe("tasks", () => {
  it("AC-5.1 the same upsert twice gives one row, the same Task and exactly one event", async () => {
    const d = await makeDevice("personal");
    const body = task();
    const r1 = await deviceCall(d, "POST", "/tasks/upsert", body);
    const r2 = await deviceCall(d, "POST", "/tasks/upsert", body);
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    const t1 = (await r1.json()) as Record<string, unknown>;
    const t2 = (await r2.json()) as Record<string, unknown>;
    expect(t2).toEqual(t1);
    expect(t1).toEqual({ id: t1.id, ...body });
    expect(Object.keys(t1).sort()).toEqual(["due_at", "estimate_min", "id", "important", "kind", "lane", "meta", "source", "source_id", "status", "title", "url"]);
    expect(await countRows("tasks", "source = ? AND source_id = ?", body.source, body.source_id)).toBe(1);
    expect(await eventsFor(t1.id as string)).toBe(1);
  });

  it("AC-5.2 a changed upsert updates the row and adds one event", async () => {
    const d = await makeDevice("personal");
    const body = task();
    const t1 = (await (await deviceCall(d, "POST", "/tasks/upsert", body)).json()) as { id: string };
    const r = await deviceCall(d, "POST", "/tasks/upsert", { ...body, title: "Essay v2", meta: { course: "ENG102" } });
    const t2 = (await r.json()) as { id: string; title: string; meta: unknown };
    expect(t2.id).toBe(t1.id);
    expect(t2.title).toBe("Essay v2");
    expect(t2.meta).toEqual({ course: "ENG102" });
    expect(await eventsFor(t1.id)).toBe(2);
    expect(await countRows("tasks", "source_id = ?", body.source_id)).toBe(1);
  });

  it("AC-5.3 a personal device cannot touch the work lane", async () => {
    const d = await makeDevice("personal");
    const up = await deviceCall(d, "POST", "/tasks/upsert", task({ lane: "work", kind: "email" }));
    expect(up.status).toBe(403);
    expect(((await up.json()) as { error: string }).error).toBe("wrong_lane");
    const work = (await (await personCall("POST", "/tasks/upsert", task({ lane: "work" }))).json()) as { id: string; source: string; source_id: string };
    expect((await deviceCall(d, "PATCH", `/tasks/${work.id}`, { status: "done" })).status).toBe(403);
    expect((await deviceCall(d, "GET", "/tasks?lane=work")).status).toBe(403);
    // the same source+source_id already in the other lane is refused too
    expect((await deviceCall(d, "POST", "/tasks/upsert", task({ source: work.source, source_id: work.source_id }))).status).toBe(403);
    expect(await countRows("tasks", "source_id = ? AND lane = 'work'", work.source_id)).toBe(1);
  });

  it("AC-5.4 devices see their lane; people see both; filters narrow the list", async () => {
    const tag = crypto.randomUUID().slice(0, 8);
    const mk = (o: Record<string, unknown>) => personCall("POST", "/tasks/upsert", task({ meta: { tag }, ...o }));
    await mk({ lane: "personal", status: "open", kind: "homework", important: true, due_at: "2026-12-01T00:00:00Z" });
    await mk({ lane: "personal", status: "done", kind: "email", important: false, due_at: null });
    await mk({ lane: "work", status: "open", kind: "application", important: false, due_at: "2026-11-26T00:00:00Z" });
    const mine = (list: Array<{ meta: { tag?: string }; lane?: string }>) => list.filter((t) => t.meta.tag === tag);
    const d = await makeDevice("personal");
    const dl = mine(await (await deviceCall(d, "GET", "/tasks")).json());
    expect(dl.length).toBe(2);
    expect(dl.every((t: { lane?: string }) => t.lane === "personal")).toBe(true);
    const pl = async (q: string) => mine(await (await personCall("GET", `/tasks${q}`)).json()) as Array<Record<string, unknown>>;
    expect((await pl("")).length).toBe(3);
    expect((await pl("?status=open")).length).toBe(2);
    expect((await pl("?kind=email")).map((t) => t.kind)).toEqual(["email"]);
    expect((await pl("?lane=work")).map((t) => t.lane)).toEqual(["work"]);
    expect((await pl("?important=true")).length).toBe(1);
    expect((await pl("?important=false")).length).toBe(2);
    expect((await pl("?due_before=2026-11-30T00:00:00Z")).map((t) => t.kind)).toEqual(["application"]);
    expect((await pl("?status=open&lane=personal")).length).toBe(1);
    expect((await personCall("GET", "/tasks?status=bogus")).status).toBe(422);
    expect((await personCall("GET", "/tasks?due_before=soon")).status).toBe(422);
  });

  it("AC-5.5 PATCH changes status, estimate_min or due_at with one event; other fields or bad values give 422", async () => {
    const t = (await (await personCall("POST", "/tasks/upsert", task())).json()) as { id: string };
    const r = await personCall("PATCH", `/tasks/${t.id}`, { status: "in_progress", estimate_min: 15, due_at: "2030-12-02T00:00:00Z" });
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ id: t.id, status: "in_progress", estimate_min: 15, due_at: "2030-12-02T00:00:00.000Z" });
    expect(await eventsFor(t.id)).toBe(2);
    expect((await (await personCall("PATCH", `/tasks/${t.id}`, { due_at: null, estimate_min: null })).json())).toMatchObject({ due_at: null, estimate_min: null });
    expect(await eventsFor(t.id)).toBe(3);
    for (const bad of [{ title: "x" }, { status: "later" }, { estimate_min: -1 }, { estimate_min: 1.5 }, { due_at: "tomorrow" }, {}]) {
      expect((await personCall("PATCH", `/tasks/${t.id}`, bad)).status, JSON.stringify(bad)).toBe(422);
    }
    expect(await eventsFor(t.id)).toBe(3);
    expect((await personCall("PATCH", "/tasks/nope", { status: "done" })).status).toBe(404);
  });

  it("AC-5.6 a bad upsert body gives 422 and writes nothing", async () => {
    const before = await countRows("events");
    const bads = [task({ title: undefined }), task({ title: "" }), task({ source: "slack" }), task({ kind: "chore" }), task({ status: "later" }), task({ important: "yes" }), task({ estimate_min: "5" }), task({ meta: [] }), task({ url: 5 }), task({ id: "mine" })];
    for (const b of bads) {
      const res = await personCall("POST", "/tasks/upsert", b);
      expect(res.status, JSON.stringify(b)).toBe(422);
      expect(await countRows("tasks", "source_id = ?", b.source_id)).toBe(0);
    }
    expect(await countRows("events")).toBe(before);
  });

  it("AC-5.7 if the event insert fails, the task write is rolled back", async () => {
    await env.DB.prepare("CREATE TRIGGER fail_task_events BEFORE INSERT ON events WHEN NEW.type LIKE 'task.%' BEGIN SELECT RAISE(ABORT, 'forced'); END").run();
    try {
      const body = task();
      const res = await personCall("POST", "/tasks/upsert", body);
      expect(res.status).toBe(500);
      expect(await countRows("tasks", "source_id = ?", body.source_id)).toBe(0);
    } finally {
      await env.DB.prepare("DROP TRIGGER fail_task_events").run();
    }
  });
});
