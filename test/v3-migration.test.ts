import { applyD1Migrations, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";

// Migration 0004 runs on a second, empty database (MIG_DB): first 0001-0003, then rows like the live data, then 0004.
const all = env.TEST_MIGRATIONS;
const before = all.filter((m) => m.name < "0004");
const db = env.MIG_DB;

const V1_STATES = ["ready", "claimed", "questions", "running", "review", "done", "failed", "dead"];
const V3_STATES = ["draft", "qualifying", "needs_answers", "awaiting_approval", "approved", "building", "review", "done", "failed", "dead"];

async function migrated() {
  await applyD1Migrations(db, all);
}

function insertJob(id: string, state: string, extra: { lease?: string | null; attempts?: number; claimed_by?: string | null; pr_url?: string | null; note?: string | null } = {}) {
  return db.prepare(
    `INSERT INTO jobs (id, lane, repo, path, title, prompt, idempotency_key, state, lease_expires_at, attempts, pr_url, note, claimed_by, created_at, updated_at)
     VALUES (?, 'personal', 'o/r', '.', ?, 'do it', ?, ?, ?, ?, ?, ?, ?, '2026-11-24T10:00:00.000Z', '2026-11-24T11:00:00.000Z')`,
  ).bind(id, `t-${id}`, `k-${id}`, state, extra.lease ?? null, extra.attempts ?? 0, extra.pr_url ?? null, extra.note ?? null, extra.claimed_by ?? null);
}

describe("migration 0004 (jobs v3)", () => {
  it("AC-2.1 keeps every v1 job and question unchanged, flow v1, audience owner", async () => {
    expect(all.map((m) => m.name)).toContain("0004_jobs_v3.sql");
    await applyD1Migrations(db, before);
    const tag = crypto.randomUUID().slice(0, 8);
    const ids = V1_STATES.map((s) => `${tag}-${s}`);
    await db.batch(V1_STATES.map((s, i) => insertJob(ids[i], s, {
      lease: ["claimed", "questions", "running"].includes(s) ? "2026-11-24T11:10:00.000Z" : null,
      attempts: i % 3, claimed_by: s === "ready" ? null : "dev-1", pr_url: s === "review" ? "https://github.com/o/r/pull/1" : null, note: `note ${s}`,
    })));
    await db.batch([
      db.prepare("INSERT INTO questions (id, job_id, text, answer, asked_at, answered_at) VALUES (?, ?, 'open?', NULL, '2026-11-24T10:30:00.000Z', NULL)").bind(`${tag}-q1`, `${tag}-questions`),
      db.prepare("INSERT INTO questions (id, job_id, text, answer, asked_at, answered_at) VALUES (?, ?, 'done?', 'yes', '2026-11-24T10:20:00.000Z', '2026-11-24T10:25:00.000Z')").bind(`${tag}-q2`, `${tag}-running`),
    ]);
    const jobsBefore = (await db.prepare("SELECT id, lane, repo, path, title, prompt, idempotency_key, state, lease_expires_at, attempts, pr_url, note, claimed_by, created_at, updated_at FROM jobs WHERE id LIKE ? ORDER BY id").bind(`${tag}-%`).all()).results;
    const qBefore = (await db.prepare("SELECT id, job_id, text, answer, asked_at, answered_at FROM questions WHERE id LIKE ? ORDER BY id").bind(`${tag}-%`).all()).results;

    await migrated();

    const jobsAfter = (await db.prepare("SELECT id, lane, repo, path, title, prompt, idempotency_key, state, lease_expires_at, attempts, pr_url, note, claimed_by, created_at, updated_at FROM jobs WHERE id LIKE ? ORDER BY id").bind(`${tag}-%`).all()).results;
    expect(jobsAfter).toEqual(jobsBefore);
    expect(jobsAfter).toHaveLength(V1_STATES.length);
    const flows = (await db.prepare("SELECT DISTINCT flow FROM jobs WHERE id LIKE ?").bind(`${tag}-%`).all<{ flow: string }>()).results;
    expect(flows).toEqual([{ flow: "v1" }]);
    const qAfter = (await db.prepare("SELECT id, job_id, text, answer, asked_at, answered_at FROM questions WHERE id LIKE ? ORDER BY id").bind(`${tag}-%`).all()).results;
    expect(qAfter).toEqual(qBefore);
    const aud = (await db.prepare("SELECT DISTINCT audience, answered_by FROM questions WHERE id LIKE ?").bind(`${tag}-%`).all()).results;
    expect(aud).toEqual([{ audience: "owner", answered_by: null }]);
  });

  it("AC-2.2 accepts every v3 state and rejects an unknown state or tier", async () => {
    await migrated();
    const tag = crypto.randomUUID().slice(0, 8);
    await db.batch(V3_STATES.map((s) => insertJob(`${tag}-${s}`, s)));
    const n = await db.prepare("SELECT count(*) AS n FROM jobs WHERE id LIKE ?").bind(`${tag}-%`).first<{ n: number }>();
    expect(n?.n).toBe(V3_STATES.length);
    await expect(insertJob(`${tag}-bad`, "pondering").run()).rejects.toThrow(/CHECK/);
    await expect(db.prepare("UPDATE jobs SET tier = 'haiku' WHERE id = ?").bind(`${tag}-draft`).run()).rejects.toThrow(/CHECK/);
    await db.prepare("UPDATE jobs SET flow = 'v3', tier = 'sonnet' WHERE id = ?").bind(`${tag}-draft`).run();
    await expect(db.prepare("UPDATE jobs SET flow = 'v9' WHERE id = ?").bind(`${tag}-draft`).run()).rejects.toThrow(/CHECK/);
  });

  it("AC-2.3 stores flags and progress, keeps the jobs indexes and the questions foreign key", async () => {
    await migrated();
    const tag = crypto.randomUUID().slice(0, 8);
    const job = `${tag}-job`;
    await insertJob(job, "building").run();
    await db.prepare("INSERT INTO job_flags (id, job_id, kind, reason, set_by, set_at) VALUES (?, ?, 'stalled', 'quiet', 'device:w', '2026-11-25T10:00:00.000Z')").bind(`${tag}-f`, job).run();
    await db.prepare("INSERT INTO job_progress (id, job_id, at, actor, text, issue_url, pr_url, step, of) VALUES (?, ?, '2026-11-25T10:00:00.000Z', 'device:b', 'step one', NULL, NULL, 1, 3)").bind(`${tag}-p`, job).run();
    expect((await db.prepare("SELECT kind, cleared_at FROM job_flags WHERE job_id = ?").bind(job).first())).toEqual({ kind: "stalled", cleared_at: null });
    expect((await db.prepare("SELECT text, step, of FROM job_progress WHERE job_id = ?").bind(job).first())).toEqual({ text: "step one", step: 1, of: 3 });
    await expect(db.prepare("INSERT INTO job_flags (id, job_id, kind, reason, set_by, set_at) VALUES (?, ?, 'bored', 'x', 'hub', 'now')").bind(`${tag}-f2`, job).run()).rejects.toThrow(/CHECK/);
    // At most one active flag per kind.
    await expect(db.prepare("INSERT INTO job_flags (id, job_id, kind, reason, set_by, set_at) VALUES (?, ?, 'stalled', 'again', 'hub', 'now')").bind(`${tag}-f3`, job).run()).rejects.toThrow(/UNIQUE/);
    const idx = (await db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'jobs' ORDER BY name").all<{ name: string }>()).results.map((r) => r.name);
    expect(idx).toEqual(expect.arrayContaining(["jobs_idempotency_key", "jobs_lane_state_created", "jobs_repo_path_state"]));
    await expect(insertJob(`${tag}-dup`, "ready").run().then(() => db.prepare("UPDATE jobs SET idempotency_key = ? WHERE id = ?").bind(`k-${job}`, `${tag}-dup`).run())).rejects.toThrow(/UNIQUE/);
    await expect(db.prepare("INSERT INTO questions (id, job_id, text, asked_at) VALUES (?, 'no-such-job', 'x', 'now')").bind(`${tag}-q`).run()).rejects.toThrow(/FOREIGN KEY/);
  });
});
