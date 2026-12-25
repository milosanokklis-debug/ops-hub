/** v3.42: the auditors' backend: registry and kill switch, self-tests, findings, fix jobs and sweep reports. */
import { fixPurpose, placeJob, type Purpose } from "../boards";
import { iso } from "../time";
import { eventFor, newToken } from "../events";
import { assertHubRepos } from "../hub-repos";
import { HttpError, json, notFound } from "../http";
import { jsonBody, type Ctx, type Route } from "../router";
import { badBody, bool, oneOf, onlyKeys, relatedRepos, repoName, reqStr, str } from "../validate";
import { AGENTS, forbidden, JOB_DATA, MODES, oneJob, ownerTurnOnly, READ_STATE } from "./jobs/shared";
import { assertAdmin } from "./admin";
import { asConsole, inProject } from "./console-jobs";

const AUDITOR_KEYS = ["agent-audit", "agent-improver", "hub-audit", "hub-improver", "lane-sweep"] as const;
export const CADENCE_MS = { hourly: 3600_000, daily: 86_400_000, weekly: 7 * 86_400_000, monthly: 30 * 86_400_000 } as const;
export type Cadence = keyof typeof CADENCE_MS;
const CADENCES = Object.keys(CADENCE_MS) as Cadence[];
/** A job (an auditor's, or a run's) is running while its state is not one of these; a cancel is stored as failed. */
export const FINISHED = "('done', 'dead', 'failed')";
const KILL_SWITCH = "auditors_kill_switch";
/** The repos each audit job works on: the first is the job's repo, the rest are related. */
export const AUDIT_REPOS: Record<string, string[]> = {
  "agent-audit": ["milosanokklis-debug/ops-controller"],
  "agent-improver": ["milosanokklis-debug/ops-controller"],
  "hub-audit": ["milosanokklis-debug/ops-controller", "milosanokklis-debug/ops-hub"],
  "hub-improver": ["milosanokklis-debug/ops-controller", "milosanokklis-debug/ops-hub"],
};

export interface AuditorRow {
  key: string; enabled: number; cadence: Cadence; targets: string | null; last_run_at: string | null; next_run_at: string | null; current_target: string | null;
  selftest_state: string | null; selftest_at: string | null; selftest_details: string | null; last_skip_reason: string | null; last_skip_at: string | null;
}

/** v3.42: a person only (no device, no console turn); 403 forbidden otherwise. */
function assertOwner(c: Ctx): void {
  const k = c.caller;
  if (k.kind !== "person" || k.console || k.turnToken !== undefined) throw forbidden("only the owner changes the auditors");
}

/**
 * SQL on improvement_agents `a`, no binds: why the auditor cannot start now (kill_switch, disabled, selftest_failed,
 * job_open, first that holds), or NULL when it may. The one rule for run_now, sweep commands and the minute loop.
 */
export const BLOCKED_REASON = `CASE
  WHEN EXISTS (SELECT 1 FROM kv WHERE key = '${KILL_SWITCH}' AND value = '1') THEN 'kill_switch'
  WHEN a.enabled = 0 THEN 'disabled'
  WHEN a.selftest_state IS 'failed' THEN 'selftest_failed'
  WHEN EXISTS (SELECT 1 FROM jobs WHERE auditor = a.key AND state NOT IN ${FINISHED}) THEN 'job_open' END`;
const BLOCKED_TEXT: Record<string, string> = {
  kill_switch: "the auditors' kill switch is on",
  disabled: "the auditor is disabled: enable it first",
  selftest_failed: "its self-test is failing: rerun the self-test (opsctl audit selftest) first",
  job_open: "one of its jobs is still open",
};

/** 409 bad_state with a detail starting `<reason>:` when the auditor cannot start now; 404 for an unknown key. */
export async function assertAuditorMayRun(db: D1Database, key: string): Promise<void> {
  const row = await db.prepare(`SELECT ${BLOCKED_REASON} AS reason FROM improvement_agents a WHERE a.key = ?`).bind(key).first<{ reason: string | null }>();
  if (!row) throw notFound(`no auditor ${key}`);
  if (row.reason) throw conflict(`${row.reason}: ${BLOCKED_TEXT[row.reason]}`);
}

const killSwitchStatement = (db: D1Database) => db.prepare(`SELECT value FROM kv WHERE key = '${KILL_SWITCH}'`);

async function killSwitchOn(db: D1Database): Promise<boolean> {
  return (await killSwitchStatement(db).first<{ value: string }>())?.value === "1";
}

