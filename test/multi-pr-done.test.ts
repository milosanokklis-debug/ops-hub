import { describe, expect, it } from "vitest";
import { deviceCall, makeDevice } from "./helpers";
import { buildingJob, jobRow, prEvent, prRow, prUrl, review } from "./multi-pr-helpers";

describe("the merged-PR webhook ends a job only when all its PRs are settled", () => {
  it("replays 79d05d29: the first merge keeps the job in review with its holder, the last one ends it", async () => {
    const d = await makeDevice("work");
    const id = await buildingJob(d);
    const [a, b] = [prUrl("o/planner"), prUrl()];
    await review(d, id, a, b);
    await prEvent(a, "closed", true);
    expect(await prRow(a)).toMatchObject({ state: "merged" });
    expect(await jobRow(id)).toMatchObject({ state: "review", claimed_by: d.id, closed_at: null });
    await prEvent(b, "closed", true);
    expect(await jobRow(id)).toMatchObject({ state: "done", closed_at: expect.any(String) });
  });

  it("ends the job when pr_url is the last to merge", async () => {
    const d = await makeDevice("work");
    const id = await buildingJob(d);
    const [a, b] = [prUrl(), prUrl()];
    await review(d, id, a, b);
    await prEvent(b, "closed", true);
    expect((await jobRow(id)).state).toBe("review");
    await prEvent(a, "closed", true);
    expect((await jobRow(id)).state).toBe("done");
  });

  it("a later, shorter pr_urls list does not hide an open PR", async () => {
    const d = await makeDevice("work");
    const id = await buildingJob(d);
    const [a, b] = [prUrl(), prUrl()];
    await review(d, id, a, b);
    await deviceCall(d, "POST", `/queue/${id}/report`, { note: "one", pr_urls: [a] });
    await prEvent(a, "closed", true);
    expect((await jobRow(id)).state).toBe("review");
  });

  it("a PR closed without a merge is not settled", async () => {
    const d = await makeDevice("work");
    const id = await buildingJob(d);
    const [a, b] = [prUrl(), prUrl()];
    await review(d, id, a, b);
    await prEvent(b, "closed");
    await prEvent(a, "closed", true);
    expect((await jobRow(id)).state).toBe("review");
  });

  it("a building job with related repos waits for its Builder: a PR may not be reported yet", async () => {
    const d = await makeDevice("work");
    const id = await buildingJob(d, { related_repos: '["o/side"]' });
    const a = prUrl();
    await deviceCall(d, "POST", `/queue/${id}/progress`, { text: "PR open", pr_url: a });
    await prEvent(a, "closed", true);
    expect(await jobRow(id)).toMatchObject({ state: "building", claimed_by: d.id });
  });

  it("a single-PR job is done when it merges, in review and in building", async () => {
    const d = await makeDevice("work");
    const reviewed = await buildingJob(d);
    const a = prUrl();
    await review(d, reviewed, a);
    await prEvent(a, "closed", true);
    expect((await jobRow(reviewed)).state).toBe("done");
    const built = await buildingJob(d);
    const b = prUrl();
    await deviceCall(d, "POST", `/queue/${built}/progress`, { text: "PR open", pr_url: b });
    await prEvent(b, "closed", true);
    expect((await jobRow(built)).state).toBe("done");
  });

  it("a v1 job is done when its pr_url merges, whatever it reported before", async () => {
    const d = await makeDevice("work");
    const id = await buildingJob(d, { flow: "v1", state: "running" });
    const [a, b] = [prUrl(), prUrl()];
    for (const pr_url of [a, b]) await deviceCall(d, "POST", `/queue/${id}/report`, { note: "PR", pr_url });
    await prEvent(a, "closed", true);
    expect((await jobRow(id)).state).toBe("running");
    await prEvent(b, "closed", true);
    expect((await jobRow(id)).state).toBe("done");
  });
});
