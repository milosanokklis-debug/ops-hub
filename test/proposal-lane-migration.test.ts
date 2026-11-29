import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";

describe("migration 0008 (proposal lane)", () => {
  it("adds proposals.lane, default personal, checked to personal or work, with a lane index", async () => {
    const at = new Date().toISOString();
    await env.DB.prepare("INSERT INTO proposals (id, kind, title, state, created_at, created_by) VALUES ('mig-p1', 'add', 'x', 'pending', ?, 'person:x')").bind(at).run();
    expect((await env.DB.prepare("SELECT lane FROM proposals WHERE id = 'mig-p1'").first<{ lane: string }>())?.lane).toBe("personal");
    await env.DB.prepare("INSERT INTO proposals (id, kind, title, state, created_at, created_by, lane) VALUES ('mig-p2', 'add', 'x', 'pending', ?, 'person:x', 'work')").bind(at).run();
    await expect(env.DB.prepare("INSERT INTO proposals (id, kind, title, state, created_at, created_by, lane) VALUES ('mig-p3', 'add', 'x', 'pending', ?, 'person:x', 'other')").bind(at).run()).rejects.toThrow();
    const names = (await env.DB.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all<{ name: string }>()).results.map((r) => r.name);
    expect(names).toContain("proposals_lane");
  });
});
