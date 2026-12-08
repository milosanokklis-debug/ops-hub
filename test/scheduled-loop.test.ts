import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { scheduledLoop } from "../src/loops/scheduled";
import { countRows } from "./helpers";

const db = env.DB;
const T = Date.parse("2026-12-07T20:00:00.000Z");
const iso = (ms: number) => new Date(ms).toISOString();
let n = 0;

/** A held hub-lane v3 draft with the given extra columns. */
async function held(cols: Record<string, unknown>): Promise<string> {
  const id = `sl-${++n}-${crypto.randomUUID().slice(0, 8)}`;
  const row: Record<string, unknown> = {
    id, lane: "hub", repo: "milosanokklis-debug/ops-hub", path: ".", title: "Later", prompt: "p", idempotency_key: id, state: "draft", attempts: 0,
    created_at: iso(T - 86_400_000), updated_at: iso(T - 86_400_000), flow: "v3", drive: "auto", created_by: "console:hub", ...cols,
  };
  const keys = Object.keys(row);
  await db.prepare(`INSERT INTO jobs (${keys.join(", ")}) VALUES (${keys.map(() => "?").join(", ")})`).bind(...keys.map((k) => row[k])).run();
  return id;
}
const job = (id: string) => db.prepare("SELECT state, released_at, trigger_failed_at FROM jobs WHERE id = ?").bind(id).first<{ state: string; released_at: string | null; trigger_failed_at: string | null }>();
const events = (id: string, type: string) => countRows("events", "subject_id = ? AND type = ?", id, type);

beforeEach(() => db.prepare("UPDATE jobs SET released_at = '2000-01-01T00:00:00.000Z' WHERE state = 'draft' AND released_at IS NULL").run());

describe("scheduled loop (step 3)", () => {
  it("releases a held job due a minute ago to qualifying exactly once, and leaves one not yet due", async () => {
    const due = await held({ start_at: iso(T - 60_000) });
    const later = await held({ start_at: iso(T + 10 * 60_000) });
    await scheduledLoop(db, T);
    await scheduledLoop(db, T + 5 * 60_000 - 1);
    expect(await job(due)).toMatchObject({ state: "qualifying", released_at: iso(T) });
    expect(await events(due, "job.submitted")).toBe(1);
    expect((await job(later))!.state).toBe("draft");
  });

  it("releases straight to approved when the handoff, agent, tier and mode are set", async () => {
    const id = await held({ start_at: iso(T - 60_000), handoff: "# H", agent: "ops-builder", tier: "sonnet", mode: "light" });
    await scheduledLoop(db, T);
    expect((await job(id))!.state).toBe("approved");
    expect(await events(id, "job.approved")).toBe(1);
  });

  it("releases an after-job once its trigger has been done for the delay", async () => {
    const trigger = await held({ released_at: iso(T), state: "done", updated_at: iso(T - 100 * 60_000) });
    const id = await held({ after_job_id: trigger, after_delay_min: 120 });
    await scheduledLoop(db, T);
    expect((await job(id))!.state).toBe("draft");
    await scheduledLoop(db, T + 20 * 60_000);
    expect((await job(id))!.state).toBe("qualifying");
  });

  it("holds the job and notifies the owner once when its trigger is cancelled", async () => {
    const trigger = await held({ released_at: iso(T), state: "failed", note: "cancelled" });
    const id = await held({ after_job_id: trigger, after_delay_min: 0 });
    await scheduledLoop(db, T);
    await scheduledLoop(db, T + 5 * 60_000);
    expect(await job(id)).toMatchObject({ state: "draft", released_at: null, trigger_failed_at: iso(T) });
    expect(await countRows("notifications", "dedupe_key LIKE ?", `%${id}%`)).toBe(1);
  });

  it("does not wait on a trigger that is still running", async () => {
    const trigger = await held({ released_at: iso(T), state: "building" });
    const id = await held({ after_job_id: trigger, after_delay_min: 0 });
    await scheduledLoop(db, T);
    expect(await job(id)).toMatchObject({ state: "draft", trigger_failed_at: null });
  });
});
