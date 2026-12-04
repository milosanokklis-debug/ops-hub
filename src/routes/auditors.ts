/** v3.42: the auditors' backend: registry and kill switch, self-tests, findings, fix jobs and sweep reports. */
import { iso } from "../time";
import { eventFor } from "../events";
import { json, notFound } from "../http";
import { jsonBody, type Ctx, type Route } from "../router";
import { badBody, bool, oneOf, onlyKeys, reqStr } from "../validate";
import { forbidden, JOB_DATA } from "./jobs/shared";
import { assertAdmin } from "./admin";

export const AUDITOR_KEYS = ["agent-audit", "hub-audit", "lane-sweep"] as const;
export const CADENCE_MS = { hourly: 3600_000, daily: 86_400_000, weekly: 7 * 86_400_000, monthly: 30 * 86_400_000 } as const;
export type Cadence = keyof typeof CADENCE_MS;
const CADENCES = Object.keys(CADENCE_MS) as Cadence[];
/** A job of an auditor is running while its state is not one of these. */
export const FINISHED = "('done', 'dead', 'failed')";
export const KILL_SWITCH = "auditors_kill_switch";

export interface AuditorRow {
  key: string; enabled: number; cadence: Cadence; targets: string | null; last_run_at: string | null; next_run_at: string | null; current_target: string | null;
  selftest_state: string | null; selftest_at: string | null; selftest_details: string | null;
}

/** v3.42: a person only (no device, no console turn); 403 forbidden otherwise. */
function assertOwner(c: Ctx): void {
  const k = c.caller;
  if (k.kind !== "person" || k.console || k.turnToken !== undefined) throw forbidden("only the owner changes the auditors");
}

export async function killSwitchOn(db: D1Database): Promise<boolean> {
  return (await db.prepare(`SELECT value FROM kv WHERE key = '${KILL_SWITCH}'`).first<{ value: string }>())?.value === "1";
}

export interface ApprovedJob {
  id: string; repo: string; related: string[]; title: string; prompt: string; handoff: string; brief: string; agent: string; tier: string; mode: string;
  auditor: string | null; key: string; actor: string; at: string; token: string;
}

/**
 * v3.42: an audit or fix job: a hub-lane v3 job in AUTO drive, inserted straight into `approved` (path `.`), with its
 * job.created event. The insert happens only while `guard` (SQL with binds `gb`) holds and the idempotency key is new.
 */
export function approvedJobInsert(db: D1Database, j: ApprovedJob, guard = "1", gb: unknown[] = []): D1PreparedStatement[] {
  return [
    db.prepare(
      `INSERT INTO jobs (id, lane, repo, path, title, prompt, idempotency_key, state, attempts, created_at, updated_at, wtoken, flow, related_repos, created_by, drive,
         handoff, brief, agent, tier, mode, auditor)
       SELECT ?, 'hub', ?, '.', ?, ?, ?, 'approved', 0, ?, ?, ?, 'v3', ?, ?, 'auto', ?, ?, ?, ?, ?, ? WHERE ${guard} ON CONFLICT (idempotency_key) DO NOTHING`,
    ).bind(j.id, j.repo, j.title, j.prompt, j.key, j.at, j.at, j.token, JSON.stringify(j.related), j.actor, j.handoff, j.brief, j.agent, j.tier, j.mode, j.auditor, ...gb),
    eventFor(db, "jobs", j.token, { at: j.at, actor: j.actor, type: "job.created" }, JOB_DATA),
  ];
}

const parse = (v: string | null): unknown => (v === null ? null : JSON.parse(v));

