import { env, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";

describe("scaffold", () => {
  it("AC-1.1 GET /health returns 200 {ok:true} with no headers", async () => {
    const res = await SELF.fetch("https://hub.test/health");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
  });

  it("AC-1.2 all six tables exist", async () => {
    const { results } = await env.DB.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name",
    ).all<{ name: string }>();
    const names = results.map((r) => r.name);
    for (const t of ["devices", "events", "heartbeats", "jobs", "questions", "tasks"]) {
      expect(names).toContain(t);
    }
  });

  it("AC-1.3 unique (source, source_id) on tasks and unique idempotency_key on jobs", async () => {
    const task = (id: string) =>
      env.DB.prepare(
        `INSERT INTO tasks (id, source, source_id, lane, kind, title, status, important, meta, created_at, updated_at)
         VALUES (?, 'canvas', 'c-1', 'personal', 'homework', 't', 'open', 0, '{}', 'x', 'x')`,
      ).bind(id).run();
    await task("t1");
    await expect(task("t2")).rejects.toThrow(/UNIQUE/);

    const job = (id: string) =>
      env.DB.prepare(
        `INSERT INTO jobs (id, lane, repo, path, title, prompt, idempotency_key, state, attempts, created_at, updated_at)
         VALUES (?, 'work', 'r', 'p', 't', 'q', 'k-1', 'ready', 0, 'x', 'x')`,
      ).bind(id).run();
    await job("j1");
    await expect(job("j2")).rejects.toThrow(/UNIQUE/);
  });

  it("AC-1.4 unknown path returns 404 JSON with error and detail", async () => {
    const res = await SELF.fetch("https://hub.test/nope");
    expect(res.status).toBe(404);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.error).toBe("not_found");
    expect(typeof body.detail).toBe("string");
  });
});
