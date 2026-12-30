import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deviceCall, makeDevice, personCall, type TestDevice } from "./helpers";
import { tick } from "./loop-helpers";
import { addJob, addProject, readManagedMode } from "./readiness-helpers";

const MIN = 60_000;
const DAY = 86_400_000;
const T = Date.parse("2026-10-10T12:00:00.000Z");
const iso = (ms: number) => new Date(ms).toISOString();

interface Usage { runs: number; runs_without_cost: number; cost_usd: number; input_tokens: number; output_tokens: number }
interface Project { usage: Usage; usage_manual: Usage; usage_incomplete: boolean }
interface HistoryItem { id: string; builder_minutes: number | null; cost_usd: number | null; tokens: number | null; runs_without_cost: number }

let dev: TestDevice;
let project: string;
let jobs: { plan: string; section: string; change: string };

const postRun = (body: Record<string, unknown>) => deviceCall(dev, "POST", "/runs", { role: "builder", ...body });
async function report(body: Record<string, unknown>): Promise<void> {
  const r = await postRun(body);
  expect(r.status, await r.clone().text()).toBe(200);
}
const getProject = async (id = project) => (await (await personCall("GET", `/projects/${id}`)).json()) as Project;
const costs = async (id = project) => {
  const { usage, usage_manual } = await getProject(id);
  return { usage, usage_manual };
};
async function history(): Promise<Record<string, Omit<HistoryItem, "id">>> {
  const items = (await (await deviceCall(dev, "GET", "/jobs/history?detail=1")).json()) as HistoryItem[];
  return Object.fromEntries(items.filter((i) => Object.values(jobs).includes(i.id)).map(({ id, builder_minutes, cost_usd, tokens, runs_without_cost }) => [id, { builder_minutes, cost_usd, tokens, runs_without_cost }]));
}
const daily = async (day: string) =>
  (await env.DB.prepare("SELECT sum(runs) AS runs, sum(cost_usd) AS cost_usd, sum(input_tokens) AS input_tokens FROM usage_daily WHERE day = ? AND project = ?").bind(day, project).first());

const counts = (n: number, cost_usd?: number) => ({ input_tokens: n, output_tokens: n * 2, cache_read_tokens: n * 3, cache_write_tokens: n * 4, num_turns: 1, duration_ms: n * MIN, ...(cost_usd !== undefined && { cost_usd }) });
const times = (startMs: number) => ({ started_at: iso(startMs), ended_at: iso(startMs + 30 * MIN), outcome: "done" });

/** Known runs: plan 1 USD; section 0.5 (start, then end), 2 (sent twice), 4 (first reported as 3) and one without a cost; change 8. */
async function reportKnownRuns(): Promise<void> {
  const at = T - 60 * MIN;
  await report({ run_key: "plan", role: "qualifier", job_id: jobs.plan, ...times(at), ...counts(1, 1) });
  await report({ run_key: "two-step", job_id: jobs.section, started_at: iso(at) });
  await report({ run_key: "two-step", job_id: jobs.section, ...times(at), ...counts(2, 0.5) });
  const twice = { run_key: "twice", job_id: jobs.section, ...times(at), ...counts(3, 2) };
  await report(twice);
  await report(twice);
  await report({ run_key: "updated", job_id: jobs.section, ...times(at), ...counts(4, 3) });
  await report({ run_key: "updated", job_id: jobs.section, ...times(at), ...counts(5, 4) });
  await report({ run_key: "no-cost", job_id: jobs.section, ...times(at), ...counts(6) });
  await report({ run_key: "change", job_id: jobs.change, ...times(at), ...counts(7, 8) });
}
const USAGE = { runs: 5, runs_without_cost: 1, cost_usd: 7.5, input_tokens: 17, output_tokens: 34 };
const MANUAL = { runs: 1, runs_without_cost: 0, cost_usd: 8, input_tokens: 7, output_tokens: 14 };
const known = () => ({
  [jobs.plan]: { builder_minutes: null, cost_usd: 1, tokens: 10, runs_without_cost: 0 },
  [jobs.section]: { builder_minutes: 16, cost_usd: 6.5, tokens: 160, runs_without_cost: 1 },
  [jobs.change]: { builder_minutes: 7, cost_usd: 8, tokens: 70, runs_without_cost: 0 },
});

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: T });
  dev = await makeDevice("work");
  project = await addProject({ state: "active" });
  jobs = {
    plan: await addJob(project, { role: "plan", created: 5 * DAY, closed: 0 }),
    section: await addJob(project, { role: "section", created: 5 * DAY, closed: 0 }),
    change: await addJob(project, { role: "change", created: 5 * DAY, closed: 0 }),
  };
});
afterEach(() => { vi.useRealTimers(); });

