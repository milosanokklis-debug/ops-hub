import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { beforeAll, describe, expect, it, vi } from "vitest";
import budget from "../budget/d1-budget.json";
import { countingDb } from "../src/d1-budget";
import { hashTurnToken } from "../src/auth";
import worker from "../src/index";
import { hubLoops } from "../src/tick";
import { DEVICES, seedBudgetDb, seedHourIntake, seedManagedMode, seedOldRuns } from "./budget-seed";
import { conciergeToken, consoleCall, consoleTurn, resetConsoles } from "./console-helpers";
import { makeDevice, personCall, personReq, deviceReq, type TestDevice } from "./helpers";

interface Entry { name: string; runs_per_day: number; max_rows_read: number; note: string; allow_scan?: string[]; one_off_max_rows_read?: number; one_off_max_rounds?: number }
interface Budget { daily_limit: number; ci_headroom: number; seed: Parameters<typeof seedBudgetDb>[2]; entries: Entry[] }

const UPDATE_RESULT = {
  command_id: null, trigger: "timer", device: "agent@pc", status: "ok", started_at: "2026-11-28T10:00:00Z",
  finished_at: "2026-11-28T10:01:00Z", repos: [], steps: [], summary: "no-op", instance: "default",
  versions: { default: { "ops-controller": "b" } },
};

// Minute 0 of the current UTC day: every gated loop (5-minute, 15-minute, hourly) runs, and the seeded rows do not
// shift with the hour of the day (the rollup reads from yesterday 00:00 UTC, so an hour-relative seed grew after ~22:00).
const NOW = Math.floor(Date.now() / 86_400_000) * 86_400_000;
const LARGE = new Set(Object.keys((budget as Budget).seed));

/** Runs fn against env with a counting, SQL-recording DB; returns the rows read, every SQL text prepared and the batch count. */
async function measure(fn: (e: Env) => Promise<unknown>): Promise<{ rows: number; sqls: string[]; batches: number }> {
  const sqls: string[] = [];
  let batches = 0;
  const recording = new Proxy(env.DB, {
    get(t, p) {
      if (p === "prepare") return (sql: string) => { sqls.push(sql); return t.prepare(sql); };
      if (p === "batch") return (stmts: D1PreparedStatement[]) => { batches++; return t.batch(stmts); };
      const v = Reflect.get(t, p);
      return typeof v === "function" ? v.bind(t) : v;
    },
  });
  const { db, counter } = countingDb(recording);
  await fn({ ...env, DB: db });
  return { rows: counter.rows_read, sqls, batches };
}

const NOT_ALIAS = new Set(["where", "join", "left", "inner", "cross", "on", "order", "group", "limit", "set", "using", "union", "as"]);

/** Plan findings: `scan:<table>` (a full scan of a large table without an index) or `correlated:<table>` (a correlated
 * scalar subquery that reads a large table, run once per outer row). */
export async function planFindings(db: D1Database, sql: string, large: Set<string>): Promise<string[]> {
  const alias = new Map<string, string>();
  for (const m of sql.matchAll(/\b(?:FROM|JOIN|UPDATE|INTO)\s+(\w+)(?:\s+(?:AS\s+)?(\w+))?/gi)) {
    alias.set(m[1], m[1]);
    if (m[2] && !NOT_ALIAS.has(m[2].toLowerCase())) alias.set(m[2], m[1]);
  }
  // The plan only, so every parameter is bound to null.
  const numbered = [...sql.matchAll(/\?(\d+)/g)].map((m) => Number(m[1]));
  const params = numbered.length ? Math.max(...numbered) : (sql.match(/\?/g) ?? []).length;
  const { results } = await db.prepare(`EXPLAIN QUERY PLAN ${sql}`).bind(...Array(params).fill(null)).all<{ id: number; parent: number; detail: string }>();
  const tableOf = (detail: string) => {
    const m = /^(?:SCAN|SEARCH) (\w+)/.exec(detail);
    return m ? alias.get(m[1]) ?? m[1] : null;
  };
  const out = new Set<string>();
  const correlated = new Set<number>();
  for (const r of results) {
    if (r.detail.startsWith("CORRELATED SCALAR SUBQUERY") || correlated.has(r.parent)) correlated.add(r.id);
    const t = tableOf(r.detail);
    if (!t || !large.has(t)) continue;
    if (r.detail.startsWith("SCAN ") && !r.detail.includes(" USING ")) out.add(`scan:${t}`);
    if (correlated.has(r.parent)) out.add(`correlated:${t}`);
  }
  return [...out];
}

async function check(e: Entry, run: (env: Env) => Promise<unknown>) {
  const { rows, sqls } = await measure(run);
  console.log(`d1-budget ${e.name}: ${rows} rows read (bound ${e.max_rows_read})`);
  expect(rows, `${e.name} read ${rows} rows, over its bound ${e.max_rows_read} in budget/d1-budget.json`).toBeLessThanOrEqual(e.max_rows_read);
  await checkPlans(e, sqls);
}

async function checkPlans(e: Entry, sqls: string[]) {
  const found = new Set<string>();
  for (const sql of new Set(sqls)) for (const f of await planFindings(env.DB, sql, LARGE)) found.add(f);
  const allowed = new Set(e.allow_scan ?? []);
  expect([...found].filter((f) => !allowed.has(f)), `${e.name}: query plan findings not in its allow_scan`).toEqual([]);
}

const b = budget as Budget;
const loops = b.entries.filter((e) => e.name.startsWith("loop:"));
const PRUNE = loops.find((e) => e.name === "loop:prune")!;
const HOUR = 3_600_000;
/** v3.122: the reports of all four consoles in one run of loop:report; that loop's own entry is a run with none due. */
const DUE = b.entries.find((e) => e.name === "status reports (4 due)")!;
const endpoints = b.entries.filter((e) => !e.name.startsWith("loop:") && e !== DUE);
let work: TestDevice;
let hub: TestDevice;

/** v3.77: an AUTO work project at the done gate (a plan job, three sections with done jobs), seeded uncounted just
 * before its finish request; its entry comes last so no earlier entry reads it. */
