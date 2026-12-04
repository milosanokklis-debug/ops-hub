import { applyD1Migrations, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";

// Migration 0024 runs on the second, empty database (MIG_DB): everything before it, a row in every lane table and
// every FK child, then 0024.
const all = env.TEST_MIGRATIONS;
const before = all.filter((m) => m.name < "0024");
const db = env.MIG_DB;
const at = "2026-12-01T10:00:00.000Z";

const LANE_TABLES = ["devices", "tasks", "usage_state", "blocks", "proposals", "jobs", "consoles", "console_messages",
  "device_usage", "agent_runs", "job_prs", "console_archives", "projects"];
const CHILD_TABLES = ["heartbeats", "commands", "device_updates", "progress", "notifications", "notification_items",
  "questions", "job_progress", "job_flags", "project_sections", "project_changes"];

// One insert per lane table, keyed by a suffix so a test can add rows with any lane.
function laneInsert(table: string, s: string, lane: string): D1PreparedStatement {
  const q: Record<string, [string, unknown[]]> = {
    devices: ["INSERT INTO devices (id, name, lane, public_key, created_at) VALUES (?, 'pc', ?, 'k', ?)", [`d-${s}`, lane, at]],
    tasks: ["INSERT INTO tasks (id, source, source_id, lane, kind, title, status, important, created_at, updated_at) VALUES (?, 'manual', ?, ?, 'personal', 't', 'open', 0, ?, ?)", [`t-${s}`, `t-${s}`, lane, at, at]],
    usage_state: ["INSERT INTO usage_state (lane, state, set_at, set_by) VALUES (?, 'ok', ?, 'x')", [lane, at]],
    blocks: ["INSERT INTO blocks (id, start_at, end_at, title, lane) VALUES (?, ?, ?, 'b', ?)", [`b-${s}`, at, at, lane]],
    proposals: ["INSERT INTO proposals (id, kind, title, state, created_at, created_by, lane) VALUES (?, 'add', 'p', 'pending', ?, 'person:x', ?)", [`p-${s}`, at, lane]],
    jobs: ["INSERT INTO jobs (id, lane, repo, path, title, prompt, idempotency_key, state, created_at, updated_at, flow) VALUES (?, ?, 'o/r', '.', 'j', 'p', ?, 'building', ?, ?, 'v3')", [`j-${s}`, lane, `k-${s}`, at, at]],
    consoles: ["INSERT INTO consoles (lane) VALUES (?)", [lane]],
    console_messages: ["INSERT INTO console_messages (lane, role, kind, body, created_at) VALUES (?, 'owner', 'text', '{}', ?)", [lane, at]],
    device_usage: ["INSERT INTO device_usage (device_id, lane, windows, source, observed_at, updated_at) VALUES (?, ?, '{}', 'stream', ?, ?)", [`d-${s}`, lane, at, at]],
    agent_runs: ["INSERT INTO agent_runs (device_id, lane, run_key, role, started_at, updated_at) VALUES (?, ?, ?, 'builder', ?, ?)", [`d-${s}`, lane, `r-${s}`, at, at]],
    job_prs: ["INSERT INTO job_prs (url, job_id, repo, lane, opened_at, state) VALUES (?, ?, 'o/r', ?, ?, 'open')", [`https://github.com/o/r/pull/${s}`, `j-${s}`, lane, at]],
    console_archives: ["INSERT INTO console_archives (id, lane, session_id, reason, from_seq, to_seq, created_at) VALUES (?, ?, 's', 'idle', 1, 2, ?)", [`a-${s}`, lane, at]],
    projects: ["INSERT INTO projects (id, lane, title, proposal, repos, idempotency_key, created_by, created_at, updated_at) VALUES (?, ?, 'p', 'p', '[\"o/r\"]', ?, 'person:x', ?, ?)", [`pr-${s}`, lane, `pk-${s}`, at, at]],
  };
  const [sql, args] = q[table];
  return db.prepare(sql).bind(...args);
}

const childInserts = (s: string) => [
  db.prepare("INSERT INTO heartbeats (device_id, at, running_jobs) VALUES (?, ?, '[]')").bind(`d-${s}`, at),
  db.prepare("INSERT INTO commands (id, kind, device_id, state, created_at, created_by) VALUES (?, 'update', ?, 'pending', ?, 'person:x')").bind(`c-${s}`, `d-${s}`, at),
  db.prepare("INSERT INTO device_updates (device_id, received_at, result) VALUES (?, ?, 'ok')").bind(`d-${s}`, at),
  db.prepare("INSERT INTO progress (task_id, at, answer, actor) VALUES (?, ?, 'done', 'person:x')").bind(`t-${s}`, at),
  db.prepare("INSERT INTO notifications (id, kind, dedupe_key, title, body, state, created_at) VALUES (?, 'summary', ?, 't', 'b', 'sent', ?)").bind(`n-${s}`, `n-${s}`, at),
  db.prepare("INSERT INTO notification_items (notification_id, task_id, title) VALUES (?, ?, 't')").bind(`n-${s}`, `t-${s}`),
  db.prepare("INSERT INTO questions (id, job_id, text, asked_at) VALUES (?, ?, 'q', ?)").bind(`q-${s}`, `j-${s}`, at),
  db.prepare("INSERT INTO job_progress (id, job_id, at, actor, text) VALUES (?, ?, ?, 'x', 'p')").bind(`jp-${s}`, `j-${s}`, at),
  db.prepare("INSERT INTO job_flags (id, job_id, kind, reason, set_by, set_at) VALUES (?, ?, 'devops', 'r', 'x', ?)").bind(`f-${s}`, `j-${s}`, at),
  db.prepare("INSERT INTO project_sections (id, project_id, key, position, title, summary, repo, created_at, updated_at) VALUES (?, ?, 'k', 0, 't', 's', 'o/r', ?, ?)").bind(`ps-${s}`, `pr-${s}`, at, at),
  db.prepare("INSERT INTO project_changes (project_id, kind, text, actor, created_at) VALUES (?, 'note', 't', 'x', ?)").bind(`pr-${s}`, at),
];

const rows = async (t: string) => (await db.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all()).results;
const names = async (type: string) =>
  (await db.prepare("SELECT name FROM sqlite_master WHERE type = ? AND name NOT LIKE 'sqlite_%' ORDER BY name").bind(type).all<{ name: string }>()).results.map((r) => r.name);
// The DDL text with comments and layout removed, so a rebuilt table compares equal to the original one.
const norm = (sql: string) => sql.replace(/--[^\n]*/g, "").replace(/"/g, "").replace(/\s+/g, " ").replace(/\s*([(),])\s*/g, "$1").trim();
const schema = async () =>
  Object.fromEntries((await db.prepare("SELECT name, sql FROM sqlite_master WHERE sql IS NOT NULL AND name != 'd1_migrations'").all<{ name: string; sql: string }>()).results
    .map((r) => [r.name, norm(r.sql)]));
const seqs = async () => (await db.prepare("SELECT name, seq FROM sqlite_sequence WHERE name != 'd1_migrations' ORDER BY name").all()).results;

describe("migration 0024 (hub lane)", () => {
  it("keeps every row, index, trigger and FK, widens only the lane CHECKs and seeds the hub console", async () => {
    expect(all.map((m) => m.name)).toContain("0024_hub_lane.sql");
    await applyD1Migrations(db, before);
    await db.batch(LANE_TABLES.filter((t) => t !== "consoles").flatMap((t) =>
      [laneInsert(t, "1", "personal"), ...(t === "usage_state" ? [] : [laneInsert(t, "2", "work")])]));
    await db.batch([...childInserts("1"), ...childInserts("2")]);
    // A deleted top row: its AUTOINCREMENT seq must not be reused after the rebuild.
    await db.prepare("INSERT INTO console_messages (seq, lane, role, kind, body, created_at) VALUES (900, 'work', 'owner', 'text', '{}', ?)").bind(at).run();
    await db.prepare("DELETE FROM console_messages WHERE seq = 900").run();

    const tables = [...LANE_TABLES, ...CHILD_TABLES];
    const rowsBefore = Object.fromEntries(await Promise.all(tables.map(async (t) => [t, await rows(t)])));
    for (const t of tables) expect(rowsBefore[t].length, t).toBeGreaterThan(0);
    const indexesBefore = await names("index");
    const triggersBefore = await names("trigger");
    const schemaBefore = await schema();
    const seqBefore = await seqs();

    await applyD1Migrations(db, all.filter((m) => m.name < "0025"));

    for (const t of tables) {
      const after = await rows(t);
      expect(after.filter((r) => !(t === "consoles" && r.lane === "hub")), t).toEqual(rowsBefore[t]);
    }
    expect((await db.prepare("PRAGMA foreign_key_check").all()).results).toEqual([]);
    expect(await names("index")).toEqual(indexesBefore);
    expect(await names("trigger")).toEqual(triggersBefore);
    expect(await seqs()).toEqual(seqBefore);
    const widened = Object.fromEntries(Object.entries(schemaBefore).map(([k, v]) =>
      [k, v.replaceAll("lane IN('personal','work')", "lane IN('personal','work','hub')")]));
    expect(await schema()).toEqual(widened);
    expect(Object.values(widened).join("\n").match(/'hub'/g)).toHaveLength(13);

    expect(await db.prepare("SELECT lane, state FROM consoles WHERE lane = 'hub'").first()).toEqual({ lane: "hub", state: "idle" });
    await db.batch(LANE_TABLES.filter((t) => t !== "consoles").map((t) => laneInsert(t, "3", "hub")));
    for (const t of LANE_TABLES.filter((t) => t !== "consoles")) {
      expect((await db.prepare(`SELECT count(*) AS n FROM ${t} WHERE lane = 'hub'`).first<{ n: number }>())?.n, t).toBe(1);
      await expect(laneInsert(t, "4", "other").run(), t).rejects.toThrow(/CHECK/);
    }
    await expect(laneInsert("consoles", "4", "other").run()).rejects.toThrow(/CHECK/);
    const seq = await db.prepare("SELECT max(seq) AS s FROM console_messages").first<{ s: number }>();
    expect(seq?.s).toBeGreaterThan(900);
  });
});
