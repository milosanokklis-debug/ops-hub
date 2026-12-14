import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { progressCheck } from "../src/loops/progress";
import { personCall } from "./helpers";

const iso = (ms: number) => new Date(ms).toISOString();
const M = 60_000;

beforeEach(async () => {
  await env.DB.prepare("DELETE FROM blocks").run();
  await env.DB.prepare("DELETE FROM notifications").run();
});

async function task(title: string) {
  const body = { source: "manual", source_id: crypto.randomUUID(), lane: "personal", kind: "homework", title, url: null, due_at: null, estimate_min: 60, status: "open", important: false, meta: {} };
  return (await (await personCall("POST", "/tasks/upsert", body)).json()) as { id: string };
}

function spyDb() {
  const sqls: string[] = [];
  const db = new Proxy(env.DB, {
    get(t, k) {
      if (k === "prepare") return (sql: string) => { sqls.push(sql); return t.prepare(sql); };
      const v = Reflect.get(t, k);
      return typeof v === "function" ? v.bind(t) : v;
    },
  });
  return { db: db as D1Database, holdReads: () => sqls.filter((s) => /FROM blocks WHERE end_at >/.test(s)).length };
}

describe("progress check holdUntil", () => {
  it("reads holdUntil once for three ended blocks during quiet hours", async () => {
    await personCall("PUT", "/settings", { quiet_hours: { start: "00:00", end: "23:59" } });
    const now = Date.parse("2026-06-15T16:00:00Z");
    for (let i = 0; i < 3; i++) {
      const t = await task(`T${i}`);
      await env.DB.prepare("INSERT INTO blocks (id, start_at, end_at, title, task_ids, lane) VALUES (?, ?, ?, 'B', ?, 'personal')")
        .bind(`hb-${i}`, iso(now - 70 * M + i), iso(now - 10 * M + i), JSON.stringify([t.id])).run();
    }
    const spy = spyDb();
    await progressCheck({ ...env, DB: spy.db }, now);
    const rows = (await env.DB.prepare("SELECT hold_until FROM notifications WHERE kind = 'progress'").all<{ hold_until: string | null }>()).results;
    expect(rows.length).toBe(3);
    expect(new Set(rows.map((r) => r.hold_until)).size).toBe(1);
    expect(rows[0].hold_until).not.toBeNull();
    expect(spy.holdReads()).toBe(1);
  });
});
