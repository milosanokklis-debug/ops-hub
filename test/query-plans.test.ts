import { env } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import { expireLeases } from "../src/lease";
import { auditorsLoop } from "../src/loops/auditors";
import { opsAlerts } from "../src/loops/ops";
import { projectsLoop } from "../src/projects";
import { newProject, sec } from "./project-helpers";
import { rollupUsage } from "../src/usage";
import { pruneHistory } from "../src/prune";
import { rollupHeartbeats } from "../src/heartbeat-rollup";
import { consoleCall, consoleTurn } from "./console-helpers";
import { deviceCall, makeDevice, personCall, type TestDevice } from "./helpers";

/** Every statement `run` prepares (batches included), deduplicated. */
async function statements(run: () => Promise<unknown>): Promise<string[]> {
  const spy = vi.spyOn(env.DB, "prepare");
  try {
    await run();
    return [...new Set(spy.mock.calls.map(([sql]) => sql))];
  } finally {
    spy.mockRestore();
  }
}

const paramNumbers = (sql: string) => [...sql.matchAll(/\?(\d*)/g)].map((m, i) => (m[1] ? Number(m[1]) : i + 1));

/**
 * The plan lines that read a whole table: a SCAN of anything but a constant row, a subquery, a CTE or a bound JSON
 * array (json_each). `devices` (alias d), `device_usage` (one row per device, alias u) and `projects` are the
 * exceptions: a few rows each, and opsAlerts needs every device's latest heartbeat; any other plan reads far more rows.
 */
