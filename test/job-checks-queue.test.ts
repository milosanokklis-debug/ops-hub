import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { checksLoop, queueFinish } from "../src/loops/checks";
import { countRows } from "./helpers";

const DAY = 86_400_000;
const NOW = Date.now();
const ago = (ms: number) => new Date(NOW - ms).toISOString();

/** A finished v3 job with a stored handoff, closed `ms` ago. */
async function job(id: string, ms: number, over: Record<string, unknown> = {}): Promise<string> {
  const row = {
    id, lane: "hub", repo: "o/r", path: ".", title: id, prompt: "p", idempotency_key: id, state: "done", created_at: ago(ms), updated_at: ago(ms),
    closed_at: ago(ms), flow: "v3", handoff: "# handoff", ...over,
  };
  const keys = Object.keys(row);
  await env.DB.prepare(`INSERT INTO jobs (${keys.join(", ")}) VALUES (${keys.map(() => "?").join(", ")})`).bind(...Object.values(row)).run();
  return id;
}

const checksOf = async (id: string) =>
  (await env.DB.prepare("SELECT round, trigger, state, outcome FROM job_checks WHERE job_id = ? ORDER BY round").bind(id).all()).results;
const settle = (id: string, outcome: string) =>
  env.DB.prepare("UPDATE job_checks SET state = 'settled', outcome = ?, settled_at = ? WHERE job_id = ? AND state != 'settled'").bind(outcome, ago(0), id).run();
