import { applyD1Migrations, env } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import { pruneRuns } from "../src/routes/runs";
import { deviceCall, makeDevice, personCall, type TestDevice } from "./helpers";

const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString();

/** Every SQL text `run` prepares on env.DB. */
async function sqlOf(run: () => Promise<unknown>): Promise<string[]> {
  const spy = vi.spyOn(env.DB, "prepare");
  try {
    await run();
    return spy.mock.calls.map(([sql]) => sql);
  } finally {
    spy.mockRestore();
  }
}

const post = (d: TestDevice, b: Record<string, unknown>) => deviceCall(d, "POST", "/runs", b);
type Run = { run_key: string; device_id: string; running: boolean; outcome: string | null };

describe("a669afb0: runs read a device's last heartbeat from devices.last_seen_at", () => {
  it("a fresh heartbeat keeps an old open run running, a quiet device's run is unknown, and the prune ends only that one", async () => {
    const alive = await makeDevice("work");
    const quiet = await makeDevice("work");
    await post(alive, { run_key: "ls-a", role: "builder", started_at: ago(120) });
    await post(quiet, { run_key: "ls-q", role: "builder", started_at: ago(120) });
    await env.DB.prepare("UPDATE agent_runs SET updated_at = ? WHERE device_id IN (?, ?)").bind(ago(30), alive.id, quiet.id).run();
    expect((await deviceCall(alive, "POST", "/heartbeat", { running_jobs: 1, disk_free_gb: 10 })).status).toBe(200);
    expect((await deviceCall(quiet, "POST", "/heartbeat", { running_jobs: 0, disk_free_gb: 10 })).status).toBe(200);
    await env.DB.prepare("UPDATE devices SET last_seen_at = ? WHERE id = ?").bind(ago(20), quiet.id).run();

    let all: Run[] = [];
    let running: Run[] = [];
    const sqls = await sqlOf(async () => {
      all = (await (await personCall("GET", "/runs?lane=work&limit=500")).json()) as Run[];
      running = (await (await personCall("GET", "/runs?lane=work&running=1&limit=500")).json()) as Run[];
      await pruneRuns(env.DB, Date.now());
    });
    const pick = (d: TestDevice) => all.find((r) => r.device_id === d.id)!;
    expect(pick(alive)).toMatchObject({ running: true, outcome: null });
    expect(pick(quiet)).toMatchObject({ running: false, outcome: "unknown" });
    expect(running.map((r) => r.device_id)).toContain(alive.id);
    expect(running.map((r) => r.device_id)).not.toContain(quiet.id);
    const ended = await env.DB.prepare("SELECT device_id, outcome FROM agent_runs WHERE run_key LIKE 'ls-%' ORDER BY run_key").all();
    expect(ended.results).toEqual([{ device_id: alive.id, outcome: null }, { device_id: quiet.id, outcome: "unknown" }]);
    expect(sqls.filter((s) => /heartbeats/.test(s)), "runs and the prune never read heartbeats").toEqual([]);
  });

  it("POST /heartbeat stamps devices.last_seen_at with the heartbeat's time", async () => {
    const d = await makeDevice("work");
    const r = (await (await deviceCall(d, "POST", "/heartbeat", { running_jobs: 0, disk_free_gb: 10 })).json()) as { at: string };
    expect(await env.DB.prepare("SELECT last_seen_at FROM devices WHERE id = ?").bind(d.id).first("last_seen_at")).toBe(r.at);
  });

  it("migration 0057 backfills last_seen_at from each device's newest heartbeat", async () => {
    const db = env.MIG_DB;
    await applyD1Migrations(db, env.TEST_MIGRATIONS.filter((m) => m.name < "0057"));
    await db.batch([
      db.prepare("INSERT INTO devices (id, name, lane, public_key, created_at) VALUES ('m1', 'a', 'work', 'k', ?1), ('m2', 'b', 'work', 'k', ?1)").bind(ago(0)),
      db.prepare("INSERT INTO heartbeats (device_id, at, running_jobs) VALUES ('m1', ?, '0'), ('m1', ?, '0')").bind(ago(50), ago(5)),
    ]);
    await applyD1Migrations(db, env.TEST_MIGRATIONS.filter((m) => m.name.startsWith("0057")));
    expect((await db.prepare("SELECT id, last_seen_at FROM devices ORDER BY id").all()).results).toEqual([
      { id: "m1", last_seen_at: expect.stringMatching(/Z$/) },
      { id: "m2", last_seen_at: null },
    ]);
    const m1 = await db.prepare("SELECT last_seen_at FROM devices WHERE id = 'm1'").first<string>("last_seen_at");
    expect(Date.now() - Date.parse(m1!)).toBeLessThan(6 * 60_000);
  });
});
