import { env } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { countingDb } from "../src/d1-budget";
import * as github from "../src/github";
import * as lease from "../src/lease";
import * as progress from "../src/loops/progress";
import * as notify from "../src/notify";
import * as commands from "../src/routes/commands";
import { hubLoops } from "../src/tick";
import { tick } from "./loop-helpers";

const HOUR0 = Date.parse("2026-07-01T10:00:00.000Z");
const M = 60_000;
const iso = (ms: number) => new Date(ms).toISOString();

async function rowsRead(loop: string, nowMs: number): Promise<number> {
  const { db, counter } = countingDb(env.DB);
  await hubLoops({ ...env, DB: db }, nowMs, () => {}).find(([n]) => n === loop)![1]();
  return counter.rows_read;
}

describe("a669afb0: minute cron cadence", () => {
  afterEach(() => vi.restoreAllMocks());

  it("lease, commands, github and deliver run every minute; progress only at minutes 0 and 5 and loses no block", async () => {
    const s = {
      lease: vi.spyOn(lease, "expireLeases"),
      commands: vi.spyOn(commands, "sweepCommands"),
      github: vi.spyOn(github, "processDeliveries"),
      deliver: vi.spyOn(notify, "deliver"),
      progress: vi.spyOn(progress, "progressCheck"),
    };
    const at = iso(HOUR0);
    await env.DB.prepare(
      "INSERT INTO tasks (id, source, source_id, lane, kind, title, status, important, created_at, updated_at) VALUES ('cad-t', 'manual', 'cad-t', 'personal', 'homework', 'Cadence task', 'open', 0, ?1, ?1)",
    ).bind(at).run();
    // Blocks ending in minutes the progress loop now skips (2 and 3) and one at minute 7.
    for (const [id, end] of [["cad-b2", 2], ["cad-b3", 3], ["cad-b7", 7]] as const)
      await env.DB.prepare("INSERT INTO blocks (id, start_at, end_at, title, task_ids, lane) VALUES (?, ?, ?, 'B', '[\"cad-t\"]', 'personal')")
        .bind(id, iso(HOUR0 - 30 * M), iso(HOUR0 + end * M)).run();

    for (let min = 0; min < 10; min++) await tick(HOUR0 + min * M);

    for (const k of ["lease", "commands", "github", "deliver"] as const) expect(s[k], k).toHaveBeenCalledTimes(10);
    expect(s.progress.mock.calls.map(([, ms]) => new Date(ms).getUTCMinutes())).toEqual([0, 5]);
    const checked = await env.DB.prepare("SELECT id, checked_at FROM blocks WHERE id LIKE 'cad-b%' ORDER BY id").all<{ id: string; checked_at: string | null }>();
    expect(checked.results).toEqual([
      { id: "cad-b2", checked_at: iso(HOUR0 + 5 * M) },
      { id: "cad-b3", checked_at: iso(HOUR0 + 5 * M) },
      { id: "cad-b7", checked_at: null },
    ]);
    // Exactly one question per checked block, even with the wider gap.
    for (const id of ["cad-b2", "cad-b3"]) {
      const n = await env.DB.prepare("SELECT count(*) AS n FROM notifications WHERE dedupe_key = ?").bind(`progress:${id}`).first<number>("n");
      expect(n, id).toBe(1);
    }
    await tick(HOUR0 + 10 * M);
    expect((await env.DB.prepare("SELECT checked_at FROM blocks WHERE id = 'cad-b7'").first<string>("checked_at"))).toBe(iso(HOUR0 + 10 * M));
  });

  it("with nothing to do, github reads at most 2 rows off minute 0 and progress at most 2 at minute 5", async () => {
    const T = Date.parse("2026-08-01T12:00:00.000Z");
    await env.DB.batch([
      env.DB.prepare("DELETE FROM webhook_deliveries"),
      env.DB.prepare("DELETE FROM blocks"),
      ...Array.from({ length: 20 }, (_, i) => env.DB.prepare("INSERT INTO link_uses (token_hash, at) VALUES (?, ?)").bind(`cad-${i}`, iso(T - i * M))),
      ...Array.from({ length: 20 }, (_, i) => env.DB.prepare("INSERT INTO webhook_deliveries (id, event, payload, received_at, processed_at, result) VALUES (?1, 'pull_request', '{}', ?2, ?3, 'ignored')")
        .bind(`cad-d${i}`, iso(T - 10 * M), iso(T - 5 * M))),
    ]);
    expect(await rowsRead("github", T + M)).toBeLessThanOrEqual(2);
    expect(await rowsRead("progress", T + 5 * M)).toBeLessThanOrEqual(2);
  });
});
