import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { countRows, deviceCall, makeDevice, personCall, type TestDevice } from "./helpers";
import { tick } from "./loop-helpers";
import { pruneRuns } from "../src/routes/runs";

const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString();

async function job(lane: "personal" | "work", repo = "o/r", title = "A job"): Promise<string> {
  const id = crypto.randomUUID();
  const at = ago(60);
  await env.DB.prepare(
    `INSERT INTO jobs (id, lane, repo, path, title, prompt, idempotency_key, state, attempts, created_at, updated_at, flow)
     VALUES (?, ?, ?, '.', ?, 'p', ?, 'building', 0, ?, ?, 'v3')`,
  ).bind(id, lane, repo, title, id, at, at).run();
  return id;
}

const post = (d: TestDevice, b: Record<string, unknown>) => deviceCall(d, "POST", "/runs", b);
const end = (o: Record<string, unknown> = {}) => ({
  ended_at: ago(1), outcome: "done", model: "claude-opus-5-5", input_tokens: 100, output_tokens: 20, cache_read_tokens: 5000,
  cache_write_tokens: 300, cost_usd: 0.25, num_turns: 4, duration_ms: 60_000, ...o,
});

describe("v3.18 POST /runs", () => {
  it("upserts one row per device and run_key: the start post and the end post are one run", async () => {
    const w = await makeDevice("work");
    const jid = await job("work", "o/app", "Fix it");
    const start = { run_key: "1796000000-1", role: "builder", job_id: jid, started_at: ago(30) };
    const r1 = await post(w, start);
    expect(r1.status).toBe(200);
    expect(await r1.json()).toMatchObject({ run_key: "1796000000-1", role: "builder", job_id: jid, repo: "o/app", job_title: "Fix it", lane: "work", ended_at: null, running: true, input_tokens: null });
    const r2 = await post(w, { ...start, ...end() });
    expect(await r2.json()).toMatchObject({ ended_at: expect.any(String), outcome: "done", running: false, input_tokens: 100, cache_read_tokens: 5000, cost_usd: 0.25, model: "claude-opus-5-5" });
    // A late start post (a retry) does not reopen the run or clear its counts.
    const r3 = await post(w, start);
    expect(await r3.json()).toMatchObject({ outcome: "done", running: false, input_tokens: 100 });
    expect(await countRows("agent_runs", "device_id = ?", w.id)).toBe(1);
    // Another device may use the same run_key.
    const w2 = await makeDevice("work");
    expect((await post(w2, start)).status).toBe(200);
    expect(await countRows("agent_runs", "run_key = ?", "1796000000-1")).toBe(2);
  });

  it("accepts only the allowlist: a prompt, result text, path or session field is 400-class (422)", async () => {
    const w = await makeDevice("work");
    const base = { run_key: "k1", role: "console", job_id: null, started_at: ago(5) };
    expect((await post(w, base)).status).toBe(200);
    const bad: Record<string, unknown>[] = [
      { ...base, prompt: "do it" }, { ...base, result: "done!" }, { ...base, session_id: "s" }, { ...base, log: "/home/x.json" },
      { ...base, lane: "personal" }, { ...base, device_id: "x" }, { ...base, repo: "o/r" },
      { ...base, role: "bigbosssteven" }, { ...base, run_key: "../etc/x" }, { ...base, run_key: "a b" }, { ...base, run_key: "x".repeat(101) },
      { ...base, started_at: "now" }, { ...base, outcome: "great" }, { ...base, model: "x".repeat(65) }, { ...base, model: "a b" },
      { ...base, input_tokens: -1 }, { ...base, output_tokens: 1.5 }, { ...base, num_turns: "3" }, { ...base, cost_usd: -0.1 }, { ...base, cost_usd: "1" },
    ];
    for (const b of bad) expect((await post(w, b)).status, JSON.stringify(b)).toBe(422);
    // Token sums above 2^31 are fine.
    expect((await post(w, { ...base, run_key: "big", input_tokens: 2 ** 40 })).status).toBe(200);
    expect((await personCall("POST", "/runs", base)).status).toBe(404);
  });

  it("refuses a job of the other lane (403) and an unknown job (404)", async () => {
    const w = await makeDevice("work");
    const pj = await job("personal");
    expect((await post(w, { run_key: "x1", role: "builder", job_id: pj, started_at: ago(1) })).status).toBe(403);
    expect((await post(w, { run_key: "x2", role: "builder", job_id: crypto.randomUUID(), started_at: ago(1) })).status).toBe(404);
    expect(await countRows("agent_runs", "device_id = ?", w.id)).toBe(0);
  });
});

