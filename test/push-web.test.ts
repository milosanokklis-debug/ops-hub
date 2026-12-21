import { applyD1Migrations, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { consoleNotice, enqueue } from "../src/notify";

describe("migration 0054 (console and helpmee notifications)", () => {
  it("step 1: a console notification with a link is stored; the old notification and its items survive", async () => {
    const mig = env.MIG_DB;
    const all = env.TEST_MIGRATIONS;
    expect(all.map((m) => m.name)).toContain("0054_push_console_helpmee.sql");
    await applyD1Migrations(mig, all.filter((m) => m.name < "0054"));
    const at = "2026-12-01T10:00:00.000Z";
    await mig.batch([
      mig.prepare("INSERT INTO tasks (id, source, source_id, lane, kind, title, status, important, created_at, updated_at) VALUES ('t1', 'manual', 't1', 'personal', 'homework', 't', 'open', 0, ?, ?)").bind(at, at),
      mig.prepare("INSERT INTO notifications (id, kind, dedupe_key, title, body, state, created_at) VALUES ('n-old', 'progress', 'progress:old', 'P', 'B', 'sent', ?)").bind(at),
      mig.prepare("INSERT INTO notification_items (notification_id, task_id, title) VALUES ('n-old', 't1', 'Task')"),
    ]);
    await applyD1Migrations(mig, all);
    await mig.batch(enqueue(mig, { kind: "console", dedupe_key: "console:personal:1:turn1", title: "Personal console replied", body: "hi", link: "/ops/voice" }, Date.now()));
    expect(await mig.prepare("SELECT kind, title, body, link FROM notifications WHERE dedupe_key = 'console:personal:1:turn1'").first())
      .toEqual({ kind: "console", title: "Personal console replied", body: "hi", link: "/ops/voice" });
    expect(await mig.prepare("SELECT kind, link FROM notifications WHERE id = 'n-old'").first()).toEqual({ kind: "progress", link: null });
    expect((await mig.prepare("SELECT notification_id, task_id, title FROM notification_items").all()).results).toEqual([{ notification_id: "n-old", task_id: "t1", title: "Task" }]);
    expect((await mig.prepare("PRAGMA foreign_key_check").all()).results).toEqual([]);
  });
});

describe("per-lane console notice (v3.87)", () => {
  it("step 3: hub and personal get the reply without markdown, cut at 140 chars; work gets no text", () => {
    const md = "## Plan\n\n- **one** `two` and [three](https://x.test)\n> four_five";
    expect(consoleNotice("hub", md)).toEqual({ title: "Hub console replied", body: "Plan - one two and three four_five", link: "/ops/voice" });
    expect(consoleNotice("personal", "y".repeat(300)).body).toBe("y".repeat(140));
    expect(consoleNotice("work", md)).toEqual({ title: "Work console replied", body: "", link: "/ops/voice" });
  });
});
