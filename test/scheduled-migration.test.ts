import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";

const db = env.DB;
const cols = async (t: string) => (await db.prepare(`SELECT name FROM pragma_table_info('${t}')`).all<{ name: string }>()).results.map((r) => r.name);

describe("migration 0038 (scheduled jobs)", () => {
  it("adds the five schedule columns to jobs", async () => {
    expect(await cols("jobs")).toEqual(expect.arrayContaining(["start_at", "after_job_id", "after_delay_min", "released_at", "trigger_failed_at"]));
  });

  it("adds project_schedules with a due index on next_run_at", async () => {
    expect(await cols("project_schedules")).toEqual(["id", "project_id", "cadence", "at_hhmm", "weekday", "title", "prompt", "next_run_at", "ended_at", "created_by", "created_at", "updated_at", "priority", "priority_by_owner"]);
    const idx = (await db.prepare("SELECT name, partial FROM pragma_index_list('project_schedules')").all<{ name: string; partial: number }>()).results;
    const on = async (name: string) => (await db.prepare(`SELECT name FROM pragma_index_info('${name}')`).all<{ name: string }>()).results.map((r) => r.name);
    const partial = await Promise.all(idx.filter((i) => i.partial).map((i) => on(i.name)));
    expect(partial).toContainEqual(["next_run_at"]);
  });
});
