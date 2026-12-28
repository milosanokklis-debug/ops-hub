/** Contract v3.66: device connection status. A device reports its own set; no token is ever stored. */
import { CONNECTION_SOURCES, connectionItems, fixFor } from "../connections";
import { HttpError, json, notFound } from "../http";
import { enqueue } from "../notify";
import { jsonBody, type Ctx, type Route } from "../router";
import { badBody, LANES, oneOf, onlyKeys, str } from "../validate";
import { nextAsk } from "./branch-repairs";
import { sweepCommands } from "./commands";
import { asConsole } from "./console-jobs";
import { clearFlag } from "./jobs/shared";
import { wrongLane } from "./tasks";

interface Row { device_id: string; device_name: string; lane: string; name: string; kind: string; state: string; detail: string | null; account: string | null; source: string; last_error: string | null; checked_at: string; changed_at: string }

const COLS = "c.device_id, d.name AS device_name, d.lane, c.name, c.kind, c.state, c.detail, c.account, c.source, c.last_error, c.checked_at, c.changed_at";
const withFix = (r: Row) => ({ ...r, fix: fixFor(r, r.device_name) });

/** Every connection of `lane` (null: all lanes), ordered by lane, device, account (unknown last) and name, each with its owner fix. */
async function list(db: D1Database, lane: string | null) {
  const { results } = await db.prepare(
    `SELECT ${COLS} FROM devices d CROSS JOIN connections c ON c.device_id = d.id WHERE ?1 IS NULL OR d.lane = ?1`,
  ).bind(lane).all<Row>();
  return results.sort((a, b) =>
    a.lane.localeCompare(b.lane) || a.device_name.localeCompare(b.device_name)
    || Number(a.account === null) - Number(b.account === null) || (a.account ?? "").localeCompare(b.account ?? "")
    || a.name.localeCompare(b.name)).map(withFix);
}

/** Rows of `ref` (a device id or name) in `lane`: 404 when no device matches, 403 when they are all in another lane. */
function inLane<T extends { lane: string }>(rows: T[], lane: string, what: string): T[] {
  if (!rows.length) throw notFound(`no such ${what}`);
  const mine = rows.filter((r) => r.lane === lane);
  if (!mine.length) throw wrongLane();
  return mine;
}

interface Target { id: string; name: string; lane: string; reported: number; opsctl: number }

/**
 * Queues a `connections` command on each target device (one active command per device, as POST /commands). A device
 * that never reported (an opsctl without connections would leave the command running), has only ops-pc rows (no
 * listener would claim it) or is busy is skipped.
 */
async function retest(c: Ctx, lane: string, ref: string | undefined) {
  const db = c.env.DB;
  const q = `SELECT d.id, d.name, d.lane, EXISTS (SELECT 1 FROM connections WHERE device_id = d.id) AS reported,
    EXISTS (SELECT 1 FROM connections WHERE device_id = d.id AND source = 'opsctl') AS opsctl FROM devices d WHERE `;
  const found = ref === undefined
    ? (await db.prepare(`${q} d.lane = ? ORDER BY d.created_at, d.id`).bind(lane).all<Target>()).results
    : inLane((await db.prepare(`${q} d.id = ?1 OR d.name = ?1 ORDER BY d.created_at, d.id`).bind(ref).all<Target>()).results, lane, "device");
  await sweepCommands(db, c.now);
  const at = new Date(c.now).toISOString();
  const tries = found.filter((d) => d.opsctl);
  const res = tries.length
    ? await db.batch(tries.map((d) =>
      db.prepare("INSERT OR IGNORE INTO commands (id, kind, device_id, state, created_at, created_by, reason) VALUES (?, 'connections', ?, 'pending', ?, ?, 'manual')")
        .bind(crypto.randomUUID(), d.id, at, c.caller.actor)))
    : [];
  const queued = new Set(tries.filter((_, i) => res[i].meta.changes > 0).map((d) => d.id));
  return json({
    queued: found.filter((d) => queued.has(d.id)).map((d) => d.name),
    skipped: found.filter((d) => !queued.has(d.id)).map((d) => ({ device: d.name, reason: d.opsctl ? "busy" : d.reported ? "personal agents: run ops-pc connections --report" : "never reported" })),
  });
}

function deviceRef(b: Record<string, unknown>): string | undefined {
  return str(b.device, "device", { optional: true, max: 200 }) ?? undefined;
}

/** HELPMEE: one warning notification with the fix step, once per connection state (dedupe key ends in changed_at). */
async function helpmee(c: Ctx, lane: string | null) {
  const [ref, name] = c.params;
  const db = c.env.DB;
  let rows = (await db.prepare(`SELECT ${COLS} FROM connections c JOIN devices d ON d.id = c.device_id WHERE (d.id = ?1 OR d.name = ?1) AND c.name = ?2`)
    .bind(ref, name).all<Row>()).results;
  if (lane) rows = inLane(rows, lane, "connection");
  const byId = rows.filter((x) => x.device_id === ref);
  if (!byId.length && rows.length > 1) throw new HttpError(409, "ambiguous", `more than one device is named ${ref}; use its id`);
  const r = byId[0] ?? rows[0];
  if (!r) throw notFound("no such connection");
  const fix = fixFor(r, r.device_name);
  const [ins] = await db.batch(enqueue(db, {
    kind: "warning",
    dedupe_key: `connection:${r.device_id}:${r.name}:${r.changed_at}`,
    title: `Connection needs you: ${r.name} on ${r.device_name}`,
    body: `${r.state}${r.last_error ? `: ${r.last_error}` : ""}. ${fix.text}${fix.url ? ` ${fix.url}` : ""}`,
  }, c.now));
  return json({ ok: true, queued: ins.meta.changes > 0 });
}