describe("v3.18 GET /runs", () => {
  it("is lane-scoped: a device reads its own lane only", async () => {
    const w = await makeDevice("work");
    const p = await makeDevice("personal");
    await post(w, { run_key: "w1", role: "qualifier", started_at: ago(3) });
    await post(p, { run_key: "p1", role: "steven", started_at: ago(2) });
    const keys = async (r: Response) => ((await r.json()) as { run_key: string }[]).map((x) => x.run_key);
    expect(await keys(await personCall("GET", "/runs?lane=work"))).toContain("w1");
    expect(await keys(await personCall("GET", "/runs?lane=work"))).not.toContain("p1");
    expect(await keys(await personCall("GET", "/runs"))).toEqual(expect.arrayContaining(["w1", "p1"]));
    expect(await keys(await deviceCall(p, "GET", "/runs"))).not.toContain("w1");
    expect((await deviceCall(p, "GET", "/runs?lane=work")).status).toBe(403);
    expect((await personCall("GET", "/runs?limit=0")).status).toBe(422);
    expect((await personCall("GET", "/runs?running=yes")).status).toBe(422);
  });

  it("an open run is running while its row or its device's heartbeat is fresh, else unknown", async () => {
    const quiet = await makeDevice("work");
    const alive = await makeDevice("work");
    await post(quiet, { run_key: "q", role: "builder", started_at: ago(120) });
    await post(alive, { run_key: "a", role: "devops", started_at: ago(120) });
    await post(alive, { run_key: "done", role: "devops", started_at: ago(100), ...end() });
    // Both rows were last touched 30 min ago; only `alive` still sends heartbeats.
    await env.DB.prepare("UPDATE agent_runs SET updated_at = ? WHERE device_id IN (?, ?)").bind(ago(30), quiet.id, alive.id).run();
    expect((await deviceCall(alive, "POST", "/heartbeat", { running_jobs: 1, disk_free_gb: 10 })).status).toBe(200);
    await env.DB.prepare("INSERT INTO heartbeats (device_id, at, running_jobs, disk_free_gb) VALUES (?, ?, '0', 1)").bind(quiet.id, ago(20)).run();
    const all = (await (await personCall("GET", "/runs?lane=work&limit=500")).json()) as { run_key: string; device_id: string; running: boolean; outcome: string }[];
    const pick = (d: TestDevice, k: string) => all.find((r) => r.device_id === d.id && r.run_key === k)!;
    expect(pick(alive, "a")).toMatchObject({ running: true, outcome: null });
    expect(pick(quiet, "q")).toMatchObject({ running: false, outcome: "unknown" });
    expect(pick(alive, "done")).toMatchObject({ running: false, outcome: "done" });
    const running = (await (await personCall("GET", "/runs?lane=work&running=1&limit=500")).json()) as { run_key: string; device_id: string }[];
    expect(running.some((r) => r.device_id === alive.id && r.run_key === "a")).toBe(true);
    expect(running.some((r) => r.device_id === quiet.id)).toBe(false);
    expect(running.some((r) => r.run_key === "done" && r.device_id === alive.id)).toBe(false);
  });

  it("AC-1 an open run whose job is done or cancelled is not running, even on a device with a fresh heartbeat", async () => {
    const w = await makeDevice("work");
    const ids = { done: await job("work"), cancelled: await job("work"), building: await job("work") };
    await env.DB.prepare("UPDATE jobs SET state = 'done' WHERE id = ?").bind(ids.done).run();
    await env.DB.prepare("UPDATE jobs SET state = 'failed', note = 'cancelled by owner' WHERE id = ?").bind(ids.cancelled).run();
    for (const [k, id] of Object.entries(ids)) await post(w, { run_key: k, role: "auditor", agent: "agent-improver", job_id: id, started_at: ago(120) });
    await post(w, { run_key: "nojob", role: "auditor", agent: "agent-improver", started_at: ago(120) });
    expect((await deviceCall(w, "POST", "/heartbeat", { running_jobs: 1, disk_free_gb: 10 })).status).toBe(200);
    for (const q of ["/runs?lane=work&running=1&limit=500", "/runs?lane=work&agent=agent-improver&limit=500"]) {
      const rows = (await (await personCall("GET", q)).json()) as { run_key: string; device_id: string; running: boolean; outcome: string | null }[];
      const pick = (k: string) => rows.find((r) => r.device_id === w.id && r.run_key === k);
      expect(pick("building"), q).toMatchObject({ running: true, outcome: null });
      expect(pick("nojob"), q).toMatchObject({ running: true, outcome: null });
      if (q.includes("running=1")) {
        expect(pick("done"), q).toBeUndefined();
        expect(pick("cancelled"), q).toBeUndefined();
      } else {
        expect(pick("done"), q).toMatchObject({ running: false, outcome: "unknown" });
        expect(pick("cancelled"), q).toMatchObject({ running: false, outcome: "unknown" });
      }
    }
  });

  it("AC-2 a late end post still sets ended_at and outcome on a run the prune closed", async () => {
    const w = await makeDevice("work");
    const jid = await job("work");
    await env.DB.prepare("UPDATE jobs SET state = 'done' WHERE id = ?").bind(jid).run();
    const start = { run_key: "late", role: "builder", job_id: jid, started_at: ago(30) };
    await post(w, start);
    await pruneRuns(env.DB, Date.now());
    const pruned = await env.DB.prepare("SELECT ended_at, outcome FROM agent_runs WHERE device_id = ? AND run_key = 'late'").bind(w.id).first();
    expect(pruned).toMatchObject({ ended_at: expect.any(String), outcome: "unknown" });
    const finalEnd = end({ ended_at: ago(2) });
    expect(await (await post(w, { ...start, ...finalEnd })).json()).toMatchObject({ ended_at: finalEnd.ended_at, outcome: "done", running: false });
  });

  it("since filters by started_at, newest first", async () => {
    const w = await makeDevice("work");
    await post(w, { run_key: "old", role: "builder", started_at: ago(600) });
    await post(w, { run_key: "new", role: "builder", started_at: ago(5) });
    await post(w, { run_key: "mid", role: "builder", started_at: ago(50) });
    const r = (await (await deviceCall(w, "GET", `/runs?since=${encodeURIComponent(ago(60))}`)).json()) as { run_key: string; device_id: string }[];
    expect(r.filter((x) => x.device_id === w.id).map((x) => x.run_key)).toEqual(["new", "mid"]);
  });
});