interface ApprovedJob {
  id: string; repo: string; related: string[]; title: string; prompt: string; handoff: string; brief: string; agent: string; tier: string; mode: string;
  auditor: string | null; key: string; actor: string; at: string; token: string; purpose: Purpose; test_target?: string; owner_approval?: boolean;
}

/**
 * v3.42: an audit or fix job: a hub-lane v3 job in AUTO drive, inserted straight into `approved` (path `.`), with its
 * job.created event; with `owner_approval`, a PLAN-drive job in `awaiting_approval` that only the owner approves. The insert happens only while `guard` (SQL with binds `gb`) holds and the idempotency key is new.
 */
export function approvedJobInsert(db: D1Database, j: ApprovedJob, guard = "1", gb: unknown[] = []): D1PreparedStatement[] {
  const { priority, standing_board } = placeJob({ lane: "hub", projectId: null, purpose: j.purpose });
  return [
    db.prepare(
      `INSERT INTO jobs (id, lane, repo, path, title, prompt, idempotency_key, state, attempts, created_at, updated_at, wtoken, flow, related_repos, created_by, drive,
         handoff, handoff_at, brief, agent, tier, mode, auditor, test_target, priority, standing_board)
       SELECT ?, 'hub', ?, '.', ?, ?, ?, ?, 0, ?, ?, ?, 'v3', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE ${guard} ON CONFLICT (idempotency_key) DO NOTHING`,
    ).bind(j.id, j.repo, j.title, j.prompt, j.key, j.owner_approval ? "awaiting_approval" : "approved", j.at, j.at, j.token, JSON.stringify(j.related), j.actor,
      j.owner_approval ? "plan" : "auto", j.handoff, j.at, j.brief, j.agent, j.tier, j.mode, j.auditor,
      j.test_target ?? null, priority, standing_board, ...gb),
    eventFor(db, "jobs", j.token, { at: j.at, actor: j.actor, type: "job.created" }, JOB_DATA),
  ];
}

const conflict = (detail: string) => new HttpError(409, "bad_state", detail);
const parse = (v: string | null): unknown => (v === null ? null : JSON.parse(v));

const SWEEP_STATS_DAYS = 7;
interface SweepStats {
  runs: number; last_run_at: string | null; scheduled: number; early: number; manual: number; freed_count: number; freed_mb: number;
  mem_before: number | null; mem_after: number | null; swap_before: number | null; swap_after: number | null;
}
interface Stats { fix_jobs_started: number; fix_jobs_merged: number; cost_usd: number; fix_cost_usd: number; findings_open: number }

async function auditorList(db: D1Database) {
  const [rows, running, kill, sweepStats] = await db.batch([
    db.prepare(
      `SELECT a.*,
         (SELECT count(*) FROM findings f WHERE f.auditor = a.key AND f.fix_job_id IS NOT NULL) AS fix_jobs_started,
         (SELECT count(*) FROM findings f WHERE f.auditor = a.key AND EXISTS (SELECT 1 FROM jobs j WHERE j.id = f.fix_job_id AND j.state = 'done')) AS fix_jobs_merged,
         (SELECT COALESCE(sum(cost_usd), 0) FROM usage_daily WHERE agent = a.key) AS cost_usd,
         (SELECT COALESCE(sum(cost_usd), 0) FROM agent_runs WHERE job_id IN (SELECT fix_job_id FROM findings WHERE auditor = a.key)) AS fix_cost_usd,
         (SELECT count(*) FROM findings f WHERE f.auditor = a.key AND f.state = 'open') AS findings_open
       FROM improvement_agents a ORDER BY key`,
    ),
    db.prepare(`SELECT auditor, min(id) AS id, max(test_target IS NOT NULL) AS test FROM jobs WHERE auditor IS NOT NULL AND state NOT IN ${FINISHED} GROUP BY auditor`),
    killSwitchStatement(db),
    db.prepare(
      `SELECT g.*, l.mem_before, l.mem_after, l.swap_before, l.swap_after
       FROM (SELECT count(*) AS runs, max(created_at) AS last_run_at, sum(trigger IS 'scheduled') AS scheduled, sum(trigger IS 'early') AS early,
               sum(trigger IS 'manual') AS manual, COALESCE(sum(freed_count), 0) AS freed_count, COALESCE(sum(freed_mb), 0) AS freed_mb
             FROM sweeps WHERE dry_run = 0 AND created_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-${SWEEP_STATS_DAYS} days')) g
       LEFT JOIN sweeps l ON l.id = (SELECT id FROM sweeps WHERE dry_run = 0 ORDER BY created_at DESC, id DESC LIMIT 1)`,
    ),
  ]);
  const s = (sweepStats.results as SweepStats[])[0];
  const sweep = s.runs ? { ...s, period_days: SWEEP_STATS_DAYS } : null;
  const runningBy = new Map((running.results as { auditor: string; id: string; test: number }[]).map((r) => [r.auditor, r]));
  return {
    kill_switch: (kill.results as { value: string }[])[0]?.value === "1",
    auditors: (rows.results as unknown as (AuditorRow & Stats)[]).map((a) => ({
      key: a.key, enabled: a.enabled === 1, cadence: a.cadence, targets: parse(a.targets), last_run_at: a.last_run_at, next_run_at: a.next_run_at,
      current_target: runningBy.has(a.key) ? a.current_target : null, last_skip_reason: a.last_skip_reason, last_skip_at: a.last_skip_at, running_job_id: runningBy.get(a.key)?.id ?? null, running_test: runningBy.get(a.key)?.test === 1,
      selftest: { state: a.selftest_state, at: a.selftest_at, details: parse(a.selftest_details) },
      stats: { fix_jobs_started: a.fix_jobs_started, fix_jobs_merged: a.fix_jobs_merged, cost_usd: a.cost_usd, fix_cost_usd: a.fix_cost_usd, findings_open: a.findings_open,
        sweep: a.key === "lane-sweep" ? sweep : null },
    })),
  };
}

