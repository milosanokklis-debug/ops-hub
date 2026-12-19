/** Contract v3.72: PC timer agents. Person routes edit, revert and run; device routes (step 3) sync and report. */
import { HttpError, json, notFound } from "../http";
import { jsonBody, type Ctx, type Route } from "../router";
import { isPcAgent, text, validateAgentBody } from "../pc-agents";
import { badBody, int, onlyKeys } from "../validate";

const HISTORY_CAP = 50;

interface VersionRow { device_id: string; agent: string; version: number; settings: string; schedule: string; paused: number; changed_by: string; changed_at: string; note: string | null }

const toVersion = (r: VersionRow) => ({ ...r, settings: JSON.parse(r.settings), schedule: JSON.parse(r.schedule), paused: r.paused === 1 });

const conflict = () => new HttpError(409, "version_conflict", "settings changed since base_version; reload and try again");

function ownerOnly(c: Ctx): void {
  if (c.caller.kind !== "person") throw new HttpError(403, "forbidden", "owner route: devices use GET /pc-agents/sync");
}

function target(c: Ctx): [string, string] {
  ownerOnly(c);
  const [device, agent] = c.params;
  if (!isPcAgent(agent)) throw new HttpError(422, "bad_body", "agent must be one of canvas, email, scholarships", "agent");
  return [device, agent];
}

/** Writes version base+1 only while base is the newest version: one statement, so two writers never both win. */
async function writeVersion(c: Ctx, device: string, agent: string, base: number, select: string, binds: unknown[]): Promise<Response> {
  const row = await c.env.DB.prepare(
    `INSERT INTO pc_agent_settings (device_id, agent, version, settings, schedule, paused, changed_by, changed_at, note)
     ${select} AND (SELECT MAX(version) FROM pc_agent_settings WHERE device_id = ?1 AND agent = ?2) = ?3 RETURNING *`,
  ).bind(device, agent, base, ...binds).first<VersionRow>();
  if (row) return json(toVersion(row));
  const any = await c.env.DB.prepare("SELECT 1 FROM pc_agent_settings WHERE device_id = ? AND agent = ? LIMIT 1").bind(device, agent).first();
  if (!any) throw notFound("no settings for this device and agent yet: the PC seeds them on its first sync");
  throw conflict();
}

async function putAgent(c: Ctx): Promise<Response> {
  const [device, agent] = target(c);
  const b = jsonBody(c);
  onlyKeys(b, ["settings", "schedule", "paused", "base_version", "note"]);
  const v = validateAgentBody(agent, b.settings, b.schedule, b.paused);
  const base = int(b.base_version, "base_version", 1);
  const note = b.note === undefined || b.note === null ? null : text(b.note, "note", 500, false);
  return writeVersion(c, device, agent, base, "SELECT ?1, ?2, ?3 + 1, ?4, ?5, ?6, ?7, ?8, ?9 WHERE 1",
    [JSON.stringify(v.settings), JSON.stringify(v.schedule), v.paused ? 1 : 0, c.caller.actor, new Date(c.now).toISOString(), note]);
}

async function revertAgent(c: Ctx): Promise<Response> {
  const [device, agent] = target(c);
  const b = jsonBody(c);
  onlyKeys(b, ["version", "base_version"]);
  const version = int(b.version, "version", 1);
  const base = int(b.base_version, "base_version", 1);
  const exists = await c.env.DB.prepare("SELECT 1 FROM pc_agent_settings WHERE device_id = ? AND agent = ? AND version = ?").bind(device, agent, version).first();
  if (!exists) throw notFound(`no version ${version} for this device and agent`);
  return writeVersion(c, device, agent, base,
    "SELECT device_id, agent, ?3 + 1, settings, schedule, paused, ?5, ?6, 'revert to v' || version FROM pc_agent_settings WHERE device_id = ?1 AND agent = ?2 AND version = ?4",
    [version, c.caller.actor, new Date(c.now).toISOString()]);
}