async function seedAutoProject(id: string): Promise<void> {
  const at = new Date(NOW).toISOString();
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO projects (id, lane, title, proposal, drive, state, repos, idempotency_key, created_by, created_at, updated_at, verify_requested_at)
      VALUES (?1, 'work', 'Auto', 'p', 'auto', 'active', '["o/repo1"]', ?1, 'seed', ?2, ?2, ?2)`).bind(id, at),
    ...[1, 2, 3, 4].map((i) => env.DB.prepare(`INSERT INTO jobs (id, lane, repo, path, title, prompt, idempotency_key, state, created_at, updated_at, flow, handoff, project_id, project_role)
      VALUES (?1, 'work', 'o/repo1', '.', 'Auto', 'p', ?1, 'done', ?2, ?2, 'v3', '# handoff', ?3, ?4)`).bind(`${id}-${i}`, at, id, i === 4 ? "plan" : "section")),
    ...[1, 2, 3].map((i) => env.DB.prepare(`INSERT INTO project_sections (id, project_id, key, position, title, summary, repo, job_id, tries, created_at, updated_at)
      VALUES (?1, ?2, ?3, ?4, 'S', 's', 'o/repo1', ?5, 1, ?6, ?6)`).bind(`${id}-s${i}`, id, `s${i}`, i, `${id}-${i}`, at)),
  ]);
}

/** v3.86: the claim's worst case, every approved job of the lane on an excluded repo (20, a full day's backlog),
 * seeded uncounted just before its request; its entry comes just before the finish entry so no earlier entry reads it. */
async function seedApprovedBacklog(): Promise<void> {
  const at = new Date(NOW).toISOString();
  await env.DB.batch(Array.from({ length: 20 }, (_, i) => env.DB.prepare(
    `INSERT INTO jobs (id, lane, repo, path, title, prompt, idempotency_key, state, created_at, updated_at, flow, handoff, agent, tier, mode, branch)
     VALUES (?1, 'work', ?2, '.', 'Backlog', 'p', ?1, 'approved', ?3, ?3, 'v3', '# handoff', 'ops-builder', 'opus', 'light', ?1)`,
  ).bind(`backlog-${i}`, `o/repo${i % 12}`, at)));
}

/** v3.97: the Taskmaster's claim at its worst: 200 waiting checks after 24 runs today. */
async function seedChecks(): Promise<void> {
  const at = new Date(NOW).toISOString();
  await env.DB.batch(Array.from({ length: 224 }, (_, i) => [
    env.DB.prepare(`INSERT INTO jobs (id, lane, repo, path, title, prompt, idempotency_key, state, created_at, updated_at, closed_at, flow, handoff)
      VALUES (?1, 'work', 'o/repo1', '.', 'Check', 'p', ?1, 'done', ?2, ?2, ?2, 'v3', '# handoff')`).bind(`check-${i}`, at),
    env.DB.prepare(`INSERT INTO job_checks (id, job_id, lane, round, trigger, state, outcome, tries, queued_at, claimed_at) VALUES (?1, ?1, 'work', 1, 'backlog', ?2, ?3, ?4, ?5, ?6)`)
      .bind(`check-${i}`, i < 200 ? "waiting" : "settled", i < 200 ? null : "confirmed", i < 200 ? 0 : 1, at, i < 200 ? null : at),
  ]).flat());
}

/** v3.97: every list of GET /checks and GET /owner-todos over its cap of 100 per lane and state, and job check-0 after two
 * fix rounds; seeded uncounted by the first list entry, so the claim before it does not read it. */
async function seedCheckLists(): Promise<void> {
  const at = new Date(NOW).toISOString();
  const jobs = "FROM jobs j CROSS JOIN json_each(?2) s WHERE j.id LIKE 'job-%' AND CAST(substr(j.id, 5) AS INTEGER) <= 330";
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO job_checks (id, job_id, lane, round, trigger, state, outcome, queued_at)
      SELECT 'list-' || s.value || j.id, j.id, j.lane, 1 + s.key, 'done', s.value, CASE s.value WHEN 'settled' THEN 'confirmed' END, ?1 ${jobs}`).bind(at, '["settled","waiting"]'),
    env.DB.prepare(`INSERT INTO owner_todos (id, lane, job_id, fingerprint, title, steps, blocks, state, created_by, created_at)
      SELECT 'todo-' || s.value || j.id, j.lane, j.id, s.value, 't', 's', 'b', s.value, 'seed', ?1 ${jobs}`).bind(at, '["open","done","dismissed"]'),
    ...[2, 3].map((round) => env.DB.prepare("INSERT INTO job_checks (id, job_id, lane, round, trigger, state, outcome, queued_at) VALUES (?1, 'check-0', 'work', ?2, 'fix_done', 'settled', 'problems', ?3)").bind(`check-0-${round}`, round, at)),
    ...[2, 3].flatMap((round) => [1, 2, 3].map((n) => env.DB.prepare("INSERT INTO check_fixes (id, check_id, job_id, fix_job_id, fingerprint, created, recheck_due, created_at) VALUES (?1, ?2, 'check-0', ?3, ?1, 1, 0, ?4)")
      .bind(`fix-${round}-${n}`, `check-0-${round}`, `job-${round * 10 + n}`, at))),
    env.DB.prepare("INSERT INTO owner_todos (id, lane, job_id, fingerprint, title, steps, blocks, created_by, created_at) VALUES ('check-0-todo', 'work', 'check-0', 'f', 't', 's', 'b', 'seed', ?)").bind(at),
  ]);
}

