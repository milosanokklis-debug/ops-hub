import type { ConsoleKey } from "../auth";
import { iso } from "../time";
import { eventDirect } from "../events";
import { sendEmail } from "../email";
import { HttpError, json } from "../http";
import { jsonBody, type Ctx, type Route } from "../router";
import { DEFAULT_SETTINGS, laneView, loadSettings, parseSettingsPatch, reportTime } from "../settings";
import { loadHubRepos, MAX_HUB_REPOS } from "../hub-repos";
import { badBody, bool, int, LANES, oneOf, onlyKeys, repoList, reqStr, str } from "../validate";
import { AGENTS } from "./jobs/shared";

const DEFAULT_USAGE_TTL_MIN = 300;

/** Push, notifications and conversations are personal: a work-lane or (v3.38) hub-lane device may not touch them. `feature` names the route in the 403 detail. */
export function personalOnly(c: Ctx, feature: string): void {
  if (c.caller.lane && c.caller.lane !== "personal") throw new HttpError(403, "wrong_lane", `${feature} are personal-lane only`);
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

/** v3.121: `{at}` is the new daily report time of the console `key`, in the owner's time zone; null turns the report off. `audit` is written with it. */
export async function setReportTime(c: Ctx, key: ConsoleKey, audit: D1PreparedStatement[] = []): Promise<Response> {
  const b = jsonBody(c);
  onlyKeys(b, ["at"]);
  const at = reportTime(b.at, "at");
  const db = c.env.DB;
  // One statement on this entry alone, so a change of another setting at the same moment stays.
  await db.batch([
    db.prepare(
      `INSERT INTO kv (key, value) VALUES ('settings', json_object('report_times', json_set(?1, '$.${key}', ?2)))
       ON CONFLICT (key) DO UPDATE SET value = json_set(value, '$.report_times', json_set(COALESCE(json_extract(value, '$.report_times'), ?1), '$.${key}', ?2))`,
    ).bind(JSON.stringify(DEFAULT_SETTINGS.report_times), at),
    eventDirect(db, "settings", { at: iso(c.now), actor: c.caller.actor, type: "settings.changed" }, { keys: ["report_times"] }),
    ...audit,
  ]);
  return json({ console: key, at, timezone: (await loadSettings(db)).timezone });
}

/** v3.38: PATCH /settings/hub-repos replaces the whole list: 1..50 owner/name entries, deduped case-insensitively. */
async function patchHubRepos(c: Ctx): Promise<Response> {
  const b = jsonBody(c);
  onlyKeys(b, ["repos"]);
  const repos = repoList(b.repos, MAX_HUB_REPOS);
  const db = c.env.DB;
  await db.batch([
    db.prepare("INSERT INTO kv (key, value) VALUES ('hub_repos', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value").bind(JSON.stringify(repos)),
    eventDirect(db, "settings", { at: iso(c.now), actor: c.caller.actor, type: "settings.hub_repos" }, { repos }),
  ]);
  return json({ repos });
}

async function putUsage(c: Ctx): Promise<Response> {
  const b = jsonBody(c);
  onlyKeys(b, c.caller.lane ? ["state", "ttl_min", "hit"] : ["state", "ttl_min", "lane", "hit"]);
  const state = oneOf(b.state, "state", ["ok", "near_limit"] as const);
  const lane = c.caller.lane ?? oneOf(b.lane, "lane", LANES);
  const ttl = b.ttl_min === undefined ? DEFAULT_USAGE_TTL_MIN : int(b.ttl_min, "ttl_min", 1);
  if (ttl > 1440) throw badBody("ttl_min must be at most 1440");
  const hit = b.hit === undefined ? false : bool(b.hit, "hit");
  if (hit && state !== "near_limit") throw badBody("hit needs state near_limit");
  const setAt = iso(c.now);
  const expires = state === "near_limit" ? iso(c.now + ttl * 60_000) : null;
  const db = c.env.DB;
  // hit_emailed_at survives only while the lane stays in one unexpired near_limit period.
  await db.batch([
    db.prepare(
      `INSERT INTO usage_state (lane, state, set_at, expires_at, set_by) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (lane) DO UPDATE SET state = excluded.state, set_at = excluded.set_at, expires_at = excluded.expires_at, set_by = excluded.set_by,
         hit_emailed_at = CASE WHEN excluded.state = 'near_limit' AND usage_state.state = 'near_limit' AND usage_state.expires_at > excluded.set_at
           THEN usage_state.hit_emailed_at END`,
    ).bind(lane, state, setAt, expires, c.caller.actor),
    eventDirect(db, `usage:${lane}`, { at: setAt, actor: c.caller.actor, type: "usage.changed" }, { lane, state, expires_at: expires, ...(hit ? { hit } : {}) }),
  ]);
  if (hit) await emailHit(c, lane, expires!);
  return json({ lane, state, set_at: setAt, expires_at: expires });
}

/** The first hit of a lane's near_limit period emails the owner; the conditional update makes it once; a failed send releases the claim so the next hit retries. */
async function emailHit(c: Ctx, lane: string, expires: string): Promise<void> {
  const db = c.env.DB;
  const at = iso(c.now);
  const claimed = await db.prepare("UPDATE usage_state SET hit_emailed_at = ? WHERE lane = ? AND hit_emailed_at IS NULL").bind(at, lane).run();
  if (claimed.meta.changes !== 1) return;
  const dev = c.caller.deviceId
    ? await db.prepare("SELECT name FROM devices WHERE id = ?").bind(c.caller.deviceId).first<{ name: string }>()
    : null;
  const body = [
    `Lane: ${lane}`,
    `Device: ${dev?.name ?? c.caller.actor}`,
    `Expected reset: ${expires} (UTC)`,
    "",
    "Claude hit its usage limit. Paused jobs continue automatically after the reset.",
  ].join("\n");
  const r = await sendEmail(c.env, (await loadSettings(db)).email_to, `Claude usage limit reached: lane ${lane}`, body, c.now);
  const type = r === "sent" ? "email.sent" : r.startsWith("skipped") ? "email.skipped" : "email.failed";
  await eventDirect(db, `usage:${lane}`, { at, actor: "hub", type }, { result: r }).run();
  // Budget: only on a failed send: 1 write per failed hit email, none when sends succeed.
  if (type === "email.failed") await db.prepare("UPDATE usage_state SET hit_emailed_at = NULL WHERE lane = ? AND hit_emailed_at = ?").bind(lane, at).run();
}

async function getUsage(c: Ctx): Promise<Response> {
  const { results } = await c.env.DB.prepare("SELECT lane, state, set_at, expires_at FROM usage_state WHERE ?1 IS NULL OR lane = ?1 ORDER BY lane")
    .bind(c.caller.lane).all<{ lane: string; state: string; set_at: string; expires_at: string | null }>();
  // An expired near_limit reads as ok.
  const now = iso(c.now);
  return json(results.map((r) => (r.state === "near_limit" && r.expires_at && r.expires_at <= now ? { ...r, state: "ok" } : r)));
}

async function registerPush(c: Ctx): Promise<Response> {
  personalOnly(c, "push tokens");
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
  personalOnly(c, "push tokens");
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
  { method: "GET", pattern: /^\/agents$/, bases: ["device", "person"], handler: async () => json({ agents: AGENTS, deprecated: [] }) },
  { method: "PUT", pattern: /^\/settings$/, bases: ["person"], handler: putSettings },
  { method: "GET", pattern: /^\/settings\/hub-repos$/, bases: ["person"], handler: async (c) => json({ repos: await loadHubRepos(c.env.DB) }) },
  { method: "PATCH", pattern: /^\/settings\/hub-repos$/, bases: ["person"], handler: patchHubRepos },
  { method: "PUT", pattern: /^\/usage$/, bases: ["device", "person"], handler: putUsage },
  { method: "GET", pattern: /^\/usage$/, bases: ["device", "person"], handler: getUsage },
  { method: "POST", pattern: /^\/push\/register$/, bases: ["device", "person"], handler: registerPush },
  { method: "POST", pattern: /^\/push\/unregister$/, bases: ["device", "person"], handler: unregisterPush },
];