async function oneAuditor(db: D1Database, key: string) {
  return json((await auditorList(db)).auditors.find((a) => a.key === key));
}

async function auditorRow(db: D1Database, key: string): Promise<AuditorRow> {
  const row = await db.prepare("SELECT * FROM improvement_agents WHERE key = ?").bind(key).first<AuditorRow>();
  if (!row) throw notFound(`no auditor ${key}`);
  return row;
}

async function patchAll(c: Ctx): Promise<Response> {
  assertOwner(c);
  const b = jsonBody(c);
  onlyKeys(b, ["kill_switch"]);
  const on = bool(b.kill_switch, "kill_switch");
  await c.env.DB.prepare("INSERT INTO kv (key, value) VALUES (?1, ?2) ON CONFLICT (key) DO UPDATE SET value = ?2").bind(KILL_SWITCH, on ? "1" : "0").run();
  return json(await auditorList(c.env.DB));
}

async function patchOne(c: Ctx): Promise<Response> {
  assertOwner(c);
  const [key] = c.params;
  const b = jsonBody(c);
  onlyKeys(b, ["enabled", "cadence", "run_now"]);
  const enabled = b.enabled === undefined ? null : bool(b.enabled, "enabled");
  const cadence = b.cadence === undefined ? null : oneOf(b.cadence, "cadence", CADENCES);
  if (b.run_now !== undefined && b.run_now !== true) throw badBody("run_now must be true");
  const db = c.env.DB;
  if (b.run_now === true) await assertAuditorMayRun(db, key);
  const cur = await auditorRow(db, key);
  const now = iso(c.now);
  const cad = cadence ?? cur.cadence;
  let next = cur.next_run_at;
  if (cadence && cur.last_run_at) next = iso(Date.parse(cur.last_run_at) + CADENCE_MS[cad]);
  if (b.run_now === true || (enabled && next === null)) next = now;
  const clear = b.run_now === true ? 1 : 0;
  await db.prepare(`UPDATE improvement_agents SET enabled = COALESCE(?, enabled), cadence = ?, next_run_at = ?, updated_at = ?,
      last_skip_reason = IIF(?5, NULL, last_skip_reason), last_skip_at = IIF(?5, NULL, last_skip_at) WHERE key = ?6`)
    .bind(enabled === null ? null : Number(enabled), cad, next, now, clear, key).run();
  return oneAuditor(db, key);
}

/** SQL with one bind, the auditor key: a test run may start (the checks of assertTestMayRun). */
const TEST_GUARD = `NOT EXISTS (SELECT 1 FROM kv WHERE key = '${KILL_SWITCH}' AND value = '1')
  AND EXISTS (SELECT 1 FROM improvement_agents WHERE key = ? AND selftest_state IS NOT 'failed')
  AND NOT EXISTS (SELECT 1 FROM jobs WHERE auditor IS NOT NULL AND state NOT IN ${FINISHED})`;

