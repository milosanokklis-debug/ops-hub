import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { deviceCall, makeDevice, personCall, type TestDevice } from "./helpers";

let n = 0;
const body = (lane: string, repo: string) => ({ lane, repo, path: `src/l${++n}`, title: `List ${n}`, prompt: "Add", idempotency_key: `jl-${crypto.randomUUID()}`, flow: "v3" });
type Job = { id: string; repo: string };
type Summary = { id: string; repo: string; flags: string[]; open_questions: number };
type Page<T> = { jobs: T[]; next_cursor: string | null };
const uniq = () => `owner/jl-${crypto.randomUUID().slice(0, 8)}`;
const mk = async (d: TestDevice, repo: string) => (await (await deviceCall(d, "POST", "/jobs", body(d.lane, repo))).json()) as Job;
const get = async <T>(d: TestDevice, q: string) => (await (await deviceCall(d, "GET", `/jobs${q}`)).json()) as T;

describe("GET /jobs params", () => {
  it("bad fields, limit, cursor and unknown keys are 422 bad_body", async () => {
    const d = await makeDevice("personal");
    for (const q of ["fields=full", "limit=0", "limit=1001", "limit=abc", "limit=-1", "limit=1.5", "cursor=!!!", `cursor=${btoa(JSON.stringify([1, 2]))}`, "foo=1", "open=0", "open=yes"]) {
      const r = await deviceCall(d, "GET", `/jobs?${q}`);
      expect(r.status, q).toBe(422);
      expect(((await r.json()) as { error: string }).error).toBe("bad_body");
    }
  });

  it("fields=summary: exact keys, active flags, open questions, lane isolation, state filter", async () => {
    const d = await makeDevice("personal");
    const w = await makeDevice("work");
    const repo = uniq();
    await env.DB.prepare("UPDATE jobs SET state = 'done' WHERE state IN ('submitted', 'qualifying')").run();
    const j = await mk(d, repo);
    expect((await personCall("POST", `/jobs/${j.id}/submit`)).status).toBe(200);
    expect((await deviceCall(d, "POST", "/queue/claim", { stage: "qualifying" })).status).toBe(200);
    expect((await deviceCall(d, "POST", `/queue/${j.id}/ask`, { text: "Which?" })).status).toBe(200);
    expect((await deviceCall(d, "POST", `/jobs/${j.id}/flags`, { kind: "stalled", reason: "x" })).status).toBeLessThan(300);
    const find = async (dev: TestDevice, q: string) => (await get<Summary[]>(dev, q)).find((x) => x.id === j.id);
    const s = (await find(d, "?fields=summary"))!;
    expect(Object.keys(s).sort()).toEqual(["flags", "id", "lane", "lease_expires_at", "open_questions", "pr_url", "repo", "state", "title"]);
    expect(s.flags).toEqual(["stalled"]);
    expect(s.open_questions).toBe(1);
    expect(await find(w, "?fields=summary")).toBeUndefined();
    expect(await find(d, "?fields=summary&state=draft")).toBeUndefined();
    expect(await find(d, "?fields=summary&state=needs_answers")).toBeDefined();
    expect(await find(d, "?fields=summary&flag=stalled")).toBeDefined();
    expect((await personCall("GET", "/jobs?fields=summary").then((r) => r.json()) as Summary[]).some((x) => x.id === j.id)).toBe(true);
    expect((await deviceCall(d, "POST", `/jobs/${j.id}/flags/stalled/clear`, {})).status).toBeLessThan(300);
    expect((await find(d, "?fields=summary"))!.flags).toEqual([]);
  });

  it("limit and cursor page in created_at, id order with no gaps; envelope; default limit", async () => {
    const d = await makeDevice("personal");
    const repo = uniq();
    const made: string[] = [];
    for (let i = 0; i < 5; i++) made.push((await mk(d, repo)).id);
    // Same created_at for all five: the id tiebreak must keep paging stable.
    await env.DB.prepare("UPDATE jobs SET created_at = '2099-01-01T00:00:00.000Z' WHERE repo = ?").bind(repo).run();
    const want = [...made].sort();
    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const page: Page<Job> = await get(d, `?limit=2&state=draft${cursor ? `&cursor=${cursor}` : ""}`);
      expect(Object.keys(page).sort()).toEqual(["jobs", "next_cursor"]);
      expect(page.jobs.length).toBeLessThanOrEqual(2);
      seen.push(...page.jobs.filter((x) => x.repo === repo).map((x) => x.id));
      cursor = page.next_cursor;
      pages++;
    } while (cursor && pages < 1000);
    expect(cursor).toBeNull();
    expect(seen).toEqual(want);
    expect(new Set(seen).size).toBe(5);
    const first: Page<Job> = await get(d, "?cursor=" + encodeURIComponent(btoa(JSON.stringify(["0", ""])).replace(/=+$/, "")));
    expect(first.jobs.length).toBeLessThanOrEqual(100);
    const sum = await get<Page<Summary>>(d, "?fields=summary&limit=2");
    expect(sum.jobs.length).toBeLessThanOrEqual(2);
    for (const s of sum.jobs) expect(Object.keys(s)).not.toContain("prompt");
    expect(Object.keys(sum.jobs[0]).sort()).toContain("open_questions");
  });

  it("without params: plain array of full jobs equal to GET /jobs/:id, no created_at", async () => {
    const d = await makeDevice("work");
    const j = await mk(d, uniq());
    const list = await get<(Job & { created_at?: string })[]>(d, "");
    expect(Array.isArray(list)).toBe(true);
    const item = list.find((x) => x.id === j.id)!;
    expect(item).not.toHaveProperty("created_at");
    expect(item).toHaveProperty("prompt");
    expect(item).toEqual(await (await deviceCall(d, "GET", `/jobs/${j.id}`)).json());
    expect((await get<Job[]>(d, "?state=draft")).some((x) => x.id === j.id)).toBe(true);
    expect((await get<Job[]>(d, "?state=done")).some((x) => x.id === j.id)).toBe(false);
  });

  it("open=1 leaves out done, failed and dead jobs and keeps the rest", async () => {
    const d = await makeDevice("personal");
    const repo = uniq();
    const a = await mk(d, repo);
    const b = await mk(d, repo);
    await env.DB.prepare("UPDATE jobs SET state = 'done' WHERE id = ?").bind(b.id).run();
    const ids = async (q: string) => (await get<Job[]>(d, q)).map((x) => x.id);
    expect(await ids("")).toEqual(expect.arrayContaining([a.id, b.id]));
    const open = await ids("?open=1");
    expect(open).toContain(a.id);
    expect(open).not.toContain(b.id);
    expect(await ids("?open=1&fields=summary")).not.toContain(b.id);
  });
});
