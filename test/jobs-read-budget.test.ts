import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { countingDb } from "../src/d1-budget";
import worker from "../src/index";
import { personReq } from "./helpers";

const JOBS = 50;
const PER_JOB = 300;

/** GET /v1<path> against a counting DB: the JSON body and every row D1 read for it. */
async function measured(path: string): Promise<{ rows: number; body: unknown }> {
  const { db, counter } = countingDb(env.DB);
  const ctx = createExecutionContext();
  const res = await worker.fetch(await personReq("GET", path), { ...env, DB: db }, ctx);
  await waitOnExecutionContext(ctx);
  expect(res.status).toBe(200);
  return { rows: counter.rows_read, body: await res.json() };
}

const series = (n: number) => `WITH RECURSIVE s(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM s WHERE i < ${n})`;

describe("D1 row budget of the hot list reads", () => {
  beforeAll(async () => {
    await env.DB.batch([
      env.DB.prepare(`${series(JOBS)} INSERT INTO jobs (id, lane, repo, path, title, prompt, idempotency_key, state, created_at, updated_at, flow, handoff)
        SELECT 'rb-' || i, 'work', 'o/rb', '.', 'Job ' || i, 'p', 'rb-idem-' || i, 'building',
          strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-' || i || ' minutes'), strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 'v3', '# h' FROM s`),
      env.DB.prepare(`${series(JOBS * PER_JOB)} INSERT INTO job_progress (id, job_id, at, actor, text)
        SELECT 'rbp-' || i, 'rb-' || (1 + (i - 1) % ${JOBS}), strftime('%Y-%m-%dT%H:%M:%fZ', 1700000000 + i, 'unixepoch'), 'builder', 'entry ' || ((i - 1) / ${JOBS} + 1) FROM s`),
    ]);
  });

  it("GET /jobs without progress_since lists each job's latest 20 entries, oldest first, and reads a bounded number of rows", async () => {
    const { rows, body } = await measured("/jobs");
    const jobs = (body as { id: string; progress: { text: string }[]; progress_truncated?: boolean }[]).filter((j) => j.id.startsWith("rb-"));
    expect(jobs).toHaveLength(JOBS);
    for (const j of jobs) {
      expect(j.progress.map((p) => p.text)).toEqual(Array.from({ length: 20 }, (_, k) => `entry ${PER_JOB - 19 + k}`));
      expect(j.progress_truncated).toBe(true);
    }
    expect(rows).toBeLessThanOrEqual(JOBS * 25 + 500);
  });
});