/** Moves the hub's clock and runs the timer there. */
async function timerAt(ms: number): Promise<void> {
  vi.setSystemTime(ms);
  await tick(ms);
}

describe("v3.120: known runs give the same cost everywhere", () => {
  // First in the file: the readiness numbers cover every managed project of this file's database.
  it("counts a start and end, a repeated, an updated and a cost-less run once in every number", async () => {
    await reportKnownRuns();
    await timerAt(T);
    expect(await costs()).toEqual({ usage: USAGE, usage_manual: MANUAL });
    expect(await history()).toEqual(known());
    expect(await daily("2026-10-10")).toEqual({ runs: 6, cost_usd: 15.5, input_tokens: 24 });
    const cost = (await readManagedMode()).of("cost_per_job").managed;
    expect(cost).toEqual({ cost_usd: 15.5, done_jobs: 2, jobs: 3, without_cost: 0, cost_per_job: 7.75 });
  });

  it("an open run counts as a run, not as one without a cost", async () => {
    await report({ run_key: "open", job_id: jobs.section, started_at: iso(T - MIN) });
    expect((await getProject()).usage).toEqual({ runs: 1, runs_without_cost: 0, cost_usd: 0, input_tokens: 0, output_tokens: 0 });
  });

  it("keeps project usage and job history past the 30-day cleanup, also when the timer runs twice", async () => {
    await reportKnownRuns();
    const before = { costs: await costs(), history: await history() };
    await timerAt(T + 31 * DAY);
    expect(await env.DB.prepare("SELECT count(*) AS n FROM agent_runs WHERE started_at < ?").bind(iso(T + DAY)).first("n")).toBe(0);
    expect({ costs: await costs(), history: await history() }).toEqual(before);
    await timerAt(T + 31 * DAY);
    expect({ costs: await costs(), history: await history() }).toEqual(before);
    expect((await getProject()).usage_incomplete).toBe(false);
  });

  it("adds later runs of the same job to its kept total, one cleanup after the other", async () => {
    await reportKnownRuns();
    vi.setSystemTime(T + 20 * DAY);
    await report({ run_key: "later", job_id: jobs.section, ...times(T + 20 * DAY - 60 * MIN), ...counts(10, 16) });
    const later = { ...USAGE, runs: 6, cost_usd: 23.5, input_tokens: 27, output_tokens: 54 };
    for (const day of [20, 31, 51]) {
      await timerAt(T + day * DAY);
      expect((await getProject()).usage, `day ${day}`).toEqual(later);
    }
    expect((await history())[jobs.section]).toEqual({ builder_minutes: 26, cost_usd: 22.5, tokens: 260, runs_without_cost: 1 });
  });

  it("a post of a run that is already cleaned up is refused and changes no total", async () => {
    await reportKnownRuns();
    await timerAt(T + 31 * DAY);
    const r = await postRun({ run_key: "twice", job_id: jobs.section, ...times(T - 60 * MIN), ...counts(3, 2) });
    expect(r.status).toBe(410);
    expect(await r.json()).toMatchObject({ error: "run_too_old" });
    expect(await costs()).toEqual({ usage: USAGE, usage_manual: MANUAL });
  });

  it("a post past 30 days still updates a run the timer has not cleaned up yet", async () => {
    await reportKnownRuns();
    vi.setSystemTime(T + 31 * DAY);
    await report({ run_key: "no-cost", job_id: jobs.section, ...times(T - 60 * MIN), ...counts(6, 32) });
    const updated = { ...USAGE, runs_without_cost: 0, cost_usd: 39.5 };
    expect((await getProject()).usage).toEqual(updated);
    await timerAt(T + 31 * DAY);
    expect((await getProject()).usage).toEqual(updated);
  });

  it("a job moved to another project takes its kept cost and its incomplete mark along", async () => {
    await reportKnownRuns();
    await timerAt(T + 31 * DAY);
    const other = await addProject({ state: "active" });
    await env.DB.prepare("UPDATE jobs SET state = 'building', closed_at = NULL WHERE id = ?").bind(jobs.change).run();
    const move = async (to: string) => expect((await personCall("POST", `/jobs/${jobs.change}/board`, { board_id: to })).status).toBe(200);
    await move(other);
    expect(await costs()).toEqual({ usage: USAGE, usage_manual: { ...MANUAL, runs: 0, cost_usd: 0, input_tokens: 0, output_tokens: 0 } });
    expect(await getProject(other)).toMatchObject({ usage_manual: MANUAL, usage_incomplete: false });

    await env.DB.prepare("UPDATE job_usage SET incomplete = 1 WHERE job_id = ?").bind(jobs.change).run();
    expect((await getProject(other)).usage_incomplete).toBe(true);
    expect((await getProject()).usage_incomplete).toBe(false);
  });

  it("a project whose earlier runs were deleted is marked", async () => {
    await env.DB.prepare("UPDATE projects SET usage_incomplete = 1 WHERE id = ?").bind(project).run();
    expect((await getProject()).usage_incomplete).toBe(true);
  });
});