async function assertTestMayRun(db: D1Database, key: string): Promise<void> {
  if (await killSwitchOn(db)) throw conflict("the auditors' kill switch is on");
  if ((await auditorRow(db, key)).selftest_state === "failed") throw conflict("self-test is failing: rerun the self-test (opsctl audit selftest) first");
  const open = await db.prepare(`SELECT id FROM jobs WHERE auditor IS NOT NULL AND state NOT IN ${FINISHED} LIMIT 1`).first<{ id: string }>();
  if (open) throw conflict(`audit job ${open.id} is still running: one audit job at a time`);
}

/** v3.65: the owner, or any lane's console in a live owner turn (acting as console:<lane>); 403 otherwise. */
async function ownerOrConsoleOwnerTurn(c: Ctx): Promise<Ctx> {
  if (c.caller.kind !== "device" || c.caller.turnToken === undefined) {
    assertOwner(c);
    return c;
  }
  const cc = await asConsole(c);
  ownerTurnOnly(cc, "starts an audit test run");
  inProject(cc, null);
  return cc;
}

/** v3.65: exactly one of `target`, `targets` (1-30) or `all: true` -> [jobs.test_target, its title text]. */
function testTargets(b: Record<string, unknown>): [string, string] {
  if (["target", "targets", "all"].filter((k) => b[k] !== undefined).length > 1)
    throw new HttpError(400, "bad_request", "send exactly one of target, targets or all");
  if (b.all !== undefined) {
    if (b.all !== true) throw badBody("all must be true");
    return ["*", "all targets"];
  }
  if (b.targets !== undefined) {
    if (!Array.isArray(b.targets) || b.targets.length < 1 || b.targets.length > 30) throw badBody("targets must be an array of 1-30 strings");
    const list = b.targets.map((t, i) => reqStr(t, `targets[${i}]`, 300));
    if (list.some((t) => t.includes("\n"))) throw badBody("a target may not contain a newline");
    return [list.join("\n"), list.length === 1 ? list[0] : `${list.length} targets`];
  }
  const target = reqStr(b.target, "target", 300);
  return [target, target];
}

/** v3.49: a one-shot audit job on its target(s) (v3.65: a list or all); the auditor's schedule is not touched. */
async function postTest(c: Ctx): Promise<Response> {
  c = await ownerOrConsoleOwnerTurn(c);
  const [key] = c.params;
  const repos = Object.hasOwn(AUDIT_REPOS, key) ? AUDIT_REPOS[key] : undefined;
  if (!repos) throw new HttpError(400, "bad_request", `only ${Object.keys(AUDIT_REPOS).join(", ")} have a test run`);
  const b = jsonBody(c);
  onlyKeys(b, ["target", "targets", "all"]);
  const [target, label] = testTargets(b);
  const db = c.env.DB;
  await assertHubRepos(db, "hub", repos);
  const id = crypto.randomUUID();
  const title = `Audit test: ${key} on ${label}`;
  const [ins] = await db.batch(approvedJobInsert(db, {
    id, repo: repos[0], related: repos.slice(1), title, prompt: title, handoff: title, brief: title, agent: key, tier: "opus", mode: "light",
    auditor: key, key: `audit-test:${key}:${id}`, actor: c.caller.actor, at: iso(c.now), token: newToken(), purpose: "audit", test_target: target,
  }, TEST_GUARD, [key]));
  if (ins.meta.changes === 0) {
    await assertTestMayRun(db, key);
    throw conflict("another audit job started at the same time: try again");
  }
  return json(await oneJob(db, id), 201);
}

async function selftest(c: Ctx): Promise<Response> {
  assertAdmin(c);
  const [key] = c.params;
  const b = jsonBody(c);
  onlyKeys(b, ["passed", "details"]);
  const passed = bool(b.passed, "passed");
  const details = optObject(b.details, "details");
  const db = c.env.DB;
  await auditorRow(db, key);
  const now = iso(c.now);
  await db.prepare("UPDATE improvement_agents SET selftest_state = ?, selftest_at = ?, selftest_details = ?, updated_at = ? WHERE key = ?")
    .bind(passed ? "passed" : "failed", now, details, now, key).run();
  return oneAuditor(db, key);
}

const SWEEP_NUMS = ["freed_count", "freed_mb", "mem_before", "mem_after", "swap_before", "swap_after"] as const;

