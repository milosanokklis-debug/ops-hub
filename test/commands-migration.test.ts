import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";

describe("migration 0007 (commands)", () => {
  it("creates commands and device_updates, with one active command per device", async () => {
    const names = (await env.DB.prepare("SELECT name FROM sqlite_master WHERE type IN ('table', 'index')").all<{ name: string }>()).results.map((r) => r.name);
    expect(names).toEqual(expect.arrayContaining(["commands", "device_updates", "commands_one_active"]));
    const at = new Date().toISOString();
    await env.DB.prepare("INSERT INTO devices (id, name, lane, public_key, created_at) VALUES ('mig-d', 'd', 'work', 'k', ?)").bind(at).run();
    const ins = (id: string, state: string) =>
      env.DB.prepare("INSERT INTO commands (id, kind, device_id, state, created_at, created_by) VALUES (?, 'update', 'mig-d', ?, ?, 'person:x')").bind(id, state, at).run();
    await ins("c1", "pending");
    await expect(ins("c2", "running")).rejects.toThrow();
    await ins("c3", "done");
    await expect(env.DB.prepare("INSERT INTO commands (id, kind, device_id, state, created_at, created_by) VALUES ('c4', 'reboot', 'mig-d', 'done', ?, 'x')").bind(at).run()).rejects.toThrow();
  });
});
