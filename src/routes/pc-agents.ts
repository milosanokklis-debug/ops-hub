/** Contract v3.73: PC timer agents. Person routes edit, revert and run; device routes sync, seed and report their own rows. */
import { HttpError, json, notFound } from "../http";
import { jsonBody, type Ctx, type Route } from "../router";
import { isPcAgent, PC_AGENTS, text, validateAgentBody } from "../pc-agents";
import { badBody, bool, int, isoTime, onlyKeys } from "../validate";

const HISTORY_CAP = 50;
/** A claimed run request the PC never reported is done after this; a pending one nobody claimed after a day. */
export const RUN_CLAIMED_TIMEOUT_MS = 2 * 3600_000;
export const RUN_PENDING_TIMEOUT_MS = 24 * 3600_000;
/** A sign-in window closes itself after 10 min, so a login request is over much sooner than a run. */
export const LOGIN_CLAIMED_TIMEOUT_MS = 20 * 60_000;
export const LOGIN_PENDING_TIMEOUT_MS = 10 * 60_000;
const LOGIN_NOT_PICKED_UP = JSON.stringify({ ok: false, note: "timed out: the PC did not pick it up; update ops-qol-agents or run the manual step" });
const LOGIN_NOT_FINISHED = JSON.stringify({ ok: false, note: "timed out: nobody finished the sign-in" });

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

/** The ops-qol-agents Canvas account label rule (`validLabel`). */
const CANVAS_LABEL = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/;

interface RequestRow { id: string; action: string; label: string | null; state: string; result: string | null }

/** Queues a Canvas sign-in for one label; it shares the one active request per (device, canvas) with run now. */
async function canvasLogin(c: Ctx): Promise<Response> {
  ownerOnly(c);
  const [device] = c.params;
  const b = jsonBody(c);
  onlyKeys(b, ["label"]);
  if (typeof b.label !== "string" || !CANVAS_LABEL.test(b.label)) throw new HttpError(422, "bad_body", "label must be 1 to 32 of A-Z, a-z, 0-9, _ and -, starting with a letter or digit", "label");
  const db = c.env.DB;
  const seededRow = await db.prepare("SELECT 1 FROM pc_agent_settings WHERE device_id = ? AND agent = 'canvas' LIMIT 1").bind(device).first();
  if (!seededRow) throw notFound("canvas is not set up on this device");
  await db.prepare("INSERT OR IGNORE INTO pc_agent_run_requests (id, device_id, agent, action, label, state, created_by, created_at) VALUES (?, ?, 'canvas', 'login', ?, 'pending', ?, ?)")
    .bind(crypto.randomUUID(), device, b.label, c.caller.actor, new Date(c.now).toISOString()).run();
  const row = await db.prepare("SELECT * FROM pc_agent_run_requests WHERE device_id = ? AND agent = 'canvas' AND state IN ('pending', 'claimed')").bind(device).first<RequestRow>();
  if (!row) throw new HttpError(409, "busy", "the active Canvas request just finished; try again");
  if (row.action === "login" && row.label === b.label) return json(row);
  return json({ error: "busy", detail: `a Canvas ${row.action} is active on this device`, id: row.id, action: row.action, label: row.label }, 409);
}

async function readRequest(c: Ctx): Promise<Response> {
  ownerOnly(c);
  const row = await c.env.DB.prepare("SELECT * FROM pc_agent_run_requests WHERE id = ?").bind(c.params[0]).first<RequestRow>();
  if (!row) throw notFound("no such request");
  return json({ ...row, result: row.result === null ? null : JSON.parse(row.result) });
}

interface ListRow extends VersionRow {
  device_name: string;
  applied_version: number | null; next_run_at: string | null; timer_state: string | null; reported_at: string | null;
  last_success_at: string | null; last_error_at: string | null; last_error: string | null;
  req_id: string | null; req_state: string | null; req_created_by: string | null; req_created_at: string | null;
  last_run: string | null;
}