/** v3.97: a write of the Taskmaster on its running check, of a finished job with one merged PR. */
const CHECK_WRITES: Record<string, Record<string, unknown>> = {
  release: { reason: "the run ended", failed: true },
  result: {
    outcome: "confirmed", versions: { "o/repo1": "0123456789abcdef" }, cleaned_up: true,
    items: [{ title: "it works", kind: "e2e", status: "pass", where: "live", proof: [{ kind: "cmd", command: "opsctl status", exit: 0 }] }],
  },
  fix: { fingerprint: "budget", title: "It fails", evidence: "ran it", fix_wanted: "fix it", repo: "o/repo1" },
};
async function checkWrite(what: string): Promise<Request> {
  const id = `check-write-${what}`;
  const url = `https://github.com/o/repo1/pull/${id.length}`;
  const at = new Date(NOW).toISOString();
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO jobs (id, lane, repo, path, title, prompt, idempotency_key, state, created_at, updated_at, closed_at, flow, handoff, pr_urls)
      VALUES (?1, 'work', 'o/repo1', '.', 'Check', 'p', ?1, 'done', ?2, ?2, ?2, 'v3', '# handoff', json_array(?3))`).bind(id, at, url),
    env.DB.prepare("INSERT INTO job_prs (url, job_id, repo, lane, opened_at, state) VALUES (?, ?, 'o/repo1', 'work', ?, 'merged')").bind(url, id, at),
    env.DB.prepare(`INSERT INTO job_checks (id, job_id, lane, round, trigger, state, tries, queued_at, claimed_at, job_closed_at, token_hash, lease_expires_at)
      VALUES (?1, ?1, 'work', 1, 'done', 'checking', 2, ?2, ?2, ?2, ?3, ?4)`).bind(id, at, await hashTurnToken("budget"), new Date(Date.now() + HOUR).toISOString()),
  ]);
  return deviceReq(work, "POST", `/checks/${id}/${what}`, { token: "budget", ...CHECK_WRITES[what] });
}

/** v3.114: three open proposals with four jobs of evidence each, beside 30 decided ones; seed-prop-1 is the one posted to. */
async function efficiencyRequest(method: string, path: string): Promise<Request> {
  const at = new Date(NOW).toISOString();
  await env.DB.batch([
    env.DB.prepare(`INSERT OR IGNORE INTO efficiency_proposals (id, cause, board_id, title, state, decided_at, created_at)
      SELECT 'seed-prop-' || value, 'slow:o/repo1:ops-builder:' || (value % 3), 'agent-improvement', 'Slow', CASE WHEN value <= 3 THEN 'open' ELSE 'dismissed' END,
        CASE WHEN value > 3 THEN '2026-01-01T00:00:00.000Z' END, ?1 FROM json_each(?2)`).bind(at, JSON.stringify(Array.from({ length: 33 }, (_, i) => i + 1))),
    env.DB.prepare(`INSERT OR IGNORE INTO efficiency_evidence (proposal_id, job_id, at, text, excess_minutes, excess_usd)
      SELECT p.id, 'job-' || value, ?1, 'took 200 min', 140, 2.5 FROM efficiency_proposals p, json_each('[1, 2, 3, 4]')`).bind(at),
  ]);
  if (method === "GET") return deviceReq(hub, method, path);
  if (path.endsWith("/decide")) return deviceReq(hub, method, path.replace("{id}", "seed-prop-2"), { decision: "accept", reason: "budget", fix_job_id: "job-1301" });
  return deviceReq(work, method, path, { cause: "slow:o/repo1:ops-builder:1", board_id: "agent-improvement", title: "Slow", job_id: "job-100", evidence: "took 200 min", excess_minutes: 140, excess_usd: 2.5 });
}

const HALF_DONE_PR = "https://github.com/o/repo1/pull/1";
/** v3.122: every lane at its worst for a status report: 100 jobs finished today, and 5 stuck jobs on as many boards as the lane has, each with 60 entries of its manager on other jobs. */
async function seedReports(): Promise<void> {
  const at = new Date(NOW - HOUR).toISOString();
  const n = (k: number) => JSON.stringify(Array.from({ length: k }, (_, i) => i));
  const columns = "INSERT INTO jobs (id, lane, repo, path, title, prompt, idempotency_key, state, created_at, updated_at, closed_at, flow, project_id, project_role, standing_board)";
  await env.DB.batch(["personal", "work", "hub"].flatMap((lane) => [
    env.DB.prepare(`INSERT INTO projects (id, lane, title, proposal, drive, state, mode, goal, repos, idempotency_key, created_by, created_at, updated_at)
      SELECT 'report-' || ?1 || value, ?1, 'P', 'p', 'auto', 'active', 'managed', 'g', '[]', 'report-' || ?1 || value, 'seed', ?2, ?2 FROM json_each(?3)`).bind(lane, at, n(4)),
    env.DB.prepare(`${columns} SELECT 'report-done-' || ?1 || value, ?1, 'o/r', '.', 'Done', 'p', 'report-done-' || ?1 || value, 'done', ?2, ?2, ?2, 'v3', NULL, NULL, 'general-' || ?1 FROM json_each(?3)`).bind(lane, at, n(101)),
    env.DB.prepare(`${columns} SELECT 'report-dead-' || ?1 || value, ?1, 'o/r', '.', 'Dead', 'p', 'report-dead-' || ?1 || value, 'dead', ?2, ?2, ?2, 'v3',
      CASE WHEN value < 4 THEN 'report-' || ?1 || value END, CASE WHEN value < 4 THEN 'change' END, CASE WHEN value = 4 THEN 'general-' || ?1 END FROM json_each(?3)`).bind(lane, at, n(5)),
    env.DB.prepare("INSERT INTO project_changes (project_id, kind, text, actor, created_at) SELECT 'report-' || ?1 || p.value, 'note', 'manager: note: x', 'x', ?2 FROM json_each(?3) p, json_each(?4)").bind(lane, at, n(4), n(60)),
    env.DB.prepare("INSERT INTO board_entries (board_id, kind, text, actor, created_at) SELECT 'general-' || ?1, 'log', 'manager: note: x', 'x', ?2 FROM json_each(?3)").bind(lane, at, n(60)),
  ]));
}

/** v3.98: a done job with one PR merged and one open, beside 200 unsettled PRs of cancelled jobs. */
async function seedHalfDone(): Promise<string> {
  const id = crypto.randomUUID();
  const at = new Date(NOW).toISOString();
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO jobs (id, lane, repo, path, title, prompt, idempotency_key, state, created_at, updated_at, closed_at, flow, handoff, pr_url)
      VALUES (?1, 'work', 'o/repo1', '.', 'Half done', 'p', ?1, 'done', ?2, ?2, ?2, 'v3', '# handoff', ?3)`).bind(id, at, HALF_DONE_PR),
    env.DB.prepare("INSERT OR REPLACE INTO job_prs (url, job_id, repo, lane, opened_at, state) VALUES (?, ?, 'o/repo1', 'work', ?, 'open')").bind(HALF_DONE_PR, id, at),
    env.DB.prepare("INSERT OR REPLACE INTO job_prs (url, job_id, repo, lane, opened_at, merged_at, state) VALUES ('https://github.com/o/repo2/pull/2', ?1, 'o/repo2', 'work', ?2, ?2, 'merged')").bind(id, at),
    env.DB.prepare("INSERT INTO events (at, actor, type, subject_id, data) VALUES (?, 'person', 'job.approved', ?, '{\"state\":\"approved\"}')").bind(at, id),
    env.DB.prepare(`INSERT OR IGNORE INTO job_prs (url, job_id, repo, lane, opened_at, closed_at, state)
      SELECT 'https://github.com/o/old/pull/' || value, 'cancelled-' || value, 'o/old', 'work', ?1, ?1, 'closed' FROM json_each(?2)`).bind(at, JSON.stringify(Array.from({ length: 200 }, (_, i) => i + 1))),
  ]);
  return id;
}

