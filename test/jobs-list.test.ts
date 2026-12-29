import { env } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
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

  it("a zero-padded limit is read as its decimal value", async () => {
    const d = await makeDevice("personal");
    const repo = uniq();
    await mk(d, repo);
    await mk(d, repo);
    const r = await deviceCall(d, "GET", "/jobs?limit=00001");
    expect(r.status).toBe(200);
    const page = (await r.json()) as Page<Job>;
    expect(page.jobs).toHaveLength(1);
    expect(page.next_cursor).not.toBeNull();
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
    expect(Object.keys(s).sort()).toEqual(["board_id", "estimate", "flags", "id", "lane", "lease_expires_at", "open_questions", "pr_url", "priority", "queue_priority", "queue_restarted", "repo", "state", "title", "waiting_since"]);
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

  it("without params: plain array of full jobs equal to GET /jobs/:id, with created_at (v3.90)", async () => {
    const d = await makeDevice("work");
    const j = await mk(d, uniq());
    const list = await get<(Job & { created_at?: string })[]>(d, "");
    expect(Array.isArray(list)).toBe(true);
    const item = list.find((x) => x.id === j.id)!;
    expect(typeof item.created_at).toBe("string");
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

  it("AC-2.1 open=1 returns the same jobs, order and fields as the full list with closed jobs left out", async () => {
    const d = await makeDevice("work");
    const repo = uniq();
    const made: string[] = [];
    for (let i = 0; i < 8; i++) made.push((await mk(d, repo)).id);
    for (const [i, s] of [[0, "done"], [2, "done"], [4, "failed"], [5, "dead"], [7, "done"]] as const)
      await env.DB.prepare("UPDATE jobs SET state = ? WHERE id = ?").bind(s, made[i]).run();
    const closed = new Set(["done", "failed", "cancelled", "dead"]);
    const keep = <T extends { state: string }>(xs: T[]) => xs.filter((x) => !closed.has(x.state));
    const walk = async <T>(q: string) => {
      const out: T[] = [];
      let cursor: string | null = null;
      do {
        const page: Page<T> = await get(d, `${q}${cursor ? `&cursor=${cursor}` : ""}`);
        out.push(...page.jobs);
        cursor = page.next_cursor;
      } while (cursor);
      return out;
    };
    type S = { state: string; id: string };
    const open = await get<S[]>(d, "?open=1");
    expect(open.filter((x) => made.includes(x.id))).toHaveLength(3);
    expect(open).toEqual(keep(await get<S[]>(d, "")));
    expect(await get<S[]>(d, "?open=1&fields=summary")).toEqual(keep(await get<S[]>(d, "?fields=summary")));
    expect(await walk<S>("?open=1&limit=2")).toEqual(open);
    expect(await walk<S>("?open=1&fields=summary&limit=2")).toEqual(await get<S[]>(d, "?open=1&fields=summary"));
    expect(await get<S[]>(d, "?open=1&state=draft")).toEqual(keep(await get<S[]>(d, "?state=draft")));
    const person = async (q: string) => (await personCall("GET", `/jobs${q}`)).json() as Promise<S[]>;
    const pOpen = await person("?open=1");
    expect(pOpen.filter((x) => made.includes(x.id))).toHaveLength(3);
    expect(pOpen).toEqual(keep(await person("")));
  });

  it("AC-2.2 the open=1 query of a device reads only open jobs through jobs_open", async () => {
    const d = await makeDevice("work");
    const spy = vi.spyOn(env.DB, "prepare");
    try {
      for (const q of ["?open=1", "?open=1&fields=summary"]) {
        spy.mockClear();
        expect((await deviceCall(d, "GET", `/jobs${q}`)).status).toBe(200);
        const sql = spy.mock.calls.map(([s]) => s).find((s) => s.includes("FROM jobs WHERE") && s.includes("ORDER BY created_at, id"))!;
        expect(sql, q).toBeDefined();
        const params = Math.max(...[...sql.matchAll(/\?(\d+)/g)].map((m) => Number(m[1])));
        const binds = ["work", null, null, null, null, 1000, 1].slice(0, params);
        const { results } = await env.DB.prepare(`EXPLAIN QUERY PLAN ${sql}`).bind(...binds).all<{ detail: string }>();
        const plan = results.map((r) => r.detail).join("\n");
        expect(plan, q).toMatch(/USING (COVERING )?INDEX jobs_open\b/);
        expect(plan, q).not.toMatch(/SCAN jobs\b/);
      }
    } finally {
      spy.mockRestore();
    }
  });
});
