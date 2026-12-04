/** v3.42: the auditors' backend: registry and kill switch, self-tests, findings, fix jobs and sweep reports. */
import { iso } from "../time";
import { eventFor } from "../events";
import { json, notFound } from "../http";
import { jsonBody, type Ctx, type Route } from "../router";
import { badBody, bool, oneOf, onlyKeys } from "../validate";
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

const BOTH = ["device", "person"] as const;

export const auditorRoutes: Route[] = [
  { method: "GET", pattern: /^\/admin\/auditors$/, bases: [...BOTH], handler: async (c) => { assertAdmin(c); return json(await auditorList(c.env.DB)); } },
  { method: "PATCH", pattern: /^\/admin\/auditors$/, bases: [...BOTH], handler: patchAll },
  { method: "PATCH", pattern: /^\/admin\/auditors\/([^/]+)$/, bases: [...BOTH], handler: patchOne },
  { method: "POST", pattern: /^\/admin\/auditors\/([^/]+)\/selftest$/, bases: [...BOTH], handler: selftest },
];