function optNum(v: unknown, name: string): number | null {
  if (v === undefined || v === null) return null;
  if (typeof v !== "number" || !Number.isFinite(v) || v < 0) throw badBody(`${name} must be a number >= 0`);
  return v;
}

function optObject(v: unknown, name: string): string | null {
  if (v === undefined || v === null) return null;
  if (typeof v !== "object" || Array.isArray(v)) throw badBody(`${name} must be an object`);
  return JSON.stringify(v);
}

/**
 * v3.42: a sweep report from a device of any lane (its own) or the owner (naming device_id). A report naming its
 * running sweep command also finishes that command, with the report as its result.
 */
async function postSweep(c: Ctx): Promise<Response> {
  const k = c.caller;
  if (k.console || k.turnToken !== undefined) throw forbidden("a console turn cannot report a sweep");
  const b = jsonBody(c);
  onlyKeys(b, ["command_id", "dry_run", ...SWEEP_NUMS, "details", ...(k.kind === "person" ? ["device_id"] : [])]);
  const device = k.deviceId ?? reqStr(b.device_id, "device_id", 200);
  const command = b.command_id === undefined || b.command_id === null ? null : reqStr(b.command_id, "command_id", 200);
  const dry = bool(b.dry_run, "dry_run");
  const nums = SWEEP_NUMS.map((n) => optNum(b[n], n));
  const details = optObject(b.details, "details");
  const db = c.env.DB;
  if (!(await db.prepare("SELECT 1 FROM devices WHERE id = ?").bind(device).first())) throw notFound(`no device ${device}`);
  const now = iso(c.now);
  const row = await db.prepare(`INSERT INTO sweeps (device_id, command_id, dry_run, ${SWEEP_NUMS.join(", ")}, details, created_at, trigger)
    VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, (SELECT reason FROM commands WHERE id = ?2 AND device_id = ?1 AND kind = 'sweep')) RETURNING *`)
    .bind(device, command, Number(dry), ...nums, details, now).first<SweepRow>();
  const report = sweepOf(row!);
  await db.prepare("UPDATE commands SET state = 'done', finished_at = ?, result = ? WHERE id = ? AND device_id = ? AND kind = 'sweep' AND state = 'running'")
    .bind(now, JSON.stringify(report), command, device).run();
  return json(report, 201);
}

interface SweepRow { dry_run: number; details: string | null }
const sweepOf = (r: SweepRow) => ({ ...r, dry_run: r.dry_run === 1, details: parse(r.details) });

async function listSweeps(c: Ctx): Promise<Response> {
  assertAdmin(c);
  const q = c.url.searchParams;
  const limit = q.has("limit") ? Number(q.get("limit")) : 50;
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw badBody("limit must be an integer from 1 to 200");
  const { results } = await c.env.DB.prepare("SELECT * FROM sweeps WHERE ?1 IS NULL OR device_id = ?1 ORDER BY created_at DESC, id DESC LIMIT ?2")
    .bind(q.get("device"), limit).all<SweepRow>();
  return json({ sweeps: results.map(sweepOf) });
}

const METRICS = ["cost_usd", "num_turns", "duration_ms", "tokens", "failure_rate"] as const;
/** SQL on findings `f`: its fix job is open or merged (any state but dead or failed), and not a PLAN job the owner sent back. */
const FIX_HELD = `EXISTS (SELECT 1 FROM jobs j WHERE j.id = f.fix_job_id AND j.state NOT IN ('dead', 'failed')
  AND NOT (j.drive = 'plan' AND j.state IN ('draft', 'qualifying', 'needs_answers')))`;
const LIST_CAP = 200;

const duplicate = (detail: string) => new HttpError(409, "duplicate", detail);

function metricBody(v: unknown): string | null {
  if (v === undefined || v === null) return null;
  if (typeof v !== "object" || Array.isArray(v)) throw badBody("metric must be an object");
  const m = v as Record<string, unknown>;
  onlyKeys(m, ["name", "agent", "repo", "role"]);
  const out: Record<string, string> = { name: oneOf(m.name, "metric.name", METRICS) };
  for (const k of ["agent", "repo", "role"]) if (m[k] !== undefined) out[k] = reqStr(m[k], `metric.${k}`, 500);
  return JSON.stringify(out);
}

async function knownAuditor(db: D1Database, v: unknown): Promise<string> {
  const key = reqStr(v, "auditor", 100);
  if (!(await db.prepare("SELECT 1 FROM improvement_agents WHERE key = ?").bind(key).first())) throw badBody(`auditor must be one of ${AUDITOR_KEYS.join(", ")}`);
  return key;
}