async function fix(original: string, fixJob: string, created = 1): Promise<void> {
  const c = await env.DB.prepare("SELECT id FROM job_checks WHERE job_id = ? ORDER BY round DESC LIMIT 1").bind(original).first<string>("id");
  await env.DB.prepare("INSERT INTO check_fixes (id, check_id, job_id, fix_job_id, fingerprint, created, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .bind(crypto.randomUUID(), c, original, fixJob, fixJob, created, ago(0)).run();
}

/** The hub as it was deployed 1 hour ago, with no queue yet. */
beforeEach(async () => {
  await env.DB.batch([
    ...["job_checks", "check_fixes", "owner_todos", "jobs", "notifications"].map((t) => env.DB.prepare(`DELETE FROM ${t}`)),
    env.DB.prepare("DELETE FROM kv WHERE key = 'checks_cursor'"),
    env.DB.prepare("UPDATE kv SET value = ? WHERE key = 'checks_from'").bind(ago(3_600_000)),
  ]);
});

describe("the Taskmaster's queue (loop:checks)", () => {
  it("queues a done job once, no fix, auditor, plan, notice, cancelled or handoff-less job, and at most 20 backlog jobs", async () => {
    await job("orig", 40 * DAY);
    await job("new", 60_000);
    await job("fixjob", 60_000);
    await job("audit", 60_000, { auditor: "agent-audit" });
    await job("plan", 60_000, { project_role: "plan" });
    await job("notice", 60_000, { title: "update notices: agent@pc" });
    await job("cancelled", 60_000, { state: "failed", note: "cancelled" });
    await job("bare", 60_000, { handoff: null });
    await env.DB.prepare("INSERT INTO check_fixes (id, check_id, job_id, fix_job_id, fingerprint, created, created_at) VALUES ('f', 'c', 'orig', 'fixjob', 'x', 1, ?)").bind(ago(0)).run();
    for (let i = 0; i < 30; i++) await job(`old-${i}`, DAY + i * 60_000);
    await job("too-old", 8 * DAY);

    await checksLoop(env.DB, NOW);
    await checksLoop(env.DB, NOW + 300_000);

    expect(await checksOf("new")).toEqual([{ round: 1, trigger: "done", state: "waiting", outcome: null }]);
    for (const id of ["fixjob", "audit", "plan", "notice", "cancelled", "bare", "too-old"]) expect(await checksOf(id), id).toEqual([]);
    expect(await countRows("job_checks", "trigger = 'backlog'")).toBe(20);
    expect(await checksOf("old-0")).toHaveLength(1);
    expect(await checksOf("old-20")).toEqual([]);
  });

  it("queues a job that finishes after the last run, and again when it is finished again", async () => {
    await checksLoop(env.DB, NOW);
    await job("later", -60_000);
    await checksLoop(env.DB, NOW + 300_000);
    expect(await checksOf("later")).toHaveLength(1);
    await settle("later", "confirmed");
    await checksLoop(env.DB, NOW + 600_000);
    expect(await checksOf("later")).toHaveLength(1);
    await env.DB.prepare("UPDATE jobs SET closed_at = ? WHERE id = 'later'").bind(ago(-700_000)).run();
    await checksLoop(env.DB, NOW + 900_000);
    expect(await checksOf("later")).toMatchObject([{ round: 1 }, { round: 2, trigger: "done", state: "waiting" }]);
  });

  it("v3.116: queues no first check for a job of a managed project, also in the backlog and after a run; rechecks stay", async () => {
    for (const mode of ["managed", "classic"])
      await env.DB.prepare("INSERT OR REPLACE INTO projects (id, lane, title, proposal, drive, state, mode, goal, repos, idempotency_key, created_by, created_at, updated_at) VALUES (?1, 'hub', 'T', 'p', 'auto', 'active', ?1, 'g', '[]', ?1, 'person:x', ?2, ?2)")
        .bind(mode, ago(0)).run();
    for (const n of [1, 2, 3]) await job(`m${n}`, 60_000 * n, { project_id: "managed", project_role: "section" });
    await job("m-old", DAY, { project_id: "managed", project_role: "change" });
    await job("c1", 60_000, { project_id: "classic", project_role: "section" });
    await job("c-old", DAY, { project_id: "classic", project_role: "section" });
    await checksLoop(env.DB, NOW);
    await checksLoop(env.DB, NOW + 300_000);
    for (const id of ["m1", "m2", "m3", "m-old"]) expect(await checksOf(id), id).toEqual([]);
    expect(await checksOf("c1")).toMatchObject([{ trigger: "done" }]);
    expect(await checksOf("c-old")).toMatchObject([{ trigger: "backlog" }]);

    // The check at the project's end sits on m1; m1 finishes again while it runs, then its fix job ends.
    await env.DB.prepare("INSERT INTO job_checks (id, job_id, lane, round, trigger, state, outcome, queued_at, job_closed_at) VALUES ('end', 'm1', 'hub', 1, 'done', 'settled', 'problems', ?, 'before')").bind(ago(0)).run();
    await queueFinish(env.DB, "m1", ago(0)).run();
    expect(await checksOf("m1")).toHaveLength(1);
    await job("m-fix", 0, { project_id: "managed", project_role: "change" });
    await fix("m1", "m-fix");
    await checksLoop(env.DB, NOW + 600_000);
    expect(await checksOf("m1")).toMatchObject([{ round: 1 }, { round: 2, trigger: "fix_done", state: "waiting" }]);
  });

  it("requeues a job only when all its fix jobs have ended", async () => {
    await job("j", 60_000);
    await checksLoop(env.DB, NOW);
    await job("fix-a", 0, { state: "building", closed_at: null });
    await job("fix-b", 0);
    await fix("j", "fix-a");
    await fix("j", "fix-b");
    await settle("j", "problems");
    await checksLoop(env.DB, NOW + 300_000);
    expect(await checksOf("j")).toHaveLength(1);
    await env.DB.prepare("UPDATE jobs SET state = 'dead' WHERE id = 'fix-a'").run();
    await checksLoop(env.DB, NOW + 600_000);
    expect(await checksOf("j")).toMatchObject([{ round: 1 }, { round: 2, trigger: "fix_done", state: "waiting" }]);
    expect(await checksOf("fix-b")).toEqual([]);
  });

  it("checks an existing job that was only linked as a fix", async () => {
    await job("j", 60_000);
    await checksLoop(env.DB, NOW);
    await job("linked", 0);
    await fix("j", "linked", 0);
    await checksLoop(env.DB, NOW + 300_000);
    expect(await checksOf("linked")).toHaveLength(1);
  });

  it("frees an expired check once, then settles it as cannot_verify with one backlog summary", async () => {
    await job("old", DAY);
    await checksLoop(env.DB, NOW);
    const expire = (tries: number) =>
      env.DB.prepare("UPDATE job_checks SET state = 'checking', tries = ?, token_hash = 'h', claimed_at = ?, lease_expires_at = ? WHERE job_id = 'old'")
        .bind(tries, ago(1), ago(1)).run();
    await expire(1);
    await checksLoop(env.DB, NOW + 300_000);
    expect(await checksOf("old")).toMatchObject([{ state: "waiting", outcome: null }]);
    await expire(2);
    await checksLoop(env.DB, NOW + 600_000);
    expect(await checksOf("old")).toMatchObject([{ state: "settled", outcome: "cannot_verify" }]);
    expect(await countRows("notifications", "dedupe_key = 'checks-backlog:hub'")).toBe(1);
  });

  it("settles the waiting check of a cancelled job, also one a run gave back after the cancel, and sends the backlog summary", async () => {
    const cancel = (id: string, at: number) =>
      env.DB.prepare("UPDATE jobs SET state = 'failed', note = 'cancelled: not needed', closed_at = ? WHERE id = ?").bind(new Date(at).toISOString(), id).run();
    for (const id of ["waits", "runs"]) await job(id, DAY);
    await job("failed", DAY, { lane: "work" });
    await checksLoop(env.DB, NOW);
    await env.DB.prepare("UPDATE job_checks SET state = 'checking', tries = 1, token_hash = 'h', lease_expires_at = ? WHERE job_id = 'runs'").bind(ago(-5_400_000)).run();
    await cancel("waits", NOW + 60_000);
    await cancel("runs", NOW + 60_000);
    await env.DB.prepare("UPDATE jobs SET state = 'failed', note = 'the build broke', closed_at = ? WHERE id = 'failed'").bind(ago(-60_000)).run();
    await checksLoop(env.DB, NOW + 300_000);
    expect(await checksOf("waits")).toMatchObject([{ state: "settled", outcome: "cannot_verify" }]);
    expect(await checksOf("runs")).toMatchObject([{ state: "checking" }]);
    expect(await countRows("notifications", "dedupe_key = 'checks-backlog:hub'")).toBe(0);

    await checksLoop(env.DB, NOW + 5_350_000);
    await env.DB.prepare("UPDATE job_checks SET state = 'waiting', token_hash = NULL, lease_expires_at = NULL WHERE job_id = 'runs'").run();
    await checksLoop(env.DB, NOW + 5_650_000);
    expect(await checksOf("runs")).toMatchObject([{ state: "settled", outcome: "cannot_verify" }]);
    expect(await env.DB.prepare("SELECT reason FROM job_checks WHERE job_id = 'runs'").first("reason")).toBe("the job was cancelled");
    expect(await countRows("notifications", "dedupe_key = 'checks-backlog:hub'")).toBe(1);
    expect(await checksOf("failed")).toMatchObject([{ state: "waiting" }]);
  });

  it("queues a job that finished again during a run whose last try expired", async () => {
    await job("again", 60_000);
    await checksLoop(env.DB, NOW);
    await env.DB.prepare("UPDATE job_checks SET state = 'checking', tries = 2, token_hash = 'h', claimed_at = ?, lease_expires_at = ? WHERE job_id = 'again'").bind(ago(0), ago(-3_600_000)).run();
    await env.DB.prepare("UPDATE jobs SET closed_at = ? WHERE id = 'again'").bind(ago(-60_000)).run();
    await checksLoop(env.DB, NOW + 1_800_000);
    await checksLoop(env.DB, NOW + 3_600_000);
    expect(await checksOf("again")).toMatchObject([{ state: "settled", outcome: "cannot_verify" }, { round: 2, trigger: "done", state: "waiting" }]);
  });
});
