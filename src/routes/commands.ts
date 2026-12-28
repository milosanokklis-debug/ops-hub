/** Device commands and update results (contract v3.12, lane targets v3.13, sweep kind v3.42; ops-controller docs/update.md calls it v3.11). */
import { HttpError, json, notFound } from "../http";
import { jsonBody, type Ctx, type Route } from "../router";
import { badBody, isoTime, LANES, oneOf, onlyKeys } from "../validate";
import { assertAuditorMayRun } from "./auditors";
import { claimedRepair } from "./branch-repairs";

/** A command running longer than this is done with result null, so a dead device never blocks a new update. */
export const COMMAND_TIMEOUT_MS = 6 * 3600_000;
/** v3.66: a connections re-test reports within minutes; past this it is done, so it never blocks an update for long. */
export const CONNECTIONS_TIMEOUT_MS = 15 * 60_000;
/** The kinds with the short timeout: re-tests and what the owner starts on the site. */
const SHORT = "('connections', 'claude_login', 'mcp_login', 'credential', 'branch_repair')";
/** Where a device reports each kind that is not an update. */
const REPORT_TO: Record<string, string> = {
  connections: "POST /connections", sweep: "/admin/sweeps", claude_login: "POST /claude-logins/:id/result", mcp_login: "POST /claude-logins/:id/result",
  credential: "POST /credentials/:id/result", branch_repair: "POST /branch-repairs/:id/result",
};
const KEEP_UPDATES = 10;
/** v3.69: a larger `versions` map is dropped from the result rather than rejected. */
const VERSIONS_MAX = 4000;
const LIST_CAP = 100;

interface CommandRow { id: string; kind: string; device_id: string; device_name?: string; state: string; created_at: string; created_by: string; started_at: string | null; finished_at: string | null; result: string | null; reason: string | null }

const toCommand = (r: CommandRow) => ({ ...r, result: r.result === null ? null : JSON.parse(r.result) });

/** Times out running commands and pending ones of a SHORT kind (minute tick and each start). True when one timed out. */
export async function sweepCommands(db: D1Database, nowMs: number): Promise<boolean> {
  const r = await db.prepare(`UPDATE commands SET state = 'done', finished_at = ?1, result = NULL
    WHERE (state = 'running' AND started_at < CASE WHEN kind IN ${SHORT} THEN ?3 ELSE ?2 END) OR (state = 'pending' AND kind IN ${SHORT} AND created_at < ?3)`)
    .bind(new Date(nowMs).toISOString(), new Date(nowMs - COMMAND_TIMEOUT_MS).toISOString(), new Date(nowMs - CONNECTIONS_TIMEOUT_MS).toISOString())
    .run();
  return r.meta.changes > 0;
}

const cut = (v: unknown, n: number) => (typeof v === "string" && v.length > n ? v.slice(0, n) : v);

function withDetails(v: unknown, name: string): unknown[] {
  if (!Array.isArray(v)) throw badBody(`${name} must be an array`);
  return v.map((x) => (x && typeof x === "object" && !Array.isArray(x) ? { ...x, detail: cut((x as { detail?: unknown }).detail, 500) } : x));
}

/**
 * An UpdateResult, checked leniently: any 4xx makes the device drop it, so long text is cut rather than rejected and
 * unknown fields are kept (a newer opsctl may add some).
 */
function updateResult(b: Record<string, unknown>): Record<string, unknown> {
  oneOf(b.trigger, "trigger", ["manual", "timer", "command", "merge"]);
  oneOf(b.status, "status", ["ok", "partial", "failed", "skipped", "deferred"]);
  if (b.command_id !== null && b.command_id !== undefined && typeof b.command_id !== "string") throw badBody("command_id must be a string or null");
  for (const k of ["device", "started_at", "finished_at", "summary"]) if (typeof b[k] !== "string") throw badBody(`${k} must be a string`);
  if (b.instance !== undefined && typeof b.instance !== "string") throw badBody("instance must be a string");
  for (const k of ["versions", "retry"])
    if (b[k] !== undefined && b[k] !== null && (typeof b[k] !== "object" || Array.isArray(b[k]))) throw badBody(`${k} must be an object or null`);
  const r: Record<string, unknown> = { ...b, device: cut(b.device, 200), summary: cut(b.summary, 2000), repos: withDetails(b.repos, "repos"), steps: withDetails(b.steps, "steps") };
  if (b.instance !== undefined) r.instance = cut(b.instance, 50);
  if (JSON.stringify(b.versions ?? null).length > VERSIONS_MAX) delete r.versions;
  return r;
}

type UpdateRow = { id: number; device_id: string; device_name: string; received_at: string; result: string };

