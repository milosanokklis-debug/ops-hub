import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { deviceCall, makeDevice, personCall, type TestDevice } from "./helpers";

interface Entry { text: string }
interface Job { id: string; state: string; progress: Entry[] }

let seq = 0;
function body() {
  const n = `${++seq}-${crypto.randomUUID().slice(0, 8)}`;
  return { lane: "work", repo: "owner/lp", path: `src/${n}`, title: "Build it", prompt: "Add it", idempotency_key: `lp-${n}`, flow: "v3" };
}
const QUALIFY = { handoff: "# Handoff", brief: "Adds it.", agent: "ops-builder", tier: "sonnet", mode: "light", reasoning: "Small." };

async function withProgress(d: TestDevice, texts: string[]): Promise<string> {
  const j = (await (await personCall("POST", "/jobs", body())).json()) as Job;
  await personCall("POST", `/jobs/${j.id}/submit`);
  expect((await deviceCall(d, "POST", "/queue/claim", { stage: "qualifying" })).status).toBe(200);
  expect((await deviceCall(d, "POST", `/queue/${j.id}/qualify`, QUALIFY)).status).toBe(200);
  await personCall("POST", `/jobs/${j.id}/approve`, {});
  expect((await deviceCall(d, "POST", "/queue/claim", { stage: "approved" })).status).toBe(200);
  for (const text of texts) expect((await deviceCall(d, "POST", `/queue/${j.id}/progress`, { text })).status).toBe(200);
  return j.id;
}

const close = (id: string, state = "done") =>
  env.DB.prepare("UPDATE jobs SET state = ?, lease_expires_at = NULL, claimed_by = NULL WHERE id = ?").bind(state, id).run();

beforeEach(async () => {
  await env.DB.prepare("UPDATE jobs SET state = 'done', lease_expires_at = NULL, claimed_by = NULL WHERE state NOT IN ('done', 'dead', 'failed')").run();
});

describe("v3.44 job lists carry only the latest progress entry of a closed job", () => {
  it("a closed job in GET /jobs has its latest entry; GET /jobs/:id and open jobs keep every entry", async () => {
    const d = await makeDevice("work");
    const closed = await withProgress(d, ["one", "two", "three"]);
    await close(closed);
    const open = await withProgress(d, ["a", "b"]);

    for (const list of [await (await personCall("GET", "/jobs")).json(), await (await deviceCall(d, "GET", "/jobs")).json()] as Job[][]) {
      expect(list.find((j) => j.id === closed)!.progress.map((p) => p.text)).toEqual(["three"]);
      expect(list.find((j) => j.id === open)!.progress.map((p) => p.text)).toEqual(["a", "b"]);
    }
    const one = (await (await personCall("GET", `/jobs/${closed}`)).json()) as Job;
    expect(one.progress.map((p) => p.text)).toEqual(["one", "two", "three"]);
  });

  it("failed (and so cancelled) and dead jobs are closed too; a closed job with no progress lists []", async () => {
    const d = await makeDevice("work");
    const failed = await withProgress(d, ["x", "y"]);
    await close(failed, "failed");
    const dead = await withProgress(d, []);
    await close(dead, "dead");
    const list = (await (await personCall("GET", "/jobs")).json()) as Job[];
    expect(list.find((j) => j.id === failed)!.progress.map((p) => p.text)).toEqual(["y"]);
    expect(list.find((j) => j.id === dead)!.progress).toEqual([]);
  });

  it("the closed jobs' latest entries come from one statement that seeks the (job_id, at) index", async () => {
    const d = await makeDevice("work");
    await close(await withProgress(d, ["one", "two"]));
    const spy = vi.spyOn(env.DB, "prepare");
    try {
      await personCall("GET", "/jobs");
      const sqls = [...new Set(spy.mock.calls.map(([sql]) => sql))].filter((s) => /FROM job_progress/.test(s) && /LIMIT 1/.test(s));
      expect(sqls).toHaveLength(1);
      const { results } = await env.DB.prepare(`EXPLAIN QUERY PLAN ${sqls[0]}`).bind("[]").all<{ detail: string }>();
      const plan = results.map((r) => r.detail);
      expect(plan.filter((p) => /^SCAN job_progress/.test(p))).toEqual([]);
      expect(plan.some((p) => /SEARCH .*job_progress_job/.test(p))).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });
});
