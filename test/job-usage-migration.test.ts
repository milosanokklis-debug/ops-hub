import { applyD1Migrations, env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";

// Migration 0083 runs on the second, empty database (MIG_DB): everything before it, projects with runs, then 0083.
const all = env.TEST_MIGRATIONS;
const db = env.MIG_DB;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const now = Date.now();
const ago = (ms: number) => new Date(now - ms).toISOString();

const project = (id: string) => db.prepare(
  `INSERT INTO projects (id, lane, kind, title, proposal, drive, state, mode, repos, idempotency_key, created_by, created_at, updated_at)
   VALUES (?1, 'work', 'coding', 't', 'p', 'auto', 'active', 'managed', '[]', ?1, 'seed', ?2, ?2)`).bind(id, ago(60 * DAY));
const job = (id: string, projectId: string | null) => db.prepare(
  `INSERT INTO jobs (id, lane, repo, path, title, prompt, idempotency_key, state, created_at, updated_at, flow, project_id, project_role, standing_board)
   VALUES (?1, 'work', 'o/r', '.', 'J', 'p', ?1, 'building', ?2, ?2, 'v3', ?3, ?4, ?5)`).bind(id, ago(60 * DAY), projectId, projectId && "change", projectId ? null : "general-work");
const claim = (id: string, ms: number) => db.prepare("INSERT INTO events (at, actor, type, subject_id, data) VALUES (?, 'x', 'job.claimed', ?, '{}')").bind(ago(ms), id);
const run = (key: string, jobId: string | null, ms: number, cost: number | null, role = "builder") => db.prepare(
  `INSERT INTO agent_runs (device_id, lane, run_key, role, job_id, started_at, ended_at, updated_at, cost_usd, input_tokens, duration_ms)
   VALUES ('d1', 'work', ?1, ?2, ?3, ?4, ?4, ?4, ?5, 10, 60000)`).bind(key, role, jobId, ago(ms), cost);

const kept = (id: string) => db.prepare("SELECT runs, runs_without_cost, cost_usd, input_tokens, output_tokens, builder_ms, incomplete FROM job_usage WHERE job_id = ?").bind(id).first();
const marked = (id: string) => db.prepare("SELECT usage_incomplete FROM projects WHERE id = ?").bind(id).first("usage_incomplete");

beforeAll(async () => {
  await applyD1Migrations(db, all.filter((m) => m.name < "0083"));
  await db.batch([
    db.prepare("INSERT INTO devices (id, name, lane, public_key, created_at) VALUES ('d1', 'pc', 'work', 'k', ?)").bind(ago(0)),
    ...["claimed", "daily", "new"].map(project),
    job("j-claimed", "claimed"), job("j-daily", "daily"), job("j-new", "new"), job("j-board", null), job("j-both", "claimed"),
    claim("j-claimed", 40 * DAY), claim("j-claimed", DAY), claim("j-new", 29 * DAY), claim("j-board", 40 * DAY), claim("j-both", 40 * DAY),
    db.prepare("INSERT INTO usage_daily (day, role, lane, project, runs) VALUES (?, 'scribe', 'work', 'daily', 1), (?, 'builder', 'work', 'new', 1)").bind(ago(40 * DAY).slice(0, 10), ago(28 * DAY).slice(0, 10)),
    run("near-1", "j-new", 30 * DAY - HOUR, 1.5), run("near-2", "j-new", 30 * DAY - HOUR, null, "qa"), run("live", "j-new", 30 * DAY - 3 * HOUR, 4),
    run("both", "j-both", 30 * DAY - HOUR, 2),
    run("console", null, 30 * DAY - HOUR, 1),
  ]);
  await applyD1Migrations(db, all);
});

describe("migration 0083 (kept usage per job)", () => {
  it("marks a project with a claim or a daily total from before the 30 days, not a newer one", async () => {
    expect([await marked("claimed"), await marked("daily"), await marked("new")]).toEqual([1, 1, 0]);
  });

  it("marks a job with an old claim, so the mark can move with it", async () => {
    const none = { runs: 0, runs_without_cost: 0, cost_usd: null, input_tokens: null, output_tokens: null, builder_ms: null, incomplete: 1 };
    expect(await kept("j-claimed")).toEqual(none);
    expect(await kept("j-board")).toEqual(none);
    expect(await kept("j-daily")).toBeNull();
  });

  it("a job with an old claim and runs that are still there keeps their numbers and the mark", async () => {
    expect(await kept("j-both")).toMatchObject({ runs: 1, cost_usd: 2, incomplete: 1 });
  });

  it("moves the runs that reach the cutoff within 2 hours into the kept table, once, and leaves the newer ones", async () => {
    expect(await kept("j-new")).toEqual({ runs: 2, runs_without_cost: 1, cost_usd: 1.5, input_tokens: 20, output_tokens: null, builder_ms: 60000, incomplete: 0 });
    expect((await db.prepare("SELECT run_key FROM agent_runs").all()).results).toEqual([{ run_key: "live" }]);
  });
});