/**
 * "GET /d/v1/<path>" is a work-lane device call, "GET /admin/..." a hub-lane device, "GET /d/v1/console/connections" the
 * work-lane console in a live turn, "GET /v1/<path>" a person (the planner).
 */
async function requestFor(name: string): Promise<Request> {
  const [method, path] = name.split(" ");
  if (path.startsWith("/d/v1/admin/")) return deviceReq(hub, method, path.slice(5));
  if (path === "/d/v1/console/connections" || path.startsWith("/d/v1/console/report")) {
    const token = await consoleTurn(work);
    const req = await deviceReq(work, method, path.slice(5), method === "POST" ? { at: "08:00" } : undefined);
    req.headers.set("X-Console-Token", token);
    return req;
  }
  if (name.endsWith("(hub lane, with the concierge)")) return deviceReq(hub, method, path.slice(5));
  if (path.startsWith("/d/v1/concierge/")) {
    const token = await conciergeToken(hub);
    const req = await deviceReq(hub, method, path.slice(5), method === "GET" ? undefined : path.endsWith("/report-time") ? { at: "08:00" } : { text: "status?" });
    req.headers.set("X-Console-Token", token);
    return req;
  }
  if (path === "/v1/projects/{id}/console") {
    const r = await personCall("POST", "/projects", { lane: "work", title: "Budget", proposal: "p", repos: [], idempotency_key: `budget-${crypto.randomUUID()}` });
    const id = ((await r.json()) as { id: string }).id;
    await personCall("POST", `/projects/${id}/console`, {});
    return personReq(method, `/projects/${id}/console`);
  }
  if (path === "/d/v1/console/finish") {
    // v3.88: a turn's worst case for the reply read, its text first and 19 tool messages after it.
    const token = await consoleTurn(work);
    const messages = [{ kind: "text", body: { text: "**Done.** the reply" } }, ...Array.from({ length: 19 }, () => ({ kind: "tool", body: { name: "Bash" } }))];
    const r = await consoleCall(work, "POST", "/console/messages", { messages }, token);
    if (r.status !== 200) throw new Error(`console messages: ${r.status}`);
    const req = await deviceReq(work, method, path.slice(5), { outcome: "done" });
    req.headers.set("X-Console-Token", token);
    return req;
  }
  if (path === "/v1/managed-mode") {
    if (method === "GET") await seedManagedMode(env.DB, NOW);
    return personReq(method, "/managed-mode", method === "PUT" ? { default_mode: "managed", confirm_not_ready: true } : undefined);
  }
  if (path === "/v1/jobs/job-100/flags") return personReq(method, path.slice(3), { kind: "helpmee", reason: "budget" });
  if (path === "/d/v1/queue/claim") {
    await seedApprovedBacklog();
    return deviceReq(work, method, path.slice(5), { stage: "approved", exclude_repos: Array.from({ length: 60 }, (_, i) => `o/repo${i}`) });
  }
  if (path === "/d/v1/questions/{id}/answer") {
    // v3.117: the most rows such an answer reads: the job's last open question, so the job goes back to qualifying.
    const [job, project] = ["plan-question", "plan-question-project"];
    const at = new Date(NOW).toISOString();
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO projects (id, lane, title, proposal, drive, state, mode, goal, repos, idempotency_key, created_by, created_at, updated_at)
        VALUES (?1, 'work', 'Plan', 'p', 'plan', 'active', 'managed', 'g', '["o/repo1"]', ?1, 'seed', ?2, ?2)`).bind(project, at),
      env.DB.prepare(`INSERT INTO jobs (id, lane, repo, path, title, prompt, idempotency_key, state, created_at, updated_at, flow, drive, project_id, project_role)
        VALUES (?1, 'work', 'o/repo1', '.', 'Plan', 'p', ?1, 'needs_answers', ?2, ?2, 'v3', 'plan', ?3, 'section')`).bind(job, at, project),
      env.DB.prepare("INSERT INTO questions (id, job_id, text, asked_at, audience) VALUES (?1, ?1, 'Does not fit: q?', ?2, 'owner')").bind(job, at),
    ]);
    return deviceReq(work, method, `/questions/${job}/answer`, { answer: "build it" });
  }
  if (name.endsWith("/runs (late end)")) return deviceReq(work, method, "/runs", { run_key: "late-run", role: "builder", job_id: "job-100", started_at: new Date(NOW - 72 * HOUR).toISOString(), ended_at: new Date(NOW).toISOString(), cost_usd: 1 });
  if (path === "/d/v1/runs") return deviceReq(work, method, path.slice(5), { run_key: "budget-run", role: "builder", job_id: "job-100", started_at: new Date(NOW).toISOString() });
  if (path === "/d/v1/checks/claim") {
    await personCall("PUT", "/settings", { taskmaster_daily: 25 });
    await seedChecks();
    return deviceReq(work, method, path.slice(5), { idle: true });
  }
  if (path.includes("/efficiency-proposals")) return efficiencyRequest(method, path.slice(5));
  if (path.startsWith("/d/v1/checks/{id}/")) return checkWrite(path.split("/")[5]);
  if (path === "/d/v1/checks") await seedCheckLists();
  if (path.startsWith("/v1/owner-todos/{id}/")) return personReq(method, path.slice(3).replace("{id}", path.endsWith("/done") ? "todo-openjob-5" : "todo-openjob-8"), {});
  if (path.endsWith("/owner-todos") && method === "POST") return deviceReq(work, method, path.slice(5), { fingerprint: "budget", title: "Add the secret", steps: "1. Open the page", blocks: "email" });
  if (path === "/d/v1/prs?unfinished=1") await seedHalfDone();
  if (path === "/d/v1/jobs/{half-done}/reopen") return deviceReq(work, method, `/jobs/${await seedHalfDone()}/reopen`, { reason: "PR open", open_prs: [HALF_DONE_PR] });
  if (path === "/d/v1/jobs/{half-done}/prs/settle") return deviceReq(work, method, `/jobs/${await seedHalfDone()}/prs/settle`, { url: HALF_DONE_PR, state: "merged" });
  if (path.endsWith("/jobs/{half-done}/after-merge")) {
    const id = await seedHalfDone();
    await env.DB.prepare("UPDATE jobs SET state = 'review', closed_at = NULL WHERE id = ?").bind(id).run();
    const body = { items: ["3", "done:2"], reason: "proven after the deploy" };
    if (path.startsWith("/v1/")) return personReq(method, `/jobs/${id}/after-merge`, body);
    const token = await consoleTurn(work);
    const req = await deviceReq(work, method, `/console/jobs/${id}/after-merge`, body);
    req.headers.set("X-Console-Token", token);
    return req;
  }
  if (path.endsWith("/jobs/{half-done}/close-unmet")) {
    const id = await seedHalfDone();
    const follow_up = (await env.DB.prepare("SELECT id FROM jobs WHERE id != ? LIMIT 1").bind(id).first<{ id: string }>())!.id;
    await env.DB.batch([
      env.DB.prepare("UPDATE jobs SET state = 'review', closed_at = NULL, after_merge = '[\"3\"]' WHERE id = ?").bind(id),
      env.DB.prepare("UPDATE job_prs SET state = 'merged' WHERE job_id = ?").bind(id),
    ]);
    const body = { items: ["3"], reason: "the API is gone", follow_up };
    if (path.startsWith("/v1/")) return personReq(method, `/jobs/${id}/close-unmet`, body);
    const token = await consoleTurn(work);
    const req = await deviceReq(work, method, `/console/jobs/${id}/close-unmet`, body);
    req.headers.set("X-Console-Token", token);
    return req;
  }
  if (path === "/d/v1/updates") return deviceReq(work, method, path.slice(5), UPDATE_RESULT);
  if (path === "/d/v1/pc-agents/status") return deviceReq(work, method, path.slice(5), { agents: ["canvas", "email", "scholarships"].map((agent) => ({ agent, applied_version: 1, next_run_at: null, timer_state: "active" })) });
  if (path.endsWith("/finish")) {
    await seedAutoProject(path.split("/")[4]);
    return deviceReq(work, method, path.slice(5), { proof: "PRs merged, CI green, criteria met" });
  }
  if (path.endsWith("/proofs") && method === "POST") return deviceReq(work, method, path.slice(5), { step: "1", kind: "lint", exit_code: 0 });
  if (path === "/d/v1/boards/general-work/log") return deviceReq(work, method, path.slice(5), { text: "manager: retry: budget" });
  if (path === "/v1/boards/general-work/messages") return personReq(method, path.slice(3), { text: "budget" });
  if (path === "/d/v1/boards/messages/{seq}/read") {
    const message = (await (await personCall("POST", "/boards/general-work/messages", { text: "budget" })).json()) as { seq: number };
    return deviceReq(work, method, `/boards/messages/${message.seq}/read`, {});
  }
  if (path.endsWith("/v1/boards/seed-p1/chat")) {
    // The bound holds for a chat, a memory and a log past their limits, with other changes between the manager's.
    const n = JSON.stringify(Array.from({ length: 60 }, (_, i) => i));
    const at = "2026-12-01T10:00:00.000Z";
    await env.DB.batch([
      env.DB.prepare("DELETE FROM board_memory WHERE board_id = 'seed-p1'"),
      env.DB.prepare("INSERT INTO board_entries (board_id, kind, text, actor, created_at, read_at) SELECT 'seed-p1', 'message', 'm', 'x', ?1, ?1 FROM json_each(?2)").bind(at, n),
      env.DB.prepare("INSERT INTO board_memory (board_id, kind, text, actor, created_at) SELECT 'seed-p1', 'open', 't', 'x', ?1 FROM json_each(?2) WHERE value < 30").bind(at, n),
      env.DB.prepare("INSERT INTO project_changes (project_id, kind, text, actor, created_at) SELECT 'seed-p1', 'note', 'manager: note: x', 'x', ?1 FROM json_each(?2)").bind(at, n),
      env.DB.prepare("INSERT INTO project_changes (project_id, kind, text, actor, created_at) SELECT 'seed-p1', 'note', 'other', 'x', ?1 FROM json_each(?2)").bind(at, n),
    ]);
    return path.startsWith("/v1/") ? personReq(method, path.slice(3)) : deviceReq(work, method, path.slice(5));
  }
  if (path === "/d/v1/boards/general-work/replies" || path.startsWith("/d/v1/boards/general-work/memory")) {
    const message = (await (await personCall("POST", "/boards/general-work/messages", { text: "budget" })).json()) as { seq: number };
    if (path.endsWith("/replies")) return deviceReq(work, method, path.slice(5), { reply_to: message.seq, text: "budget" });
    await env.DB.prepare("DELETE FROM board_memory WHERE board_id = 'general-work'").run();
    await env.DB.prepare("INSERT INTO board_memory (board_id, kind, text, actor, created_at) SELECT 'general-work', 'open', 't', 'x', '2026-12-01' FROM json_each(?)").bind(JSON.stringify(Array.from({ length: 29 }, (_, i) => i))).run();
    const id = await env.DB.prepare("SELECT MAX(id) AS id FROM board_memory").first<number>("id");
    if (path.endsWith("/remove")) return deviceReq(work, method, path.slice(5).replace("{id}", String(id)), {});
    return deviceReq(work, method, path.slice(5), { kind: "decision", text: "budget", message_seq: message.seq, ...(name.endsWith("(replaces)") ? { replaces: id } : {}) });
  }
  if (name.endsWith("(manager key)")) {
    await env.DB.prepare(`INSERT INTO jobs (id, lane, repo, path, title, prompt, idempotency_key, state, created_at, updated_at, closed_at, flow, standing_board)
      SELECT 'old-pm-' || value, 'work', 'o/repo1', '.', 'Old fix', 'p', 'pm:general-work:old-' || value, 'done', ?1, ?1, ?1, 'v3', 'general-work' FROM json_each(?2)`)
      .bind(new Date(NOW - 90 * 24 * HOUR).toISOString(), JSON.stringify(Array.from({ length: 1000 }, (_, i) => i))).run();
    return deviceReq(work, method, "/jobs", { lane: "work", path: ".", title: "Fix", prompt: "p", priority: 2, idempotency_key: "pm:general-work:budget" });
  }
  // job-400 is an open job on a standing board of seed-p1's lane.
  if (path === "/v1/jobs/job-400/priority") return personReq(method, path.slice(3), { priority: 0 });
  if (path === "/v1/jobs/job-400/board") return personReq(method, path.slice(3), { board_id: "seed-p1" });
  if (path.includes("/claude-logins/seed-claude")) {
    await env.DB.batch([
      env.DB.prepare("INSERT OR IGNORE INTO commands (id, kind, device_id, state, created_at, created_by, started_at) VALUES ('seed-claude', 'claude_login', ?1, 'running', ?2, 'person:o', ?2)").bind(work.id, new Date(NOW).toISOString()),
      env.DB.prepare("INSERT OR IGNORE INTO claude_logins (device_id, command_id, url) VALUES (?, 'seed-claude', 'https://claude.ai/oauth/authorize')").bind(work.id),
    ]);
    return path.startsWith("/d/") ? deviceReq(work, method, path.slice(5), {}) : personReq(method, path.slice(3));
  }
  if (path.includes("/credentials/seed-credential")) {
    await env.DB.batch([
      env.DB.prepare("INSERT OR IGNORE INTO commands (id, kind, device_id, state, created_at, created_by, started_at) VALUES ('seed-credential', 'credential', ?1, 'running', ?2, 'person:o', ?2)").bind(hub.id, new Date(NOW).toISOString()),
      env.DB.prepare("INSERT OR IGNORE INTO sealed_credentials (device_id, command_id, name, public_key) VALUES (?, 'seed-credential', 'planner-access', 'B')").bind(hub.id),
    ]);
    return path.startsWith("/d/") ? deviceReq(hub, method, path.slice(5), {}) : personReq(method, path.slice(3));
  }
  if (path.endsWith("/branch-repairs") || path === "/v1/branch-repairs/seed-repair-0") {
    const sha = (n: number) => String(n).repeat(40);
    await env.DB.batch([0, 1, 2].map((n) =>
      env.DB.prepare("INSERT OR IGNORE INTO branch_repairs (id, job_id, repo, tip, target, commits, why, device_id, state, created_at, updated_at) VALUES (?, 'job-100', 'o/r', ?, ?, '[]', 'w', ?, ?, ?, ?)")
        .bind(`seed-repair-${n}`, sha(n), sha(n + 3), hub.id, n ? "done" : "open", new Date(NOW).toISOString(), new Date(NOW).toISOString())));
    return personReq(method, path.slice(3));
  }
  if (path === "/d/v1/fast-fixes") {
    const job = (await env.DB.prepare("SELECT id FROM jobs WHERE project_id = 'seed-p1' LIMIT 1").first<{ id: string }>())!.id;
    return deviceReq(work, method, path.slice(5), { job_id: job, repo: "o/repo1", reason: "budget", fast_pr: "https://github.com/o/repo1/pull/9999", fast_sha: "a".repeat(40), starter: "devops" });
  }
  if (path === "/d/v1/fast-fixes/{id}") return deviceReq(work, method, "/fast-fixes/seed-p1-ff-1", { state: "merged" });
  if (path === "/d/v1/connections") return deviceReq(work, method, path.slice(5), { connections: [{ name: `work-${crypto.randomUUID().slice(0, 8)}`, kind: "mcp_server", state: "connected", checked_at: new Date(NOW).toISOString() }] });
  if (path.endsWith("/canvas/login")) return personReq(method, path.slice(3), { label: "school" });
  if (path.startsWith("/d/v1/")) return deviceReq(work, method, path.slice(5), method === "POST" ? { running_jobs: 0, disk_free_gb: 100 } : undefined);
  const at = (ms: number) => new Date(NOW - ms).toISOString();
  return personReq(method, path.slice(3).replace("{since}", at(7 * 86_400_000)).replace("{recent}", at(600_000)));
}

describe("D1 budget (budget/d1-budget.json)", () => {
  beforeAll(async () => {
    await seedBudgetDb(env.DB, NOW, b.seed);
    work = await makeDevice("work");
    hub = await makeDevice("hub");
  });

  it("v3.77: the manager's POST /projects/:id/finish has a budget entry", () => {
    expect(endpoints.map((e) => e.name)).toContain("POST /d/v1/projects/seed-auto/finish");
  });

  it("the Board page's two job reads have budget entries at its page loads", () => {
    const runs = Object.fromEntries(endpoints.map((e) => [e.name, e.runs_per_day]));
    expect(runs["GET /v1/jobs?open=1"]).toBe(60);
    expect(runs["GET /v1/jobs/closed?lane=work&limit=200"]).toBe(300);
  });

  it("v3.99: the Board's project timeline has a budget entry at its opens", () => {
    expect(endpoints.find((e) => e.name.startsWith("GET /v1/jobs/closed?lane=work&group="))?.runs_per_day).toBe(60);
  });

  it("v3.118: both managed-mode routes have a budget entry", () => {
    expect(endpoints.map((e) => e.name)).toEqual(expect.arrayContaining(["GET /v1/managed-mode", "PUT /v1/managed-mode"]));
  });

  it("v3.88: console finish and a HELPMEE flag have budget entries", () => {
    expect(endpoints.map((e) => e.name)).toEqual(expect.arrayContaining(["POST /d/v1/console/finish", "POST /v1/jobs/job-100/flags"]));
  });

  it("d0227580: GET /jobs/history and POST /runs have budget entries", () => {
    expect(endpoints.map((e) => e.name)).toEqual(expect.arrayContaining(["GET /d/v1/jobs/history", "POST /d/v1/runs"]));
  });

  it("e9d46528: the website's history read for its ETAs has a budget entry", () => {
    expect(endpoints.find((e) => e.name === "GET /v1/jobs/history?limit=50")).toMatchObject({ runs_per_day: 8 });
  });

  it("v3.97: every Taskmaster route has a budget entry", () => {
    expect(endpoints.map((e) => e.name)).toEqual(expect.arrayContaining([
      "POST /d/v1/checks/claim", "POST /d/v1/checks/{id}/release", "POST /d/v1/checks/{id}/result", "POST /d/v1/checks/{id}/fix",
      "GET /d/v1/checks", "GET /v1/checks", "GET /v1/owner-todos", "GET /d/v1/jobs/check-0/check", "POST /d/v1/jobs/check-1/owner-todos",
      "POST /v1/owner-todos/{id}/done", "POST /v1/owner-todos/{id}/dismiss",
    ]));
  });

  it("v3.98: the unfinished PRs read, reopen and settle have budget entries, the read at 144 a day per listener", () => {
    const runs = Object.fromEntries(endpoints.map((e) => [e.name, e.runs_per_day]));
    expect(runs["GET /d/v1/prs?unfinished=1"] % 144).toBe(0);
    expect(Object.keys(runs)).toEqual(expect.arrayContaining(["POST /d/v1/jobs/{half-done}/reopen", "POST /d/v1/jobs/{half-done}/prs/settle"]));
  });

  it("f25e64b8: both after-merge routes have a budget entry", () => {
    expect(endpoints.map((e) => e.name)).toEqual(expect.arrayContaining(["POST /v1/jobs/{half-done}/after-merge", "POST /d/v1/console/jobs/{half-done}/after-merge"]));
  });

  it("438a609b: both close-unmet routes have a budget entry", () => {
    expect(endpoints.map((e) => e.name)).toEqual(expect.arrayContaining(["POST /v1/jobs/{half-done}/close-unmet", "POST /d/v1/console/jobs/{half-done}/close-unmet"]));
  });

  it("v3.104: the board reads have budget entries at the website's 30 s poll", () => {
    const runs = Object.fromEntries(endpoints.map((e) => [e.name, e.runs_per_day]));
    expect([runs["GET /v1/boards/seed-p1"], runs["GET /v1/boards/general-work"], runs["GET /v1/boards"]]).toEqual([960, 960, 960]);
  });

  it("v3.104: changing a job's priority and board have budget entries", () => {
    expect(endpoints.map((e) => e.name)).toEqual(expect.arrayContaining(["POST /v1/jobs/job-400/priority", "POST /v1/jobs/job-400/board"]));
  });

  it("v3.109: a manager's job and a read message have budget entries", () => {
    expect(endpoints.map((e) => e.name)).toEqual(expect.arrayContaining(["POST /d/v1/jobs (manager key)", "POST /d/v1/boards/messages/{seq}/read"]));
  });

  it("the website's read of a board's chat has its own budget entry", () => {
    expect(endpoints.find((e) => e.name === "GET /v1/boards/seed-p1/chat")).toMatchObject({ runs_per_day: 300 });
  });

  it("v3.113: the board chat, a reply and a memory item have budget entries", () => {
    expect(endpoints.map((e) => e.name)).toEqual(expect.arrayContaining(["GET /d/v1/boards/seed-p1/chat", "POST /d/v1/boards/general-work/replies", "POST /d/v1/boards/general-work/memory", "POST /d/v1/boards/general-work/memory (replaces)", "POST /d/v1/boards/general-work/memory/{id}/remove"]));
  });

  it("v3.114: the efficiency reads and writes have budget entries", () => {
    expect(endpoints.map((e) => e.name)).toEqual(expect.arrayContaining([
      "GET /d/v1/jobs/history?detail=1", "GET /d/v1/jobs/history?job=job-100", "POST /d/v1/efficiency-proposals",
      "GET /d/v1/efficiency-proposals?state=open", "POST /d/v1/efficiency-proposals/{id}/decide",
    ]));
  });

  it("v3.116: opsctl's reads of a project's mode are counted on the board read, and a managed project's check has its own entry", () => {
    expect(endpoints.find((e) => e.name === "GET /d/v1/boards/seed-p1")).toMatchObject({ runs_per_day: 390, note: expect.stringContaining("90 reads of a project's mode") });
    expect(endpoints.map((e) => e.name)).toContain("GET /d/v1/projects/seed-p1");
  });

  it("v3.117: a device's answer to a Job-planner's question on a PLAN job has a budget entry", () => {
    expect(endpoints.map((e) => e.name)).toContain("POST /d/v1/questions/{id}/answer");
  });

  it("every tick loop has a budget entry", () => {
    const names = hubLoops(env, NOW, () => {}).map(([n]) => `loop:${n}`);
    expect(loops.map((e) => e.name).sort()).toEqual(names.sort());
  });

  it.each(loops.filter((e) => e !== PRUNE))("$name stays within its rows-read bound", async (e) => {
    if (e.name === "loop:runs") await seedOldRuns(env.DB, NOW, b.seed);
    await check(e, async (cenv) => {
      const loop = hubLoops(cenv, NOW, () => {}).find(([n]) => `loop:${n}` === e.name)!;
      await loop[1]();
    });
  });

  // The hourly prune is projected in steady state: the seed's stale backlog is cleared once under its own cap (an hour
  // earlier: the events delete trigger checks 7 days against the real clock), then one hour of heartbeats and events
  // crossing 7 days is seeded at the seed's rates and the next hour's run must stay within max_rows_read.
  it("loop:prune clears the backlog within its one-off cap, then stays within its bound in steady state", async () => {
    const prune = (nowMs: number) => (cenv: Env) => hubLoops(cenv, nowMs, () => {}).find(([n]) => n === "prune")![1]();
    // a669afb0: at most 3 rounds a run, so the seed's backlog drains over a few hourly runs, each within the one-off caps.
    for (let run = 0; run < 3; run++) {
      const backlog = await measure(prune(NOW - HOUR));
      await checkPlans(PRUNE, backlog.sqls);
      expect(backlog.rows, "backlog clear over one_off_max_rows_read").toBeLessThanOrEqual(PRUNE.one_off_max_rows_read!);
      expect(backlog.batches, "backlog clear over one_off_max_rounds").toBeLessThanOrEqual(PRUNE.one_off_max_rounds!);
    }

    const weekAgo = NOW - 7 * 86_400_000;
    const stale = async (table: "heartbeats" | "events", type: string) =>
      (await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE at < ?${type}`).bind(new Date(weekAgo).toISOString()).first<number>("n"))!;
    await seedHourIntake(env.DB, weekAgo, b.seed);
    expect(await stale("heartbeats", "")).toBeGreaterThanOrEqual(Math.floor(b.seed.heartbeats / (7 * 24)));
    expect(await stale("events", " AND type = 'job.renewed'")).toBeGreaterThanOrEqual(Math.floor(b.seed.events / 2 / (14 * 24)));
    await check(PRUNE, prune(NOW));
    expect(await stale("heartbeats", "")).toBeLessThanOrEqual(DEVICES.length);
    expect(await stale("events", " AND type = 'job.renewed'")).toBe(0);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM heartbeat_hourly WHERE hour < ?").bind(new Date(weekAgo).toISOString()).first<number>("n")).toBe(0);
  });

  it.each(endpoints)("$name stays within its rows-read bound", async (e) => {
    await check(e, async (cenv) => {
      const ctx = createExecutionContext();
      const res = await worker.fetch(await requestFor(e.name), cenv, ctx);
      await waitOnExecutionContext(ctx);
      expect(res.status, `${e.name}: ${await res.clone().text()}`).toBeLessThan(300);
    });
  });

  it("v3.114: the bound of the one-day usage summary is 1.25 times a full 24 hours of seeded runs", async () => {
    const e = endpoints.find((x) => x.name === "GET /v1/runs/summary?lane=work&days=1")!;
    vi.useFakeTimers({ toFake: ["Date"], now: NOW }); // the seed ends at 00:00 UTC: later in the day the window holds fewer runs
    try {
      const { rows } = await measure(async (cenv) => {
        const ctx = createExecutionContext();
        expect((await worker.fetch(await requestFor(e.name), cenv, ctx)).status).toBe(200);
        await waitOnExecutionContext(ctx);
      });
      console.log(`d1-budget ${e.name} at 00:00 UTC: ${rows} rows read`);
      expect(rows).toBeGreaterThan(600);
      expect(e.max_rows_read).toBeGreaterThanOrEqual(1.25 * rows);
    } finally {
      vi.useRealTimers();
    }
  });

  it("v3.114: the bound of loop:github covers a day with 150 completed runs on job branches, and its note states them", async () => {
    const e = loops.find((x) => x.name === "loop:github")!;
    const tick = async () => (await measure(async (cenv) => { await hubLoops(cenv, NOW + 60_000, () => {}).find(([n]) => n === "github")![1](); })).rows;
    const idle = await tick();
    const payload = { action: "completed", repository: { full_name: "o/side", default_branch: "main" }, workflow_run: { name: "CI", head_branch: "ops/job-100", conclusion: "success" } };
    await env.DB.batch([
      env.DB.prepare(`UPDATE jobs SET related_repos = '["o/side"]', ci_runs = 0 WHERE id = 'job-100'`),
      env.DB.prepare("INSERT INTO webhook_deliveries (id, event, payload, received_at) VALUES ('budget-ci-run', 'workflow_run', ?, ?)").bind(JSON.stringify(payload), new Date(NOW).toISOString()),
    ]);
    const perRun = (await tick()) - idle;
    expect(await env.DB.prepare("SELECT result FROM webhook_deliveries WHERE id = 'budget-ci-run'").first("result")).toBe("ci_runs");
    expect(await env.DB.prepare("SELECT ci_runs FROM jobs WHERE id = 'job-100'").first("ci_runs")).toBe(1);
    console.log(`d1-budget loop:github: ${idle} rows idle, ${perRun} more per completed run`);
    expect(idle).toBe(0);
    expect(1440 * idle + 150 * perRun).toBeLessThanOrEqual(e.runs_per_day * e.max_rows_read);
    expect(e.note).toContain(`150 completed runs a day on job branches, ${perRun} rows each`);
  });

  // v3.116: the tick that queues a managed project's one check; last, so no entry above reads its project.
  it("loop:projects stays within its one-off bound on the tick a managed project ends", async () => {
    await seedAutoProject("managed-end");
    await env.DB.prepare("UPDATE projects SET mode = 'managed', goal = 'g', verify_requested_at = NULL WHERE id = 'managed-end'").run();
    const e = loops.find((l) => l.name === "loop:projects")!;
    await check({ ...e, max_rows_read: e.one_off_max_rows_read! }, (cenv) => hubLoops(cenv, NOW, () => {}).find(([n]) => n === "projects")![1]());
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM job_checks c JOIN jobs j ON j.id = c.job_id WHERE j.project_id = 'managed-end'").first("n")).toBe(1);
  });

  it("v3.122: a requested report and a change of its time have budget entries", () => {
    expect(endpoints.map((e) => e.name)).toEqual(expect.arrayContaining(["GET /d/v1/console/report", "GET /d/v1/concierge/lanes/work/report", "POST /d/v1/console/report-time", "POST /d/v1/concierge/report-time"]));
  });

  // Near the end: its seed adds jobs, projects and entries to every lane.
  it("v3.122: the reports of all four consoles stay within their bound, each lane at its worst, and so do the runs after them", async () => {
    await seedReports();
    await resetConsoles();
    await env.DB.prepare("INSERT INTO kv (key, value) VALUES ('settings', ?1) ON CONFLICT (key) DO UPDATE SET value = ?1")
      .bind(JSON.stringify({ timezone: "UTC", report_times: { personal: "00:00", work: "00:00", hub: "00:00", concierge: "00:00" } })).run();
    const run = (cenv: Env) => hubLoops(cenv, NOW, () => {}).find(([n]) => n === "report")![1]();
    await check(DUE, run);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM console_messages WHERE json_extract(body, '$.report')").first("n")).toBe(4);
    const { rows } = await measure(run);
    const e = loops.find((l) => l.name === "loop:report")!;
    // A console's time is due for 3 hours, 36 runs a day; every other run reads the settings only.
    console.log(`d1-budget loop:report: ${rows} rows in a run with four reports sent before`);
    expect(36 * rows + (288 - 36)).toBeLessThanOrEqual(e.runs_per_day * e.max_rows_read);
    const lane = endpoints.find((x) => x.name === "GET /d/v1/console/report")!;
    await check(lane, async (cenv) => {
      const ctx = createExecutionContext();
      expect((await worker.fetch(await requestFor(lane.name), cenv, ctx)).status).toBe(200);
      await waitOnExecutionContext(ctx);
    });
  });

  it("self-test: a loop reading every heartbeat fails a bound below its reads and is flagged as a full scan", async () => {
    const e = { name: "loop:selftest", runs_per_day: 1, max_rows_read: 100, note: "" };
    await expect(check(e, (cenv) => cenv.DB.prepare("SELECT * FROM heartbeats").all())).rejects.toThrow(/over its bound/);
    expect(await planFindings(env.DB, "SELECT * FROM heartbeats", LARGE)).toEqual(["scan:heartbeats"]);
  });
});