async function auditorList(db: D1Database) {
  const [rows, running] = await db.batch([
    db.prepare("SELECT * FROM improvement_agents ORDER BY key"),
    db.prepare(`SELECT auditor, min(id) AS id FROM jobs WHERE auditor IS NOT NULL AND state NOT IN ${FINISHED} GROUP BY auditor`),
  ]);
  const runningBy = new Map((running.results as { auditor: string; id: string }[]).map((r) => [r.auditor, r.id]));
  return {
    kill_switch: await killSwitchOn(db),
    auditors: (rows.results as unknown as AuditorRow[]).map((a) => ({
      key: a.key, enabled: a.enabled === 1, cadence: a.cadence, targets: parse(a.targets), last_run_at: a.last_run_at, next_run_at: a.next_run_at,
      current_target: a.current_target, running_job_id: runningBy.get(a.key) ?? null,
      selftest: { state: a.selftest_state, at: a.selftest_at, details: parse(a.selftest_details) },
      stats: { fix_jobs_started: 0, fix_jobs_merged: 0, cost_usd: 0, fix_cost_usd: 0, findings_open: 0 },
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
  const cur = await auditorRow(db, key);
  const now = iso(c.now);
  const cad = cadence ?? cur.cadence;
  let next = cur.next_run_at;
  if (cadence && cur.last_run_at) next = iso(Date.parse(cur.last_run_at) + CADENCE_MS[cad]);
  if (b.run_now === true || (enabled && next === null)) next = now;
  await db.prepare("UPDATE improvement_agents SET enabled = COALESCE(?, enabled), cadence = ?, next_run_at = ?, updated_at = ? WHERE key = ?")
    .bind(enabled === null ? null : Number(enabled), cad, next, now, key).run();
  return oneAuditor(db, key);
}

async function selftest(c: Ctx): Promise<Response> {
  assertAdmin(c);
  const [key] = c.params;
  const b = jsonBody(c);
  onlyKeys(b, ["passed", "details"]);
  const passed = bool(b.passed, "passed");
  if (b.details !== undefined && (!b.details || typeof b.details !== "object" || Array.isArray(b.details))) throw badBody("details must be an object");
  const db = c.env.DB;
  await auditorRow(db, key);
  const now = iso(c.now);
  await db.prepare("UPDATE improvement_agents SET selftest_state = ?, selftest_at = ?, selftest_details = ?, updated_at = ? WHERE key = ?")
    .bind(passed ? "passed" : "failed", now, b.details === undefined ? null : JSON.stringify(b.details), now, key).run();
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
  const [ins] = await db.batch([
    db.prepare(`INSERT INTO sweeps (device_id, command_id, dry_run, ${SWEEP_NUMS.join(", ")}, details, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`)
      .bind(device, command, Number(dry), ...nums, details, now),
    db.prepare("UPDATE commands SET state = 'done', finished_at = ?, result = ? WHERE id = ? AND device_id = ? AND kind = 'sweep' AND state = 'running'")
      .bind(now, JSON.stringify({ sweep: true, dry_run: dry }), command, device),
  ]);
  const id = (ins.results[0] as { id: number }).id;
  return json(sweepOf((await db.prepare("SELECT * FROM sweeps WHERE id = ?").bind(id).first<SweepRow>())!), 201);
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

const BOTH = ["device", "person"] as const;

export const auditorRoutes: Route[] = [
  { method: "GET", pattern: /^\/admin\/auditors$/, bases: [...BOTH], handler: async (c) => { assertAdmin(c); return json(await auditorList(c.env.DB)); } },
  { method: "PATCH", pattern: /^\/admin\/auditors$/, bases: [...BOTH], handler: patchAll },
  { method: "PATCH", pattern: /^\/admin\/auditors\/([^/]+)$/, bases: [...BOTH], handler: patchOne },
  { method: "POST", pattern: /^\/admin\/auditors\/([^/]+)\/selftest$/, bases: [...BOTH], handler: selftest },
  { method: "POST", pattern: /^\/admin\/sweeps$/, bases: [...BOTH], handler: postSweep },
  { method: "GET", pattern: /^\/admin\/sweeps$/, bases: [...BOTH], handler: listSweeps },
];