async function tableScans(sql: string): Promise<string[]> {
  const { results } = await env.DB.prepare(`EXPLAIN QUERY PLAN ${sql}`).bind(...Array(Math.max(0, ...paramNumbers(sql))).fill(null)).all<{ detail: string }>();
  return results.map((r) => r.detail).filter((d) => /^SCAN /.test(d) && !/^SCAN (CONSTANT ROW|\(subquery|d( USING .*)?$|devices\b|u$|device_usage\b|projects\b|.*\bCTE\b|.*VIRTUAL TABLE)/.test(d));
}

async function plan(sql: string): Promise<string[]> {
  const n = Math.max(0, ...paramNumbers(sql));
  return (await env.DB.prepare(`EXPLAIN QUERY PLAN ${sql}`).bind(...Array(n).fill(null)).all<{ detail: string }>()).results.map((r) => r.detail);
}

async function expectNoScans(name: string, run: () => Promise<unknown>, mustSee: RegExp[]): Promise<void> {
  const sqls = await statements(run);
  for (const re of mustSee) expect(sqls.some((s) => re.test(s)), `${name}: no statement matches ${re}`).toBe(true);
  for (const sql of sqls) expect(await tableScans(sql), `${name}: ${sql}`).toEqual([]);
}

const jobBody = (lane: string) => ({ lane, repo: "owner/plans", path: `src/p-${crypto.randomUUID()}`, title: "Plan", prompt: "p", idempotency_key: `qp-${crypto.randomUUID()}`, flow: "v3" });

async function deviceWithJob(): Promise<TestDevice> {
  const d = await makeDevice("work");
  const j = (await (await deviceCall(d, "POST", "/jobs", jobBody("work"))).json()) as { id: string };
  await deviceCall(d, "POST", `/jobs/${j.id}/flags`, { kind: "stalled", reason: "x" });
  return d;
}

describe("v3.43 hot queries never scan a table", () => {
  it("the guard sees a table scan", async () => {
    expect(await tableScans("SELECT id FROM jobs WHERE title = ?")).toEqual(["SCAN jobs"]);
  });

  it("GET /jobs?open=1, with and without progress_since and fields=summary", async () => {
    const d = await deviceWithJob();
    for (const q of ["?open=1", "?open=1&progress_since=0", "?open=1&progress_since=1", "?open=1&fields=summary"]) {
      await expectNoScans(`GET /jobs${q}`, async () => expect((await deviceCall(d, "GET", `/jobs${q}`)).status).toBe(200),
        [/FROM jobs WHERE/, /FROM devices WHERE id = \?/]);
    }
    await expectNoScans("GET /jobs?open=1 subselects", async () => deviceCall(d, "GET", "/jobs?open=1&progress_since=1"),
      [/FROM questions/, /FROM job_flags/, /FROM job_progress/]);
  });

  it("GET /jobs/closed seeks jobs_closed in order, first page and next, with and without since and cancelled", async () => {
    await env.DB.batch([1, 2].map((i) => env.DB.prepare(
      `INSERT INTO jobs (id, lane, repo, path, title, prompt, idempotency_key, state, created_at, updated_at, flow, closed_at)
       VALUES (?1, 'work', 'o/r', '.', 't', 'p', ?1, 'done', ?2, ?2, 'v3', ?2)`).bind(`qp-closed-${i}`, `2026-05-0${i}T00:00:00.000Z`)));
    const { next_cursor } = (await (await personCall("GET", "/jobs/closed?lane=work&limit=1")).json()) as { next_cursor: string };
    for (const q of ["", `&cursor=${next_cursor}`, "&since=2026-01-01T00:00:00Z", "&cancelled=1"]) {
      const run = async () => expect((await personCall("GET", `/jobs/closed?lane=work&limit=1${q}`)).status).toBe(200);
      await expectNoScans(`GET /jobs/closed${q}`, run, [/FROM jobs WHERE/]);
      const sql = (await statements(run)).find((s) => /FROM jobs WHERE/.test(s))!;
      const lines = (await plan(sql)).join("\n");
      expect(lines, sql).toMatch(/SEARCH jobs USING INDEX jobs_closed \(lane=\? AND <expr>/);
      expect(lines, sql).not.toMatch(/TEMP B-TREE/);
    }
  });

  it("GET /jobs/closed?group= seeks jobs_group_closed in order, first page and next", async () => {
    await env.DB.batch([1, 2].map((i) => env.DB.prepare(
      `INSERT INTO jobs (id, lane, repo, path, title, prompt, idempotency_key, state, created_at, updated_at, flow, closed_at)
       VALUES (?1, 'work', 'o/grouped', '.', 't', 'p', ?1, 'dead', ?2, ?2, 'v3', ?2)`).bind(`qp-group-${i}`, `2026-05-0${i}T00:00:00.000Z`)));
    const { next_cursor } = (await (await personCall("GET", "/jobs/closed?lane=work&group=o/grouped&failed=1&limit=1")).json()) as { next_cursor: string };
    expect(next_cursor).toBeTruthy();
    for (const q of ["", "&failed=1", `&failed=1&cursor=${next_cursor}`, "&failed=1&cancelled=1"]) {
      const run = async () => expect((await personCall("GET", `/jobs/closed?lane=work&group=o/grouped&limit=1${q}`)).status).toBe(200);
      const sql = (await statements(run)).find((s) => /FROM jobs WHERE/.test(s))!;
      const lines = (await plan(sql)).join("\n");
      expect(lines, sql).toMatch(/SEARCH jobs USING INDEX jobs_group_closed \(lane=\? AND <expr>=\? AND <expr>/);
      expect(lines, sql).not.toMatch(/TEMP B-TREE/);
    }
  });

  it("GET /console/pending, console claim and renew (liveTurn and the remainder subselects)", async () => {
    const d = await makeDevice("work");
    await expectNoScans("GET /console/pending", async () => expect((await deviceCall(d, "GET", "/console/pending")).status).toBe(200), [/FROM consoles/]);
    await consoleTurn(d);
    await personCall("POST", `/consoles/${d.lane}/messages`, { text: "again" });
    let token = "";
    await expectNoScans("POST /console/claim", async () => {
      const r = await consoleCall(d, "POST", "/console/claim", {});
      expect(r.status).toBe(200);
      token = ((await r.json()) as { token: string }).token;
    }, [/FROM console_messages WHERE lane = consoles.lane/]);
    await expectNoScans("POST /console/renew", async () => expect((await consoleCall(d, "POST", "/console/renew", {}, token)).status).toBe(200),
      [/turn_token_hash = \?/]);
    expect((await personCall("POST", `/consoles/${d.lane}/terminals`, {})).status).toBe(201);
    await personCall("POST", `/consoles/${d.lane}/messages?terminal=2`, { text: "two" });
    await expectNoScans("POST /console/claim terminal 2", async () => expect((await consoleCall(d, "POST", "/console/claim", { terminal: 2 })).status).toBe(200),
      [/FROM console_messages WHERE lane = consoles.lane/, /FROM consoles WHERE lane = \? AND terminal = \?/]);
    await expectNoScans("GET /consoles/:lane/messages?terminal=2", async () => expect((await personCall("GET", `/consoles/${d.lane}/messages?terminal=2&after=0`)).status).toBe(200),
      [/FROM console_messages WHERE lane = \? AND terminal = \?/]);
  });

  it("heartbeat, commands claim and GET /changes", async () => {
    const d = await makeDevice("work");
    await expectNoScans("POST /heartbeat", async () => expect((await deviceCall(d, "POST", "/heartbeat", { running_jobs: 0, disk_free_gb: 50 })).status).toBe(200),
      [/INSERT INTO heartbeats/]);
    await expectNoScans("POST /commands/claim", async () => expect((await deviceCall(d, "POST", "/commands/claim", {})).status).toBeLessThan(300),
      [/FROM commands|UPDATE commands/]);
    await expectNoScans("GET /changes", async () => expect((await deviceCall(d, "GET", "/changes?since=0")).status).toBe(200), [/FROM kv/]);
  });

  it("GET /projects?state=active, GET /jobs/:id, queue claim and renew, PUT /usage/windows", async () => {
    const d = await makeDevice("work");
    await expectNoScans("GET /projects?state=active", async () => expect((await deviceCall(d, "GET", "/projects?state=active")).status).toBe(200), [/FROM projects/]);
    const { id } = (await (await personCall("POST", "/jobs", jobBody("work"))).json()) as { id: string };
    expect((await personCall("POST", `/jobs/${id}/submit`)).status).toBe(200);
    await expectNoScans("GET /jobs/:id", async () => expect((await deviceCall(d, "GET", `/jobs/${id}`)).status).toBe(200), [/FROM jobs/]);
    let claimed = "";
    await expectNoScans("POST /queue/claim", async () => {
      const r = await deviceCall(d, "POST", "/queue/claim", { stage: "qualifying" });
      expect(r.status).toBe(200);
      claimed = ((await r.json()) as { id: string }).id;
    }, [/UPDATE jobs/]);
    await expectNoScans("POST /queue/:id/renew", async () => expect((await deviceCall(d, "POST", `/queue/${claimed}/renew`)).status).toBe(200), [/lease_expires_at/]);
    const windows = { five_hour: { pct: 1, resets_at: 1_796_000_000, status: "allowed" } };
    await expectNoScans("PUT /usage/windows", async () => expect((await deviceCall(d, "PUT", "/usage/windows", { windows, source: "stream", observed_at: new Date().toISOString() })).status).toBe(200),
      [/INTO device_usage/]);
  });

  it("the latest-heartbeat reads (GET /devices, /admin/health, the auditors early sweep, a run's running flag) never scan heartbeats", async () => {
    const d = await makeDevice("work");
    await deviceCall(d, "POST", "/heartbeat", { running_jobs: 0, disk_free_gb: 50 });
    const latest = async (name: string, run: () => Promise<unknown>, join: RegExp) => {
      const sqls = (await statements(run)).filter((q) => join.test(q));
      expect(sqls.length, `${name}: no statement matches ${join}`).toBeGreaterThan(0);
      for (const sql of sqls) expect((await tableScans(sql)).filter((l) => /^SCAN (h|heartbeats)\b/.test(l)), `${name}: ${sql}`).toEqual([]);
    };
    await latest("GET /devices", () => personCall("GET", "/devices"), /LEFT JOIN heartbeats h/);
    await latest("GET /admin/health", () => personCall("GET", "/admin/health"), /LEFT JOIN heartbeats h/);
    const history = (await statements(() => personCall("GET", "/admin/health"))).filter((q) => /heartbeat/.test(q) && !/LEFT JOIN heartbeats h/.test(q));
    expect(history.length, "v3.55 GET /admin/health reads metrics_history from heartbeat_hourly only").toBe(1);
    expect(history[0]).toMatch(/FROM devices d CROSS JOIN heartbeat_hourly/);
    expect(await tableScans(history[0]), history[0]).toEqual([]);
    expect((await plan(history[0])).join("\n"), "the history read sorts nothing (a temp b-tree reads every row twice)").not.toMatch(/TEMP B-TREE/);
    const auditors = (await statements(() => personCall("GET", "/admin/health"))).find((q) => /role = 'auditor'/.test(q))!;
    expect((await plan(auditors)).join("\n"), "the auditors read seeks role through an index").toMatch(/SEARCH agent_runs USING (COVERING )?INDEX \w+ \(role=\?/);
    await latest("auditorsLoop", () => auditorsLoop(env.DB, Date.now()), /JOIN heartbeats h/);
    const runs = await statements(() => personCall("GET", "/runs"));
    expect(runs.filter((q) => /heartbeats/.test(q)), "a669afb0 GET /runs reads devices.last_seen_at, not heartbeats").toEqual([]);
  });

  it("v3.55 rollupHeartbeats and the hourly prune range-read heartbeats and heartbeat_hourly through their indexes", async () => {
    const d = await makeDevice("work");
    await deviceCall(d, "POST", "/heartbeat", { running_jobs: 0, disk_free_gb: 50 });
    await expectNoScans("rollupHeartbeats", () => rollupHeartbeats(env.DB, Date.now()), [/JOIN heartbeats h ON h.device_id = d.id/]);
    const sqls = (await statements(() => pruneHistory(env.DB, Date.now()))).filter((q) => /heartbeat_hourly/.test(q));
    expect(sqls).toHaveLength(1);
    expect(await tableScans(sqls[0])).toEqual([]);
  });

  it("expireLeases, opsAlerts and rollupUsage", async () => {
    const d = await makeDevice("work");
    const j = (await (await deviceCall(d, "POST", "/jobs", jobBody("work"))).json()) as { id: string };
    const now = Date.now();
    await env.DB.prepare("UPDATE jobs SET state = 'claimed', lease_expires_at = ?, claimed_by = ? WHERE id = ?").bind(new Date(now - 1000).toISOString(), d.id, j.id).run();
    await expectNoScans("expireLeases", () => expireLeases(env.DB, now), [/UPDATE jobs SET attempts/]);
    await deviceCall(d, "POST", "/heartbeat", { running_jobs: 0, disk_free_gb: 50 });
    await expectNoScans("opsAlerts", () => opsAlerts(env, now + 10 * 60_000), [/JOIN heartbeats h/]);
    await expectNoScans("rollupUsage", () => rollupUsage(env.DB, now), [/FROM agent_runs r/]);
  });

  it("AC-4 the projects loop finds dead AUTO jobs through jobs_auto_retry, and POST /jobs/:id/retry scans nothing", async () => {
    const p = await newProject();
    await personCall("PUT", `/projects/${p.id}/sections`, { sections: [sec("a")] });
    expect((await personCall("POST", `/projects/${p.id}/state`, { state: "active" })).status).toBe(200);
    const sqls = await statements(() => projectsLoop(env.DB, Date.now()));
    const dead = sqls.filter((q) => /auto_retries <= 3/.test(q));
    expect(dead).toHaveLength(1);
    const { results } = await env.DB.prepare(`EXPLAIN QUERY PLAN ${dead[0]}`).all<{ detail: string }>();
    expect(results.map((r) => r.detail).join("\n")).toMatch(/SEARCH jobs USING INDEX jobs_auto_retry/);
    expect(await tableScans(dead[0])).toEqual([]);
    const { id } = (await (await personCall("POST", "/jobs", jobBody("work"))).json()) as { id: string };
    await env.DB.prepare("UPDATE jobs SET state = 'dead' WHERE id = ?").bind(id).run();
    await expectNoScans("POST /jobs/:id/retry", async () => expect((await personCall("POST", `/jobs/${id}/retry`, {})).status).toBe(200), [/job\.retried|UPDATE jobs SET state = CASE/]);
  });

  it("the Taskmaster's claim, fix, result and reads scan nothing", async () => {
    const d = await deviceWithJob();
    const id = (await env.DB.prepare("SELECT id FROM jobs WHERE lane = 'work' ORDER BY created_at DESC LIMIT 1").first<string>("id"))!;
    const at = new Date(Date.now() - 1000).toISOString();
    await env.DB.batch([
      env.DB.prepare("UPDATE jobs SET state = 'done', closed_at = ? WHERE id = ?").bind(at, id),
      env.DB.prepare("INSERT INTO job_checks (id, job_id, lane, round, trigger, queued_at) VALUES ('qp-check', ?, 'work', 1, 'backlog', ?)").bind(id, at),
    ]);
    await expectNoScans("the Taskmaster's routes", async () => {
      const claim = await deviceCall(d, "POST", "/checks/claim", { idle: true });
      expect(claim.status).toBe(200);
      const { token } = (await claim.json()) as { token: string };
      expect((await deviceCall(d, "POST", "/checks/qp-check/fix", { token, fingerprint: "f", title: "t", evidence: "e", fix_wanted: "w", repo: "owner/plans" })).status).toBe(201);
      const todo = await deviceCall(d, "POST", `/jobs/${id}/owner-todos`, { fingerprint: "f", title: "t", steps: "s", blocks: "b" });
      expect((await deviceCall(d, "POST", "/checks/qp-check/result", { token, outcome: "waits_owner", versions: {}, items: [], cleaned_up: true })).status).toBe(200);
      expect((await personCall("POST", `/owner-todos/${((await todo.json()) as { id: string }).id}/done`, {})).status).toBe(200);
      for (const path of ["/checks", "/owner-todos", `/jobs/${id}/check`]) expect((await personCall("GET", path)).status).toBe(200);
    }, [/UPDATE job_checks SET state = 'checking'/, /INSERT INTO check_fixes/, /FROM owner_todos t JOIN jobs/]);
  });
});