interface FindingRow { id: string; auditor: string; metric: string | null; fix_job_id: string | null; proof?: string | null }
const findingOf = (r: FindingRow) => ({ ...r, metric: parse(r.metric), proof: parse(r.proof ?? null) });
const PROOF_MAX = 4000;
const text = (v: unknown) => typeof v === "string";
const num = (v: unknown) => typeof v === "number" && Number.isFinite(v);
const PROOF_ITEMS: Record<string, (i: Record<string, unknown>) => boolean> = {
  cmd: (i) => text(i.command) && Number.isInteger(i.exit),
  ref: (i) => text(i.ref),
  metric: (i) => text(i.name) && num(i.before) && (i.after === undefined || num(i.after)),
  link: (i) => text(i.url),
};

/** v3.82: a proof (of a finding, or v3.97 of a check's item), 1 to 10 items of kind cmd, ref, metric or link, at most PROOF_MAX characters as JSON. */
export function proofBody(v: unknown): string {
  if (v === undefined || v === null) throw new HttpError(422, "proof_required", "proof is required: 1 to 10 items of kind cmd, ref, metric or link", "proof");
  const s = JSON.stringify(v);
  if (s.length > PROOF_MAX) throw new HttpError(422, "proof_too_large", `proof is ${s.length} characters, at most ${PROOF_MAX}`, "proof");
  const item = (i: unknown) => {
    if (typeof i !== "object" || i === null || Array.isArray(i)) return false;
    const r = i as Record<string, unknown>;
    return Object.hasOwn(PROOF_ITEMS, String(r.kind)) && PROOF_ITEMS[String(r.kind)](r) && (r.excerpt === undefined || text(r.excerpt));
  };
  if (!Array.isArray(v) || v.length < 1 || v.length > 10 || !v.every(item)) throw badBody("proof must be a list of 1 to 10 items: cmd (command, exit), ref (ref), metric (name, before, after?) or link (url), excerpt text");
  return s;
}

async function postFinding(c: Ctx): Promise<Response> {
  assertAdmin(c);
  const b = jsonBody(c);
  onlyKeys(b, ["auditor", "target", "kind", "fingerprint", "summary", "metric", "baseline", "proof"]);
  const db = c.env.DB;
  const f = {
    auditor: await knownAuditor(db, b.auditor),
    target: reqStr(b.target, "target", 500),
    kind: reqStr(b.kind, "kind", 100),
    fingerprint: reqStr(b.fingerprint, "fingerprint", 500),
    summary: reqStr(b.summary, "summary", 10_000),
    metric: metricBody(b.metric),
    baseline: b.baseline === undefined || b.baseline === null ? null : finite(b.baseline, "baseline"),
    proof: proofBody(b.proof),
  };
  const held = await db.prepare(`SELECT f.id, f.fix_job_id FROM findings f WHERE f.fingerprint = ? AND ${FIX_HELD} LIMIT 1`).bind(f.fingerprint).first<FindingRow>();
  if (held) throw duplicate(`finding ${held.id} already has fix job ${held.fix_job_id}`);
  const now = iso(c.now);
  const open = await db.prepare("SELECT * FROM findings WHERE fingerprint = ? AND state = 'open' AND fix_job_id IS NULL ORDER BY created_at LIMIT 1").bind(f.fingerprint).first<FindingRow>();
  if (open && open.proof == null) {
    const proven = await db.prepare("UPDATE findings SET proof = ?, updated_at = ? WHERE id = ? AND proof IS NULL RETURNING *").bind(f.proof, now, open.id).first<FindingRow>();
    return json(findingOf(proven ?? open));
  }
  if (open) return json(findingOf(open));
  const row = await db.prepare(
    `INSERT INTO findings (id, auditor, target, kind, fingerprint, summary, metric, baseline, proof, created_by, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`,
  ).bind(crypto.randomUUID(), f.auditor, f.target, f.kind, f.fingerprint, f.summary, f.metric, f.baseline, f.proof, c.caller.actor, now, now).first<FindingRow>();
  return json(findingOf(row!), 201);
}

function finite(v: unknown, name: string): number {
  if (typeof v !== "number" || !Number.isFinite(v)) throw badBody(`${name} must be a number`);
  return v;
}