async function history(c: Ctx): Promise<Response> {
  const [device, agent] = target(c);
  const raw = c.url.searchParams.get("limit");
  const limit = raw === null ? 20 : Number(raw);
  if (!Number.isInteger(limit) || limit < 1) throw badBody("limit must be a whole number >= 1");
  const { results } = await c.env.DB.prepare("SELECT * FROM pc_agent_settings WHERE device_id = ? AND agent = ? ORDER BY version DESC LIMIT ?")
    .bind(device, agent, Math.min(limit, HISTORY_CAP)).all<VersionRow>();
  return json(results.map(toVersion));
}

async function runNow(c: Ctx): Promise<Response> {
  const [device, agent] = target(c);
  const db = c.env.DB;
  const seededRow = await db.prepare("SELECT 1 FROM pc_agent_settings WHERE device_id = ? AND agent = ? LIMIT 1").bind(device, agent).first();
  if (!seededRow) throw notFound("no such timer agent on this device");
  // The partial unique index keeps one pending or claimed request per (device, agent): a second press returns it.
  await db.prepare("INSERT OR IGNORE INTO pc_agent_run_requests (id, device_id, agent, state, created_by, created_at) VALUES (?, ?, ?, 'pending', ?, ?)")
    .bind(crypto.randomUUID(), device, agent, c.caller.actor, new Date(c.now).toISOString()).run();
  const row = await db.prepare("SELECT * FROM pc_agent_run_requests WHERE device_id = ? AND agent = ? AND state IN ('pending', 'claimed')").bind(device, agent).first();
  return json(row);
}

interface ListRow extends VersionRow {
  device_name: string;
  applied_version: number | null; next_run_at: string | null; timer_state: string | null; reported_at: string | null;
  last_success_at: string | null; last_error_at: string | null; last_error: string | null;
  req_id: string | null; req_state: string | null; req_created_by: string | null; req_created_at: string | null;
}

/** Driven from the status rows (one per seeded agent), so each agent costs a few index seeks, never the history. */
async function listAgents(c: Ctx): Promise<Response> {
  ownerOnly(c);
  const { results } = await c.env.DB.prepare(
    `SELECT s.*, d.name AS device_name, st.applied_version, st.next_run_at, st.timer_state, st.reported_at,
       f.last_success_at, f.last_error_at, f.last_error,
       q.id AS req_id, q.state AS req_state, q.created_by AS req_created_by, q.created_at AS req_created_at
     FROM pc_agent_status st
     JOIN pc_agent_settings s ON s.device_id = st.device_id AND s.agent = st.agent
       AND s.version = (SELECT MAX(version) FROM pc_agent_settings WHERE device_id = st.device_id AND agent = st.agent)
     JOIN devices d ON d.id = st.device_id
     LEFT JOIN feed_health f ON f.device_id = st.device_id AND f.feed = st.agent
     LEFT JOIN pc_agent_run_requests q ON q.device_id = st.device_id AND q.agent = st.agent AND q.state IN ('pending', 'claimed')
     ORDER BY d.name, st.device_id, st.agent`,
  ).all<ListRow>();
  return json(results.map((r) => ({
    ...toVersion(r),
    device_name: r.device_name,
    status: r.reported_at === null ? null : { applied_version: r.applied_version, next_run_at: r.next_run_at, timer_state: r.timer_state, reported_at: r.reported_at },
    feed_health: r.last_success_at === null && r.last_error_at === null ? null : { last_success_at: r.last_success_at, last_error_at: r.last_error_at, last_error: r.last_error },
    run_request: r.req_id === null ? null : { id: r.req_id, state: r.req_state, created_by: r.req_created_by, created_at: r.req_created_at },
  })));
}

const BOTH = ["person", "device"] as const;

export const pcAgentRoutes: Route[] = [
  { method: "GET", pattern: /^\/pc-agents$/, bases: [...BOTH], handler: listAgents },
  { method: "PUT", pattern: /^\/pc-agents\/([^/]+)\/([^/]+)$/, bases: [...BOTH], handler: putAgent },
  { method: "GET", pattern: /^\/pc-agents\/([^/]+)\/([^/]+)\/history$/, bases: [...BOTH], handler: history },
  { method: "POST", pattern: /^\/pc-agents\/([^/]+)\/([^/]+)\/revert$/, bases: [...BOTH], handler: revertAgent },
  { method: "POST", pattern: /^\/pc-agents\/([^/]+)\/([^/]+)\/run$/, bases: [...BOTH], handler: runNow },
];
