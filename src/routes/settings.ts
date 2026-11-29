import { iso } from "../time";
import { eventDirect } from "../events";
import { HttpError, json } from "../http";
import { jsonBody, type Ctx, type Route } from "../router";
import { laneView, loadSettings, parseSettingsPatch } from "../settings";
import { badBody, int, LANES, oneOf, onlyKeys, reqStr, str } from "../validate";

const DEFAULT_USAGE_TTL_MIN = 300;

/** Push tokens and notifications are personal: a work-lane device may not touch them. */
export function personalOnly(c: Ctx): void {
  if (c.caller.lane === "work") throw new HttpError(403, "wrong_lane", "push and notifications are personal-lane only");
}

/** True while `lane` is near_limit and the flag has not expired. */
export async function usagePaused(db: D1Database, lane: string, nowMs: number): Promise<boolean> {
  const r = await db.prepare("SELECT 1 AS p FROM usage_state WHERE lane = ? AND state = 'near_limit' AND (expires_at IS NULL OR expires_at > ?)")
    .bind(lane, iso(nowMs)).first();
  return !!r;
}

async function putSettings(c: Ctx): Promise<Response> {
  const patch = parseSettingsPatch(jsonBody(c));
  const db = c.env.DB;
  const cur = await loadSettings(db);
  if (Object.keys(patch).length === 0) return json(cur);
  const next = { ...cur, ...patch };
  const at = iso(c.now);
  await db.batch([
    db.prepare("INSERT INTO kv (key, value) VALUES ('settings', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value").bind(JSON.stringify(next)),
    eventDirect(db, "settings", { at, actor: c.caller.actor, type: "settings.changed" }, { keys: Object.keys(patch) }),
  ]);
  return json(next);
}

async function putUsage(c: Ctx): Promise<Response> {
  const b = jsonBody(c);
  onlyKeys(b, c.caller.lane ? ["state", "ttl_min"] : ["state", "ttl_min", "lane"]);
  const state = oneOf(b.state, "state", ["ok", "near_limit"] as const);
  const lane = c.caller.lane ?? oneOf(b.lane, "lane", LANES);
  const ttl = b.ttl_min === undefined ? DEFAULT_USAGE_TTL_MIN : int(b.ttl_min, "ttl_min", 1);
  if (ttl > 1440) throw badBody("ttl_min must be at most 1440");
  const setAt = iso(c.now);
  const expires = state === "near_limit" ? iso(c.now + ttl * 60_000) : null;
  const db = c.env.DB;
  await db.batch([
    db.prepare(
      `INSERT INTO usage_state (lane, state, set_at, expires_at, set_by) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (lane) DO UPDATE SET state = excluded.state, set_at = excluded.set_at, expires_at = excluded.expires_at, set_by = excluded.set_by`,
    ).bind(lane, state, setAt, expires, c.caller.actor),
    eventDirect(db, `usage:${lane}`, { at: setAt, actor: c.caller.actor, type: "usage.changed" }, { lane, state, expires_at: expires }),
  ]);
  return json({ lane, state, set_at: setAt, expires_at: expires });
}

async function getUsage(c: Ctx): Promise<Response> {
  const { results } = await c.env.DB.prepare("SELECT lane, state, set_at, expires_at FROM usage_state WHERE ?1 IS NULL OR lane = ?1 ORDER BY lane")
    .bind(c.caller.lane).all<{ lane: string; state: string; set_at: string; expires_at: string | null }>();
  // An expired near_limit reads as ok.
  const now = iso(c.now);
  return json(results.map((r) => (r.state === "near_limit" && r.expires_at && r.expires_at <= now ? { ...r, state: "ok" } : r)));
}

async function registerPush(c: Ctx): Promise<Response> {
  personalOnly(c);
  const b = jsonBody(c);
  onlyKeys(b, ["token", "platform", "name"]);
  const token = reqStr(b.token, "token", 4096);
  const platform = oneOf(b.platform, "platform", ["android", "ios", "web"] as const);
  const name = str(b.name, "name", { optional: true, nullable: true, max: 200 }) ?? null;
  const row = await c.env.DB.prepare(
    `INSERT INTO push_tokens (id, token, platform, name, created_at, actor) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (token) DO UPDATE SET platform = excluded.platform, name = COALESCE(excluded.name, name)
     RETURNING id, platform, name, created_at`,
  ).bind(crypto.randomUUID(), token, platform, name, iso(c.now), c.caller.actor).first();
  return json(row);
}

async function unregisterPush(c: Ctx): Promise<Response> {
  personalOnly(c);
  const b = jsonBody(c);
  onlyKeys(b, ["token"]);
  await c.env.DB.prepare("DELETE FROM push_tokens WHERE token = ?").bind(reqStr(b.token, "token", 4096)).run();
  return json({ ok: true });
}

export const settingsRoutes: Route[] = [
  // v3.13: a device (or MCP caller) reads only its own lane's permission switches.
  { method: "GET", pattern: /^\/settings$/, bases: ["device", "person"], handler: async (c) => {
    const s = await loadSettings(c.env.DB);
    return json(c.caller.lane ? laneView(s, c.caller.lane) : s);
  } },
  { method: "PUT", pattern: /^\/settings$/, bases: ["person"], handler: putSettings },
  { method: "PUT", pattern: /^\/usage$/, bases: ["device", "person"], handler: putUsage },
  { method: "GET", pattern: /^\/usage$/, bases: ["device", "person"], handler: getUsage },
  { method: "POST", pattern: /^\/push\/register$/, bases: ["device", "person"], handler: registerPush },
  { method: "POST", pattern: /^\/push\/unregister$/, bases: ["device", "person"], handler: unregisterPush },
];
