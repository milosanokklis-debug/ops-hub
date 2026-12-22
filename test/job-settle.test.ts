import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { deviceCall, makeDevice } from "./helpers";
import { buildingJob, jobRow, prEvent, prRow, prUrl, review } from "./multi-pr-helpers";

const settle = (d: Awaited<ReturnType<typeof makeDevice>>, id: string, body: Record<string, unknown>) =>
  deviceCall(d, "POST", `/jobs/${id}/prs/settle`, body);

describe("settling a PR", () => {
  it("never touches a PR record of another lane", async () => {
    const home = await makeDevice("personal");
    const other = prUrl();
    await review(home, await buildingJob(home), other);
    const d = await makeDevice("work");
    const id = await buildingJob(d);
    await review(d, id, prUrl(), other);
    expect((await settle(d, id, { url: other, state: "dropped", reason: "x" })).status).toBe(404);
    expect(await prRow(other)).toMatchObject({ lane: "personal", state: "open", dropped_at: null });
  });

  it("ends a review job nobody holds with its last PR, and only then", async () => {
    const d = await makeDevice("work");
    const id = await buildingJob(d, { state: "review", claimed_by: null, lease_expires_at: null });
    const held = await buildingJob(d);
    const [a, b, c] = [prUrl(), prUrl(), prUrl()];
    await env.DB.prepare("UPDATE jobs SET pr_url = ?, pr_urls = ? WHERE id = ?").bind(a, JSON.stringify([a, b]), id).run();
    for (const url of [a, b]) {
      await env.DB.prepare("INSERT INTO job_prs (url, job_id, repo, lane, opened_at, state) VALUES (?, ?, 'o/main', 'work', '2026-12-22T00:00:00.000Z', 'open')").bind(url, id).run();
    }
    expect((await settle(d, id, { url: a, state: "merged" })).status).toBe(200);
    expect((await jobRow(id)).state).toBe("review");
    const r = await settle(d, id, { url: b, state: "dropped", reason: "not needed" });
    expect(await r.json()).toMatchObject({ state: "done" });
    const events = await env.DB.prepare("SELECT type FROM events WHERE subject_id = ? AND type = 'job.done'").bind(id).all();
    expect(events.results).toHaveLength(1);

    await review(d, held, c);
    await settle(d, held, { url: c, state: "dropped", reason: "not needed" });
    expect(await jobRow(held)).toMatchObject({ state: "review", claimed_by: d.id });
  });

  it("a cancelled job stays cancelled when one of its other PRs merges", async () => {
    const d = await makeDevice("work");
    const id = await buildingJob(d);
    const [a, b] = [prUrl(), prUrl()];
    await review(d, id, a, b);
    await settle(d, id, { url: a, state: "dropped", reason: "x" });
    await env.DB.prepare("UPDATE jobs SET state = 'failed' WHERE id = ?").bind(id).run();
    await prEvent(b, "closed", true);
    expect((await jobRow(id)).state).toBe("failed");
  });
});
