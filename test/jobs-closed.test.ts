import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { deviceCall, makeDevice, personCall } from "./helpers";

type Closed = { id: string; lane: string; state: string; closed_at: string | null };
type Page = { jobs: Closed[]; next_cursor: string | null };

const T = (day: number) => `2026-05-${String(day).padStart(2, "0")}T10:00:00.000Z`;
async function job(id: string, closedAt: string | null, over: Record<string, unknown> = {}): Promise<void> {
  const row: Record<string, unknown> = {
    id, lane: "personal", repo: "o/closed", path: ".", title: `t ${id}`, prompt: "p", idempotency_key: id, state: "done", attempts: 0,
    created_at: "2026-04-01T00:00:00.000Z", updated_at: "2026-06-30T00:00:00.000Z", flow: "v3", closed_at: closedAt, ...over,
  };
  const keys = Object.keys(row);
  await env.DB.prepare(`INSERT INTO jobs (${keys.join(", ")}) VALUES (${keys.map(() => "?").join(", ")})`).bind(...Object.values(row)).run();
}
const read = async (q: string) => {
  const r = await personCall("GET", `/jobs/closed?${q}`);
  expect(r.status, q).toBe(200);
  return (await r.json()) as Page;
};
async function pages(q: string): Promise<string[]> {
  const ids: string[] = [];
  let cursor: string | null = null;
  do {
    const p: Page = await read(`${q}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
    ids.push(...p.jobs.map((j) => j.id));
    cursor = p.next_cursor;
  } while (cursor);
  return ids;
}

beforeAll(async () => {
  await job("a", T(1));
  await job("b", T(3));
  await job("c", T(3));
  await job("d", T(3));
  await job("e", T(5), {
    related_repos: '["o/side"]', pr_url: "https://github.com/o/closed/pull/1", pr_urls: '["https://github.com/o/closed/pull/1"]',
    project_id: "p1", project_role: "section", auditor: "seo", agent: "ops-builder",
  });
  await job("n1", null);
  await job("n2", null);
  await job("n3", null);
  await job("x", T(4), { state: "failed", note: "cancelled: no" });
  await job("dead", null, { state: "dead" });
  await job("failed", null, { state: "failed", note: "broke" });
  await job("open", null, { state: "building" });
  await job("w", T(4), { lane: "work", repo: "" });
});

describe("GET /jobs/closed", () => {
  it("pages through one lane's done jobs once each, newest first, undated last", async () => {
    for (const limit of [1, 2, 3, 200]) expect(await pages(`lane=personal&limit=${limit}`), `limit ${limit}`).toEqual(["e", "d", "c", "b", "a", "n3", "n2", "n1"]);
    expect(await pages("lane=work")).toEqual(["w"]);
  });

  it("cancelled=1 adds cancelled jobs, never failed or dead ones", async () => {
    expect(await pages("lane=personal&cancelled=1&limit=2")).toEqual(["e", "x", "d", "c", "b", "a", "n3", "n2", "n1"]);
    expect((await read("lane=personal&cancelled=1")).jobs[1]).toMatchObject({ id: "x", state: "cancelled", closed_at: T(4) });
  });

  it("since keeps jobs closed at or after it and leaves undated ones out", async () => {
    expect(await pages(`lane=personal&limit=2&since=${T(3)}`)).toEqual(["e", "d", "c", "b"]);
  });

  it("each job carries exactly the documented fields", async () => {
    expect((await read("lane=personal&limit=1")).jobs[0]).toEqual({
      id: "e", lane: "personal", repo: "o/closed", related_repos: ["o/side"], title: "t e", state: "done",
      pr_url: "https://github.com/o/closed/pull/1", pr_urls: ["https://github.com/o/closed/pull/1"], project_id: "p1", project_role: "section",
      auditor: "seo", agent: "ops-builder", created_at: "2026-04-01T00:00:00.000Z", closed_at: T(5),
    });
    expect((await read("lane=personal&limit=2")).jobs[1]).toMatchObject({ related_repos: [], pr_urls: [], pr_url: null });
  });

  it("a job without a repo reads null, as in GET /jobs", async () => {
    expect((await read("lane=work")).jobs[0]).toMatchObject({ id: "w", repo: null });
  });

  it("a device reads its own lane without naming it, and no other", async () => {
    const w = await makeDevice("work");
    const r = await deviceCall(w, "GET", "/jobs/closed");
    expect(((await r.json()) as Page).jobs.map((j) => j.id)).toEqual(["w"]);
    expect((await deviceCall(w, "GET", "/jobs/closed?lane=personal")).status).toBe(403);
  });

  describe("group: one project's, or one repo's, jobs", () => {
    beforeAll(async () => {
      const p = { lane: "hub", project_id: "gp1" };
      await job("g-a", T(1), p);
      await job("g-b", T(2), { ...p, state: "failed", note: "broke" });
      await job("g-c", T(2), { ...p, state: "dead", repo: "" });
      await job("g-d", T(4), { ...p, state: "failed", note: "cancelled: no" });
      await job("g-e", null, { ...p, state: "dead" });
      await job("g-f", null, { ...p, state: "building" });
      await job("g-repo", T(3), { lane: "hub" });
      await job("g-repo-dead", T(4), { lane: "hub", state: "dead" });
      await job("g-none", T(3), { lane: "hub", repo: "" });
      await job("g-other-project", T(3), { lane: "hub", project_id: "gp2" });
      await job("g-other-lane", T(3), { lane: "work", project_id: "gp1" });
    });

    it("failed=1 lists the group's done, failed and dead jobs once each across pages, newest first, undated last", async () => {
      for (const limit of [1, 2, 3, 200]) expect(await pages(`lane=hub&group=gp1&failed=1&limit=${limit}`), `limit ${limit}`).toEqual(["g-c", "g-b", "g-a", "g-e"]);
      expect((await read("lane=hub&group=gp1&failed=1")).jobs.map((j) => [j.state, j.closed_at])).toEqual([["dead", T(2)], ["failed", T(2)], ["done", T(1)], ["dead", null]]);
    });

    it("without failed=1 it lists done jobs; cancelled=1 and since work as for a whole lane", async () => {
      expect(await pages("lane=hub&group=gp1")).toEqual(["g-a"]);
      expect(await pages("lane=hub&group=gp1&cancelled=1")).toEqual(["g-d", "g-a"]);
      expect(await pages(`lane=hub&group=gp1&cancelled=1&failed=1&since=${T(2)}&limit=1`)).toEqual(["g-d", "g-c", "g-b"]);
    });

    it("a repo means its jobs outside a project, none means jobs with neither", async () => {
      expect(await pages("lane=hub&group=o/closed&failed=1")).toEqual(["g-repo-dead", "g-repo"]);
      expect(await pages("lane=hub&group=none&failed=1")).toEqual(["g-none"]);
      expect(await pages("lane=hub&group=nobody&failed=1")).toEqual([]);
    });

    it("refuses failed without group, and bad values", async () => {
      for (const q of ["failed=1", "group=gp1&failed=0", "group=", `group=${"g".repeat(201)}`])
        expect((await personCall("GET", `/jobs/closed?lane=hub&${q}`)).status, q).toBe(422);
    });
  });

  it("refuses a missing lane, unknown params and bad values", async () => {
    for (const q of ["", "?lane=nope", "?lane=personal&state=done", "?lane=personal&limit=0", "?lane=personal&limit=201", "?lane=personal&cancelled=0", "?lane=personal&since=yesterday", "?lane=personal&cursor=!!!"])
      expect((await personCall("GET", `/jobs/closed${q}`)).status, q).toBe(422);
  });
});