/** v3.69: true when every row names exactly the same ops-controller sha for each of its instances in `versions`. */
function converged(rows: Record<string, unknown>[]): boolean {
  const shas = new Set<unknown>();
  for (const r of rows) {
    const v = Object.values((r.versions as Record<string, Record<string, unknown>> | null) ?? {}).map((x) => x?.["ops-controller"]);
    if (!v.length || v.some((s) => typeof s !== "string")) return false;
    v.forEach((s) => shas.add(s));
  }
  return shas.size === 1;
}

function since(url: URL): string {
  const s = url.searchParams.get("since");
  return s === null ? "" : isoTime(s, "since");
}

const BAD_TARGET = `devices must be "all", {lane: "personal" | "work" | "hub"} or a list of 1 to ${LIST_CAP} device ids`;

/** v3.13: the device ids a command goes to: "all", every device of { lane }, or a list of known ids (422 otherwise). */
export async function resolveTargets(db: D1Database, devices: unknown): Promise<string[]> {
  if (devices === "all") return (await db.prepare("SELECT id FROM devices ORDER BY created_at, id").all<{ id: string }>()).results.map((r) => r.id);
  if (Array.isArray(devices)) {
    if (devices.length === 0 || devices.length > LIST_CAP || devices.some((x) => typeof x !== "string")) throw badBody(BAD_TARGET);
    const ids = [...new Set(devices as string[])];
    const known = new Set((await db.prepare("SELECT id FROM devices WHERE id IN (SELECT value FROM json_each(?))").bind(JSON.stringify(ids)).all<{ id: string }>()).results.map((r) => r.id));
    const unknown = ids.filter((id) => !known.has(id));
    if (unknown.length) throw badBody(`unknown device(s): ${unknown.join(", ").slice(0, 300)}`);
    return ids;
  }
  if (!devices || typeof devices !== "object") throw badBody(BAD_TARGET);
  const t = devices as Record<string, unknown>;
  onlyKeys(t, ["lane"]);
  const lane = oneOf(t.lane, "devices.lane", LANES);
  return (await db.prepare("SELECT id FROM devices WHERE lane = ? ORDER BY created_at, id").bind(lane).all<{ id: string }>()).results.map((r) => r.id);
}

/** v3.13: optional ?lane= and ?device= filters of GET /commands and /updates, as SQL on the joined devices row `d`. */
function deviceFilter(c: Ctx): { sql: string; binds: (string | null)[] } {
  const q = c.url.searchParams;
  const lane = q.has("lane") ? oneOf(q.get("lane"), "lane", LANES) : null;
  const device = q.get("device");
  return { sql: "AND (?1 IS NULL OR d.lane = ?1) AND (?2 IS NULL OR d.id = ?2)", binds: [lane, device] };
}

