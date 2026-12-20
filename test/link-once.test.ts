import { env } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { call, personCall } from "./helpers";
import { linkReq, signLink } from "./loop-helpers";

afterEach(() => vi.restoreAllMocks());

const nowSec = () => Math.floor(Date.now() / 1000);

describe("one-tap link burn", () => {
  it("a partly link whose replan bookkeeping fails stays burned: one progress row, second tap already_applied", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const body = { source: "manual", source_id: crypto.randomUUID(), lane: "personal", kind: "homework", title: "Once", url: null, due_at: null, estimate_min: 90, status: "open", important: false, meta: {} };
    const t = (await (await personCall("POST", "/tasks/upsert", body)).json()) as { id: string };
    const tok = await signLink({ n: "n-once", a: "partly", t: t.id, e: nowSec() + 3600 });
    await env.DB.exec("CREATE TRIGGER fail_replan BEFORE INSERT ON events WHEN NEW.type = 'replan.requested' BEGIN SELECT RAISE(ABORT, 'boom'); END");
    try {
      const first = await call(linkReq(tok, "POST", { minutes_left: 20 }));
      const second = await call(linkReq(tok, "POST", { minutes_left: 20 }));
      expect(await second.json()).toMatchObject({ ok: true, applied: false, reason: "already_applied" });
      expect(first.status).toBe(200);
    } finally {
      await env.DB.exec("DROP TRIGGER fail_replan");
    }
    const n = async (sql: string) => (await env.DB.prepare(sql).bind(t.id).first<{ n: number }>())!.n;
    expect(await n("SELECT count(*) n FROM events WHERE type = 'task.progress' AND subject_id = ?")).toBe(1);
    expect(await n("SELECT count(*) n FROM progress WHERE task_id = ?")).toBe(1);
  });

  it("a failing cleanup DELETE does not hide the original 404", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const tok = await signLink({ n: "n-del", a: "done", t: "no-such-task", e: nowSec() + 60 });
    await env.DB.exec("CREATE TRIGGER fail_unburn BEFORE DELETE ON link_uses BEGIN SELECT RAISE(ABORT, 'boom'); END");
    try {
      const r = await call(linkReq(tok));
      expect(r.status).toBe(404);
      expect(await r.json()).toMatchObject({ error: "not_found" });
    } finally {
      await env.DB.exec("DROP TRIGGER fail_unburn");
    }
  });
});