async function listFindings(c: Ctx): Promise<Response> {
  assertAdmin(c);
  const q = c.url.searchParams;
  const target = q.get("target");
  const auditor = q.get("auditor");
  const state = q.get("state");
  const db = c.env.DB;
  const [rows, tnotes] = await db.batch([
    db.prepare(
      `SELECT f.*, j.id AS j_id, (SELECT ${READ_STATE} FROM jobs WHERE id = f.fix_job_id) AS j_state, j.pr_url AS j_pr_url, j.pr_urls AS j_pr_urls
       FROM findings f LEFT JOIN jobs j ON j.id = f.fix_job_id
       WHERE (?1 IS NULL OR f.target = ?1) AND (?2 IS NULL OR f.auditor = ?2) AND (?3 IS NULL OR f.state = ?3)
       ORDER BY f.created_at DESC, f.rowid DESC LIMIT ${LIST_CAP}`,
    ).bind(target, auditor, state),
    db.prepare(`SELECT * FROM target_notes WHERE (?1 IS NULL OR target = ?1) AND (?2 IS NULL OR auditor = ?2) ORDER BY created_at DESC, id DESC LIMIT ${LIST_CAP}`)
      .bind(target, auditor),
  ]);
  type Joined = FindingRow & { j_id: string | null; j_state: string; j_pr_url: string | null; j_pr_urls: string | null };
  const list = rows.results as unknown as Joined[];
  const { results: notes } = await db.prepare("SELECT * FROM finding_notes WHERE finding_id IN (SELECT value FROM json_each(?)) ORDER BY created_at, id")
    .bind(JSON.stringify(list.map((r) => r.id))).all<{ finding_id: string }>();
  return json({
    findings: list.map(({ j_id, j_state, j_pr_url, j_pr_urls, ...f }) => ({
      ...findingOf(f),
      notes: notes.filter((x) => x.finding_id === f.id),
      fix_job: j_id === null ? null : { id: j_id, state: j_state, pr_url: j_pr_url, pr_urls: j_pr_urls === null ? [] : JSON.parse(j_pr_urls) },
    })),
    target_notes: tnotes.results,
  });
}

async function postNote(c: Ctx): Promise<Response> {
  assertAdmin(c);
  const b = jsonBody(c);
  onlyKeys(b, ["text"]);
  const text = reqStr(b.text, "text", 10_000);
  const row = await c.env.DB.prepare("INSERT INTO finding_notes (finding_id, text, actor, created_at) SELECT id, ?, ?, ? FROM findings WHERE id = ? RETURNING *")
    .bind(text, c.caller.actor, iso(c.now), c.params[0]).first();
  if (!row) throw notFound("no such finding");
  return json(row, 201);
}

async function postTargetNote(c: Ctx): Promise<Response> {
  assertAdmin(c);
  const b = jsonBody(c);
  onlyKeys(b, ["auditor", "target", "text"]);
  const db = c.env.DB;
  const auditor = await knownAuditor(db, b.auditor);
  const row = await db.prepare("INSERT INTO target_notes (auditor, target, text, actor, created_at) VALUES (?, ?, ?, ?, ?) RETURNING *")
    .bind(auditor, reqStr(b.target, "target", 500), reqStr(b.text, "text", 10_000), c.caller.actor, iso(c.now)).first();
  return json(row, 201);
}

/**
 * v3.42: a fix job for a finding: validated like qualify, then created approved in AUTO drive on the hub lane.
 * `approval: "owner"`: created in awaiting_approval, PLAN drive, for the owner to approve.
 */