/**
 * v3.107: a lane's Devops asks the owner to sign in with a helpmee `connection <name>: <fix step>`. Once that server
 * is connected the ask is over, so the hub clears it and the job goes on. v3.110: a device credential is one device's,
 * so it clears only an ask `setBy` that device.
 */
export async function clearAsks(db: D1Database, lane: string, names: string[], at: string, setBy: string | null) {
  const { results } = await db.prepare(
    `SELECT f.job_id, f.reason FROM job_flags f INDEXED BY job_flags_active CROSS JOIN jobs j ON j.id = f.job_id WHERE f.cleared_at IS NULL AND f.kind = 'helpmee' AND j.lane = ?1 AND (?3 IS NULL OR f.set_by = ?3)
       AND EXISTS (SELECT 1 FROM json_each(?2) n WHERE substr(f.reason, 1, length(n.value) + 12) = 'connection ' || n.value || ':')`,
  ).bind(lane, JSON.stringify(names), setBy).all<{ job_id: string; reason: string }>();
  const m = { at, actor: "hub", type: "flag.cleared" };
  for (const f of results) await db.batch([...clearFlag(db, f.job_id, "helpmee", m, "reason = ?", [f.reason]), ...(await nextAsk(db, f.job_id, m, f.reason))]);
}

export const connectionRoutes: Route[] = [
  {
    method: "POST",
    pattern: /^\/connections$/,
    bases: ["device"],
    handler: async (c) => {
      const b = jsonBody(c);
      onlyKeys(b, ["connections", "command_id", "source"]);
      const items = connectionItems(b.connections);
      const source = b.source === undefined ? "opsctl" : oneOf(b.source, "source", CONNECTION_SOURCES);
      if (b.command_id !== undefined && b.command_id !== null && typeof b.command_id !== "string") throw badBody("command_id must be a string or null");
      const dev = c.caller.deviceId!;
      const at = new Date(c.now).toISOString();
      const db = c.env.DB;
      const res = await db.batch<{ changed_at: string }>([
        db.prepare("DELETE FROM connections WHERE device_id = ? AND source = ? AND name NOT IN (SELECT value FROM json_each(?))").bind(dev, source, JSON.stringify(items.map((i) => i.name))),
        ...items.map((i) =>
          db.prepare(
            `INSERT INTO connections (device_id, name, kind, state, detail, account, source, last_error, checked_at, changed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT (device_id, name) DO UPDATE SET kind = excluded.kind, state = excluded.state, detail = excluded.detail,
               account = excluded.account, last_error = excluded.last_error, checked_at = excluded.checked_at,
               changed_at = CASE WHEN connections.state = excluded.state THEN connections.changed_at ELSE excluded.changed_at END
             WHERE connections.source = excluded.source RETURNING changed_at`,
          ).bind(dev, i.name, i.kind, i.state, i.detail, i.account, source, i.last_error, i.checked_at, at)),
        ...(typeof b.command_id === "string"
          ? [db.prepare("UPDATE commands SET state = 'done', finished_at = ?, result = ? WHERE id = ? AND device_id = ? AND kind = 'connections' AND state IN ('pending', 'running')")
            .bind(at, JSON.stringify({ connections: items.length }), b.command_id, dev)]
          : []),
      ]);
      const nowUp = (kind: string) => items.filter((x, i) => x.kind === kind && x.state === "connected" && res[i + 1].results[0]?.changed_at === at).map((x) => x.name);
      for (const [names, setBy] of [[nowUp("mcp_server"), null], [nowUp("device_credential"), c.caller.actor]] as const)
        if (names.length) await clearAsks(db, c.caller.lane!, names, at, setBy);
      return json({ ok: true, received_at: at, command_done: typeof b.command_id === "string" && res[res.length - 1].meta.changes > 0 });
    },
  },
  {
    method: "GET",
    pattern: /^\/connections$/,
    bases: ["person"],
    handler: async (c) => {
      const lane = c.url.searchParams.get("lane");
      return json(await list(c.env.DB, lane === null ? null : oneOf(lane, "lane", LANES)));
    },
  },
  {
    method: "POST",
    pattern: /^\/connections\/test$/,
    bases: ["person"],
    handler: async (c) => {
      const b = jsonBody(c);
      onlyKeys(b, ["lane", "device"]);
      return retest(c, oneOf(b.lane, "lane", LANES), deviceRef(b));
    },
  },
  { method: "POST", pattern: /^\/connections\/([^/]+)\/([^/]+)\/helpmee$/, bases: ["person"], handler: (c) => helpmee(c, null) },
  {
    method: "GET",
    pattern: /^\/console\/connections$/,
    bases: ["device"],
    handler: async (c) => json(await list(c.env.DB, (await asConsole(c)).caller.lane)),
  },
  {
    method: "POST",
    pattern: /^\/console\/connections\/test$/,
    bases: ["device"],
    handler: async (c) => {
      const cc = await asConsole(c);
      const b = jsonBody(cc);
      onlyKeys(b, ["device"]);
      return retest(cc, cc.caller.lane!, deviceRef(b));
    },
  },
  {
    method: "POST",
    pattern: /^\/console\/connections\/([^/]+)\/([^/]+)\/helpmee$/,
    bases: ["device"],
    handler: async (c) => {
      const cc = await asConsole(c);
      return helpmee(cc, cc.caller.lane);
    },
  },
];