export const commandRoutes: Route[] = [
  {
    method: "POST",
    pattern: /^\/commands$/,
    bases: ["person"],
    handler: async (c) => {
      const b = jsonBody(c);
      onlyKeys(b, ["kind", "devices"]);
      const kind = oneOf(b.kind, "kind", ["update", "sweep"]);
      const db = c.env.DB;
      if (kind === "sweep") await assertAuditorMayRun(db, "lane-sweep");
      const ids = await resolveTargets(db, b.devices);
      if (!ids.length) return json([]);
      await sweepCommands(db, c.now);
      const at = new Date(c.now).toISOString();
      // The partial unique index makes this a no-op for a device that already has a pending or running command.
      await db.batch(ids.map((id) =>
        db.prepare("INSERT OR IGNORE INTO commands (id, kind, device_id, state, created_at, created_by, reason) VALUES (?, ?, ?, 'pending', ?, ?, 'manual')")
          .bind(crypto.randomUUID(), kind, id, at, c.caller.actor)));
      // Each device's latest command: the active one (new or existing).
      const { results } = await db.prepare(
        `SELECT c.*, d.name AS device_name FROM devices d
         JOIN commands c ON c.rowid = (SELECT rowid FROM commands WHERE device_id = d.id ORDER BY rowid DESC LIMIT 1)
         WHERE d.id IN (SELECT value FROM json_each(?)) ORDER BY d.created_at, d.id`,
      ).bind(JSON.stringify(ids)).all<CommandRow>();
      return json(results.map(toCommand));
    },
  },
  {
    method: "GET",
    pattern: /^\/commands$/,
    bases: ["person"],
    handler: async (c) => {
      const f = deviceFilter(c);
      const { results } = await c.env.DB.prepare(
        `SELECT c.*, d.name AS device_name FROM commands c JOIN devices d ON d.id = c.device_id
         WHERE c.created_at > ?3 ${f.sql} ORDER BY c.created_at DESC, c.rowid DESC LIMIT ${LIST_CAP}`,
      ).bind(...f.binds, since(c.url)).all<CommandRow>();
      return json(results.map(toCommand));
    },
  },
  {
    method: "GET",
    pattern: /^\/updates$/,
    bases: ["person"],
    handler: async (c) => {
      const f = deviceFilter(c);
      const latest = c.url.searchParams.get("latest") === "1";
      // v3.69 latest=1: the newest row per (device, instance); the hub keeps 10 per device, so this reads at most that.
      const { results } = await c.env.DB.prepare(latest
        ? `SELECT id, device_id, device_name, received_at, result FROM (
             SELECT u.id, u.device_id, d.name AS device_name, u.received_at, u.result, ROW_NUMBER() OVER (
               PARTITION BY u.device_id, COALESCE(json_extract(u.result, '$.instance'), 'default') ORDER BY u.id DESC) AS n
             FROM device_updates u JOIN devices d ON d.id = u.device_id WHERE u.received_at > ?3 ${f.sql})
           WHERE n = 1 ORDER BY id DESC LIMIT ${LIST_CAP}`
        : `SELECT u.id, u.device_id, d.name AS device_name, u.received_at, u.result FROM device_updates u JOIN devices d ON d.id = u.device_id
         WHERE u.received_at > ?3 ${f.sql} ORDER BY u.id DESC LIMIT ${LIST_CAP}`,
      ).bind(...f.binds, since(c.url)).all<UpdateRow>();
      const updates = results.map((r) => ({ ...r, result: JSON.parse(r.result) as Record<string, unknown> }));
      return json(latest ? { converged: converged(updates.map((u) => u.result)), updates } : updates);
    },
  },
  {
    method: "POST",
    pattern: /^\/commands\/claim$/,
    bases: ["device"],
    handler: async (c) => {
      // One statement, so two claims never get the same command.
      const row = await c.env.DB.prepare(
        `UPDATE commands SET state = 'running', started_at = ?
         WHERE id = (SELECT id FROM commands WHERE device_id = ? AND state = 'pending' ORDER BY created_at, rowid LIMIT 1) AND state = 'pending'
         RETURNING *, CASE kind WHEN 'mcp_login' THEN (SELECT connection FROM claude_logins WHERE command_id = commands.id)
           WHEN 'credential' THEN (SELECT name FROM sealed_credentials WHERE command_id = commands.id) END AS connection`,
      ).bind(new Date(c.now).toISOString(), c.caller.deviceId).first<CommandRow & { connection: string | null }>();
      if (!row) return new Response(null, { status: 204 });
      return json({ ...toCommand(row), ...(row.kind === "branch_repair" ? { branch_repair: await claimedRepair(c.env.DB, row.id) } : {}) });
    },
  },
  {
    method: "POST",
    pattern: /^\/commands\/([^/]+)\/result$/,
    bases: ["device"],
    handler: async (c) => {
      const r = updateResult(jsonBody(c));
      const [id] = c.params;
      const db = c.env.DB;
      const row = await db.prepare(
        "UPDATE commands SET state = 'done', finished_at = ?, result = ? WHERE id = ? AND device_id = ? AND state = 'running' AND kind = 'update' RETURNING *",
      ).bind(new Date(c.now).toISOString(), JSON.stringify(r), id, c.caller.deviceId).first<CommandRow>();
      if (row) return json(toCommand(row));
      const cur = await db.prepare("SELECT device_id, state, kind FROM commands WHERE id = ?").bind(id).first<{ device_id: string; state: string; kind: string }>();
      if (!cur) throw notFound("no such command");
      if (cur.device_id !== c.caller.deviceId) throw new HttpError(403, "forbidden", "not this device's command");
      if (cur.state === "running" && cur.kind !== "update")
        throw new HttpError(409, "bad_state", `command is a ${cur.kind}; report it to ${REPORT_TO[cur.kind]}`);
      throw new HttpError(409, "bad_state", `command is ${cur.state}`);
    },
  },
  {
    method: "POST",
    pattern: /^\/updates$/,
    bases: ["device"],
    handler: async (c) => {
      const r = updateResult(jsonBody(c));
      const at = new Date(c.now).toISOString();
      const db = c.env.DB;
      const dev = c.caller.deviceId;
      await db.batch([
        db.prepare("INSERT INTO device_updates (device_id, received_at, result) VALUES (?, ?, ?)").bind(dev, at, JSON.stringify(r)),
        db.prepare(`DELETE FROM device_updates WHERE device_id = ? AND id NOT IN (SELECT id FROM device_updates WHERE device_id = ? ORDER BY id DESC LIMIT ${KEEP_UPDATES})`).bind(dev, dev),
      ]);
      return json({ ok: true, received_at: at });
    },
  },
];