describe("v3.18 GET /runs/summary", () => {
  it("sums tokens and cost by role, job and repo over 1 or 7 days, for runs that ended in the window", async () => {
    const p = await makeDevice("personal");
    const other = await makeDevice("work");
    const a = await job("personal", "o/a", "Job A");
    const b = await job("personal", "o/b", "Job B");
    const lane = "personal";
    const before = (await (await personCall("GET", `/runs/summary?lane=${lane}&days=7`)).json()) as { totals: Record<string, number> };
    await post(p, { run_key: "s1", role: "builder", job_id: a, started_at: ago(70), ...end({ ended_at: ago(60), input_tokens: 10, output_tokens: 1, cost_usd: 1 }) });
    await post(p, { run_key: "s2", role: "qualifier", job_id: a, started_at: ago(70), ...end({ ended_at: ago(65), input_tokens: 20, output_tokens: 2, cost_usd: 0.5 }) });
    await post(p, { run_key: "s3", role: "builder", job_id: b, started_at: ago(3 * 1440), ...end({ ended_at: ago(3 * 1440 - 5), input_tokens: 40, output_tokens: 4, cost_usd: 2 }) });
    await post(p, { run_key: "s4", role: "console", started_at: ago(10), ...end({ ended_at: ago(5), input_tokens: 80, output_tokens: 8, cost_usd: 0.25 }) });
    await post(p, { run_key: "s5", role: "builder", job_id: a, started_at: ago(5) }); // still open: not summed
    await post(p, { run_key: "s6", role: "builder", started_at: ago(9 * 1440), ...end({ ended_at: ago(8 * 1440) }) }); // outside 7d
    await post(other, { run_key: "o1", role: "builder", started_at: ago(10), ...end({ input_tokens: 999 }) }); // other lane

    const day = (await (await personCall("GET", `/runs/summary?lane=${lane}&days=1`)).json()) as Record<string, any>;
    expect(day).toMatchObject({ lane, days: 1 });
    const byRole = Object.fromEntries(day.by_role.map((r: any) => [r.role, r]));
    expect(byRole.builder).toMatchObject({ runs: 1, input_tokens: 10, output_tokens: 1, cost_usd: 1 });
    expect(byRole.qualifier).toMatchObject({ runs: 1, input_tokens: 20 });
    expect(byRole.console).toMatchObject({ runs: 1, input_tokens: 80 });
    expect(day.by_job).toEqual([expect.objectContaining({ job_id: a, title: "Job A", repo: "o/a", runs: 2, input_tokens: 30, cost_usd: 1.5 })]);
    expect(day.by_repo).toEqual([expect.objectContaining({ repo: "o/a", runs: 2, input_tokens: 30 })]);

    const week = (await (await personCall("GET", `/runs/summary?lane=${lane}&days=7`)).json()) as Record<string, any>;
    expect(week.totals.input_tokens - before.totals.input_tokens).toBe(150);
    expect(week.by_job.map((r: any) => r.job_id)).toEqual(expect.arrayContaining([a, b]));
    // Ordered by cost: job B ($2) before job A ($1.50).
    expect(week.by_job.filter((r: any) => r.job_id === a || r.job_id === b).map((r: any) => r.job_id)).toEqual([b, a]);

    expect((await personCall("GET", "/runs/summary?days=30")).status).toBe(422);
    expect((await deviceCall(p, "GET", "/runs/summary?lane=work&days=1")).status).toBe(403);
    const own = (await (await deviceCall(p, "GET", "/runs/summary?days=1")).json()) as Record<string, any>;
    expect(own.lane).toBe("personal");
  });

  it("v3.31 step 3: since= sums runs that ended after it, with project (plan and section) sums", async () => {
    const w = await makeDevice("work");
    const other = await makeDevice("personal");
    const withRole = async (role: string | null) => {
      const id = await job("work");
      await env.DB.prepare("UPDATE jobs SET project_role = ? WHERE id = ?").bind(role, id).run();
      return id;
    };
    const section = await withRole("section");
    const change = await withRole("change");
    const plain = await withRole(null);
    const since = ago(40);
    type S = { since: string; totals: { cost_usd: number; runs: number }; projects: { cost_usd: number; runs: number } };
    const get = async () => (await (await deviceCall(w, "GET", `/runs/summary?since=${encodeURIComponent(since)}`)).json()) as S;
    const before = await get();
    await post(w, { run_key: "p1", role: "builder", job_id: section, started_at: ago(35), ...end({ ended_at: ago(30), cost_usd: 2 }) });
    await post(w, { run_key: "p2", role: "builder", job_id: change, started_at: ago(35), ...end({ ended_at: ago(30), cost_usd: 1 }) });
    await post(w, { run_key: "p3", role: "builder", job_id: plain, started_at: ago(35), ...end({ ended_at: ago(30), cost_usd: 1 }) });
    await post(w, { run_key: "p4", role: "builder", job_id: section, started_at: ago(60), ...end({ ended_at: ago(50), cost_usd: 8 }) }); // before since
    await post(other, { run_key: "p5", role: "builder", started_at: ago(35), ...end({ ended_at: ago(30), cost_usd: 16 }) }); // other lane
    const after = await get();
    expect(after.since).toBe(since);
    expect(after.totals.cost_usd - before.totals.cost_usd).toBe(4);
    expect(after.projects.cost_usd - before.projects.cost_usd).toBe(2);
    expect(after.projects.runs - before.projects.runs).toBe(1);
    for (const bad of [ago(31 * 1440), "yesterday", "2026-13-01T00:00:00Z"])
      expect((await deviceCall(w, "GET", `/runs/summary?since=${encodeURIComponent(bad)}`)).status, bad).toBe(422);
    const days = (await (await deviceCall(w, "GET", "/runs/summary?days=7")).json()) as Record<string, unknown>;
    expect(days).toMatchObject({ lane: "work", days: 7 });
  });

  it("names a job's repo when another of its runs has none", async () => {
    const w = await makeDevice("work");
    const id = await job("work", "o/named", "Named");
    await post(w, { run_key: "n1", role: "builder", job_id: id, started_at: ago(30), ...end() });
    await post(w, { run_key: "n2", role: "auditor", job_id: id, started_at: ago(30), ...end() });
    await env.DB.prepare("UPDATE agent_runs SET repo = NULL WHERE job_id = ? AND role = 'auditor'").bind(id).run();
    const day = (await (await deviceCall(w, "GET", "/runs/summary?days=1")).json()) as Record<string, any>;
    expect(day.by_job.find((r: any) => r.job_id === id)).toMatchObject({ repo: "o/named", runs: 2 });
  });

  it("orders equal-cost groups by their summed tokens, not one row's tokens", async () => {
    const w = await makeDevice("work");
    const zero = { cost_usd: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0 };
    await post(w, { run_key: "t1", role: "builder", started_at: ago(30), ...end({ ...zero, input_tokens: 2 }) });
    await post(w, { run_key: "t2", role: "builder", started_at: ago(30), ...end({ ...zero, input_tokens: 2 }) });
    await post(w, { run_key: "t3", role: "qa", started_at: ago(30), ...end({ ...zero, input_tokens: 3 }) });
    const day = (await (await deviceCall(w, "GET", "/runs/summary?days=1")).json()) as Record<string, any>;
    expect(day.by_role.map((r: any) => r.role).filter((r: string) => r === "builder" || r === "qa")).toEqual(["builder", "qa"]);
  });

  it("accepts an unencoded + offset in since", async () => {
    const w = await makeDevice("work");
    const since = ago(40).replace("Z", "+00:00");
    const res = await deviceCall(w, "GET", `/runs/summary?since=${since}`);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { since: string }).since).toBe(new Date(since).toISOString());
  });

  it("AC-3 the timer prunes runs that started more than 30 days ago, only at minute 0 of the hour", async () => {
    const w = await makeDevice("work");
    await post(w, { run_key: "ancient", role: "builder", started_at: ago(29 * 1440) });
    await env.DB.prepare("UPDATE agent_runs SET started_at = ? WHERE device_id = ? AND run_key = 'ancient'").bind(ago(31 * 1440), w.id).run();
    await post(w, { run_key: "recent", role: "builder", started_at: ago(29 * 1440) });
    const hour = Math.floor(Date.now() / 3_600_000) * 3_600_000;
    await tick(hour + 7 * 60_000);
    expect(await countRows("agent_runs", "device_id = ?", w.id)).toBe(2);
    await tick(hour + 3_600_000);
    expect(await countRows("agent_runs", "device_id = ?", w.id)).toBe(1);
    expect(await countRows("agent_runs", "device_id = ? AND run_key = 'recent'", w.id)).toBe(1);
  });
});