describe("v3.120: a late post reaches usage_daily", () => {
  const start = T - 3 * DAY;
  const started = { run_key: "long", job_id: "", started_at: iso(start) };

  it("a run that started three days ago and ends now, and a later update of it", async () => {
    vi.setSystemTime(start);
    await report({ ...started, job_id: jobs.section });
    await report({ run_key: "same-day", job_id: jobs.section, ...times(start), ...counts(1, 1) });
    await timerAt(start + 30 * MIN);
    await timerAt(T);
    expect(await daily("2026-10-07")).toEqual({ runs: 2, cost_usd: 1, input_tokens: 1 });
    const end = { ...started, job_id: jobs.section, ended_at: iso(T), outcome: "done" };
    await report({ ...end, ...counts(2, 2) });
    expect(await daily("2026-10-07")).toEqual({ runs: 2, cost_usd: 3, input_tokens: 3 });
    await report({ ...end, ...counts(2, 4) });
    expect(await daily("2026-10-07")).toEqual({ runs: 2, cost_usd: 5, input_tokens: 3 });
    expect((await getProject()).usage.cost_usd).toBe(5);
  });

  it("a run of yesterday that ends after the day's last rollup", async () => {
    const midnight = Date.parse("2026-10-10T00:00:00.000Z");
    vi.setSystemTime(midnight - 26 * 60 * MIN);
    await report({ ...started, job_id: jobs.section, started_at: iso(midnight - 26 * 60 * MIN) });
    await timerAt(midnight - 15 * MIN);
    vi.setSystemTime(midnight - 5 * MIN);
    await report({ ...started, job_id: jobs.section, started_at: iso(midnight - 26 * 60 * MIN), ended_at: iso(midnight - 5 * MIN), outcome: "done", ...counts(2, 2) });
    await timerAt(midnight);
    expect(await daily("2026-10-08")).toEqual({ runs: 1, cost_usd: 2, input_tokens: 2 });
  });

  it("a repeated late post does not roll the day up again", async () => {
    const end = { ...started, job_id: jobs.section, ended_at: iso(T), outcome: "done", ...counts(2, 2) };
    await report(end);
    await env.DB.prepare("UPDATE usage_daily SET cost_usd = 99 WHERE day = '2026-10-07' AND project = ?").bind(project).run();
    await report(end);
    expect(await daily("2026-10-07")).toMatchObject({ cost_usd: 99 });
  });

  it("a day some of whose runs may be cleaned up keeps its totals", async () => {
    await env.DB.prepare("INSERT INTO usage_daily (day, role, lane, project, runs, cost_usd) VALUES ('2026-10-07', 'builder', 'work', ?, 5, 50)").bind(project).run();
    vi.setSystemTime(start + 29 * DAY + 13 * 60 * MIN);
    await report({ ...started, job_id: jobs.section, ended_at: iso(start + MIN), outcome: "done", ...counts(2, 2) });
    expect(await daily("2026-10-07")).toMatchObject({ runs: 5, cost_usd: 50 });
  });
});