/** Driven from the status rows (one per seeded agent), so each agent costs a few index seeks, never the history. */
async function listAgents(c: Ctx): Promise<Response> {
  ownerOnly(c);
  const { results } = await c.env.DB.prepare(
    `SELECT s.*, d.name AS device_name, st.applied_version, st.next_run_at, st.timer_state, st.reported_at,
       f.last_success_at, f.last_error_at, f.last_error,
       q.id AS req_id, q.state AS req_state, q.created_by AS req_created_by, q.created_at AS req_created_at,
       (SELECT json_object('started_at', r.started_at, 'ended_at', r.ended_at, 'outcome', r.outcome) FROM agent_runs r
         WHERE r.agent = 'qol:' || st.agent AND r.device_id = st.device_id ORDER BY r.started_at DESC LIMIT 1) AS last_run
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
    last_run: r.last_run === null ? null : JSON.parse(r.last_run),
    feed_health: r.last_success_at === null && r.last_error_at === null ? null : { last_success_at: r.last_success_at, last_error_at: r.last_error_at, last_error: r.last_error },
    run_request: r.req_id === null ? null : { id: r.req_id, state: r.req_state, created_by: r.req_created_by, created_at: r.req_created_at },
  })));
}

// ---- Device routes: the caller's own rows only ----

/** Times out stale run and login requests (five-minute tick). True when one changed. */
export async function sweepPcAgentRuns(db: D1Database, nowMs: number): Promise<boolean> {
  const ago = (ms: number) => new Date(nowMs - ms).toISOString();
  const r = await db.prepare(`UPDATE pc_agent_run_requests SET state = 'done', finished_at = ?1,
      result = CASE WHEN action = 'run' THEN NULL WHEN state = 'pending' THEN ?6 ELSE ?7 END
    WHERE (action = 'run' AND ((state = 'claimed' AND claimed_at < ?2) OR (state = 'pending' AND created_at < ?3)))
       OR (action = 'login' AND ((state = 'claimed' AND claimed_at < ?4) OR (state = 'pending' AND created_at < ?5)))`)
    .bind(new Date(nowMs).toISOString(), ago(RUN_CLAIMED_TIMEOUT_MS), ago(RUN_PENDING_TIMEOUT_MS),
      ago(LOGIN_CLAIMED_TIMEOUT_MS), ago(LOGIN_PENDING_TIMEOUT_MS), LOGIN_NOT_PICKED_UP, LOGIN_NOT_FINISHED)
    .run();
  return r.meta.changes > 0;
}

const NEWEST = (n: number) => `SELECT * FROM (SELECT * FROM pc_agent_settings WHERE device_id = ?1 AND agent = ?${n} ORDER BY version DESC LIMIT 1)`;

/** The current version of each agent (one primary-key seek each), then the pending run requests claimed in one UPDATE.
 * `?agent=` reads one agent and claims nothing (a feed reading its settings at run start).
 * Login requests go only to a sync that sends `?login=1`, so an older ops-pc never runs one as a timer run.
 * v3.91: `lane` is the device's registered lane; ops-pc keeps its config.json lane in step with it. */
async function deviceSync(c: Ctx): Promise<Response> {
  const dev = c.caller.deviceId!;
  const one = c.url.searchParams.get("agent");
  if (one !== null && !isPcAgent(one)) throw new HttpError(422, "bad_body", `agent must be one of ${PC_AGENTS.join(", ")}`, "agent");
  const agents = one === null ? [...PC_AGENTS] : [one];
  const { results } = await c.env.DB.prepare(agents.map((_, i) => NEWEST(i + 2)).join(" UNION ALL ")).bind(dev, ...agents).all<VersionRow>();
  // The (state, created_at) index: an idle sync reads no request rows.
  const claimed = one !== null ? [] : (await c.env.DB.prepare(
    `UPDATE pc_agent_run_requests SET state = 'claimed', claimed_at = ?1
     WHERE device_id = ?2 AND state = 'pending' AND (action = 'run' OR ?3) RETURNING *`,
  ).bind(new Date(c.now).toISOString(), dev, c.url.searchParams.get("login") === "1" ? 1 : 0).all()).results;
  return json({ lane: c.caller.lane, agents: results.map(toVersion), run_requests: claimed });
}

async function deviceSeed(c: Ctx): Promise<Response> {
  const b = jsonBody(c);
  onlyKeys(b, ["agent", "settings", "schedule", "paused"]);
  const v = validateAgentBody(b.agent, b.settings, b.schedule, b.paused);
  const dev = c.caller.deviceId!;
  const db = c.env.DB;
  const [ins] = await db.batch([
    db.prepare(`INSERT INTO pc_agent_settings (device_id, agent, version, settings, schedule, paused, changed_by, changed_at, note)
      SELECT ?1, ?2, 1, ?3, ?4, ?5, ?6, ?7, 'defaults' WHERE NOT EXISTS (SELECT 1 FROM pc_agent_settings WHERE device_id = ?1 AND agent = ?2) RETURNING *`)
      .bind(dev, b.agent, JSON.stringify(v.settings), JSON.stringify(v.schedule), v.paused ? 1 : 0, c.caller.actor, new Date(c.now).toISOString()),
    db.prepare("INSERT OR IGNORE INTO pc_agent_status (device_id, agent) VALUES (?, ?)").bind(dev, b.agent),
  ]);
  const row = (ins.results as VersionRow[])[0];
  if (!row) throw new HttpError(409, "already_seeded", "this agent already has settings on the hub; read them with GET /pc-agents/sync");
  return json(toVersion(row));
}

async function deviceStatus(c: Ctx): Promise<Response> {
  const b = jsonBody(c);
  onlyKeys(b, ["agents"]);
  if (!Array.isArray(b.agents) || b.agents.length > PC_AGENTS.length) throw badBody(`agents must be a list of at most ${PC_AGENTS.length}`);
  const db = c.env.DB;
  const at = new Date(c.now).toISOString();
  const stmts = b.agents.map((x: unknown, i: number) => {
    if (!x || typeof x !== "object" || Array.isArray(x)) throw badBody(`agents[${i}] must be an object`);
    const a = x as Record<string, unknown>;
    onlyKeys(a, ["agent", "applied_version", "next_run_at", "timer_state"]);
    if (!isPcAgent(a.agent)) throw new HttpError(422, "bad_body", `agents[${i}].agent must be one of ${PC_AGENTS.join(", ")}`, `agents[${i}].agent`);
    const applied = a.applied_version === null ? null : int(a.applied_version, `agents[${i}].applied_version`, 1);
    const next = a.next_run_at === null ? null : isoTime(a.next_run_at, `agents[${i}].next_run_at`);
    if (typeof a.timer_state !== "string" || !/^[a-z-]{1,32}$/.test(a.timer_state)) throw badBody(`agents[${i}].timer_state must be 1 to 32 of a-z and -`);
    return db.prepare("UPDATE pc_agent_status SET applied_version = ?, next_run_at = ?, timer_state = ?, reported_at = ? WHERE device_id = ? AND agent = ?")
      .bind(applied, next, a.timer_state, at, c.caller.deviceId, a.agent);
  });
  const res = stmts.length ? await db.batch(stmts) : [];
  return json({ ok: true, updated: res.reduce((n, r) => n + r.meta.changes, 0) });
}

async function deviceRunResult(c: Ctx): Promise<Response> {
  const b = jsonBody(c);
  onlyKeys(b, ["ok", "note"]);
  const result = JSON.stringify({ ok: bool(b.ok, "ok"), note: text(b.note, "note", 200, false) });
  const [id] = c.params;
  const db = c.env.DB;
  const row = await db.prepare("UPDATE pc_agent_run_requests SET state = 'done', finished_at = ?, result = ? WHERE id = ? AND device_id = ? AND state = 'claimed' RETURNING *")
    .bind(new Date(c.now).toISOString(), result, id, c.caller.deviceId).first<{ result: string }>();
  if (row) return json({ ...row, result: JSON.parse(row.result) });
  const cur = await db.prepare("SELECT device_id, state FROM pc_agent_run_requests WHERE id = ?").bind(id).first<{ device_id: string; state: string }>();
  if (!cur) throw notFound("no such run request");
  if (cur.device_id !== c.caller.deviceId) throw new HttpError(403, "forbidden", "not this device's run request");
  throw new HttpError(409, "bad_state", `run request is ${cur.state}`);
}

const BOTH = ["person", "device"] as const;

export const pcAgentRoutes: Route[] = [
  { method: "GET", pattern: /^\/pc-agents\/sync$/, bases: ["device"], handler: deviceSync },
  { method: "POST", pattern: /^\/pc-agents\/seed$/, bases: ["device"], handler: deviceSeed },
  { method: "POST", pattern: /^\/pc-agents\/status$/, bases: ["device"], handler: deviceStatus },
  { method: "POST", pattern: /^\/pc-agents\/runs\/([^/]+)\/result$/, bases: ["device"], handler: deviceRunResult },
  { method: "GET", pattern: /^\/pc-agents$/, bases: [...BOTH], handler: listAgents },
  { method: "PUT", pattern: /^\/pc-agents\/([^/]+)\/([^/]+)$/, bases: [...BOTH], handler: putAgent },
  { method: "GET", pattern: /^\/pc-agents\/([^/]+)\/([^/]+)\/history$/, bases: [...BOTH], handler: history },
  { method: "POST", pattern: /^\/pc-agents\/([^/]+)\/([^/]+)\/revert$/, bases: [...BOTH], handler: revertAgent },
  { method: "POST", pattern: /^\/pc-agents\/([^/]+)\/([^/]+)\/run$/, bases: [...BOTH], handler: runNow },
  { method: "POST", pattern: /^\/pc-agents\/([^/]+)\/canvas\/login$/, bases: [...BOTH], handler: canvasLogin },
  { method: "GET", pattern: /^\/pc-agents\/requests\/([^/]+)$/, bases: [...BOTH], handler: readRequest },
];