async function postFix(c: Ctx): Promise<Response> {
  assertAdmin(c);
  const b = jsonBody(c);
  onlyKeys(b, ["repo", "related_repos", "title", "prompt", "handoff", "brief", "agent", "tier", "mode", "approval", "dry_run"]);
  const repo = repoName(b.repo, "repo");
  const related = b.related_repos === undefined ? [] : relatedRepos(b.related_repos, repo);
  const title = reqStr(b.title, "title", 1000);
  const j = {
    repo, related, title,
    prompt: reqStr(b.prompt, "prompt", 100_000),
    handoff: reqStr(b.handoff, "handoff", 100_000),
    brief: (str(b.brief, "brief", { optional: true, max: 2000 }) as string | undefined) ?? title.slice(0, 2000),
    agent: oneOf(b.agent, "agent", AGENTS),
    tier: oneOf(b.tier, "tier", ["opus", "sonnet"] as const),
    mode: b.mode === undefined ? "light" : oneOf(b.mode, "mode", MODES),
  };
  if (b.approval !== undefined) oneOf(b.approval, "approval", ["owner"] as const);
  const owner = b.approval !== undefined;
  const dry = b.dry_run === undefined ? false : bool(b.dry_run, "dry_run");
  const db = c.env.DB;
  const [id] = c.params;
  const f = await db.prepare(`SELECT f.id, f.auditor, f.fix_job_id, f.proof, ${FIX_HELD} AS held FROM findings f WHERE f.id = ?`).bind(id).first<FindingRow & { held: number }>();
  if (!f && !dry) throw notFound("no such finding");
  if (f && f.proof === null) throw new HttpError(409, "finding_unproven", `finding ${id} has no proof: file it again with a proof`);
  await assertHubRepos(db, "hub", [repo, ...related]);
  if (f?.held) throw duplicate(`finding ${id} already has fix job ${f.fix_job_id}`);
  const tries = await db.prepare("SELECT count(*) AS n FROM jobs WHERE substr(idempotency_key, 1, length(?1)) = ?1").bind(`finding:${id}:fix:`).first<{ n: number }>();
  const key = `finding:${id}:fix:${tries!.n + 1}`;
  const now = iso(c.now);
  const purpose = fixPurpose(f?.auditor);
  if (dry) {
    const { priority, standing_board } = placeJob({ lane: "hub", projectId: null, purpose });
    return json({ dry_run: true, job: {
      lane: "hub", flow: "v3", state: owner ? "awaiting_approval" : "approved", drive: owner ? "plan" : "auto", path: ".", ...j, related_repos: related, repos: [repo, ...related],
      created_by: c.caller.actor, idempotency_key: key, auditor: null, priority, board_id: standing_board,
    }, ...(f ? {} : { finding: null }) });
  }
  const token = newToken();
  const jobId = crypto.randomUUID();
  await db.batch([
    ...approvedJobInsert(db, { id: jobId, ...j, owner_approval: owner, auditor: null, key, actor: c.caller.actor, at: now, token, purpose },
      `EXISTS (SELECT 1 FROM findings f WHERE f.id = ? AND NOT ${FIX_HELD})`, [id]),
    db.prepare("UPDATE findings SET fix_job_id = ?, state = 'fixing', updated_at = ? WHERE id = ? AND EXISTS (SELECT 1 FROM jobs WHERE wtoken = ?)")
      .bind(jobId, now, id, token),
  ]);
  const row = await db.prepare("SELECT * FROM findings WHERE id = ?").bind(id).first<FindingRow>();
  if (row!.fix_job_id !== jobId) throw duplicate(`finding ${id} already has fix job ${row!.fix_job_id}`);
  return json({ finding: findingOf(row!), job: await oneJob(db, jobId) }, 201);
}

const BOTH = ["device", "person"] as const;

export const auditorRoutes: Route[] = [
  { method: "GET", pattern: /^\/admin\/auditors$/, bases: [...BOTH], handler: async (c) => { assertAdmin(c); return json(await auditorList(c.env.DB)); } },
  { method: "PATCH", pattern: /^\/admin\/auditors$/, bases: [...BOTH], handler: patchAll },
  { method: "PATCH", pattern: /^\/admin\/auditors\/([^/]+)$/, bases: [...BOTH], handler: patchOne },
  { method: "POST", pattern: /^\/admin\/auditors\/([^/]+)\/selftest$/, bases: [...BOTH], handler: selftest },
  { method: "POST", pattern: /^\/admin\/auditors\/([^/]+)\/test$/, bases: [...BOTH], handler: postTest },
  { method: "POST", pattern: /^\/admin\/sweeps$/, bases: [...BOTH], handler: postSweep },
  { method: "GET", pattern: /^\/admin\/sweeps$/, bases: [...BOTH], handler: listSweeps },
  { method: "POST", pattern: /^\/admin\/findings$/, bases: [...BOTH], handler: postFinding },
  { method: "GET", pattern: /^\/admin\/findings$/, bases: [...BOTH], handler: listFindings },
  { method: "POST", pattern: /^\/admin\/findings\/([^/]+)\/notes$/, bases: [...BOTH], handler: postNote },
  { method: "POST", pattern: /^\/admin\/findings\/([^/]+)\/fix$/, bases: [...BOTH], handler: postFix },
  { method: "POST", pattern: /^\/admin\/target-notes$/, bases: [...BOTH], handler: postTargetNote },
];
