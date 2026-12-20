/** Contract v3.18: each PC's Claude usage windows (5-hour and 7-day), as the PC last saw them. */
import { iso } from "../time";
import { json } from "../http";
import { jsonBody, type Ctx, type Route } from "../router";
import { badBody, isoTime, oneOf, onlyKeys } from "../validate";
import { readLane } from "./lane-query";

const WINDOWS = ["five_hour", "seven_day"] as const;

function window(v: unknown, name: string): { pct: number | null; resets_at: number | null; status: string | null } {
  if (!v || typeof v !== "object" || Array.isArray(v)) throw badBody(`${name} must be an object`);
  const w = v as Record<string, unknown>;
  onlyKeys(w, ["pct", "resets_at", "status"]);
  const pct = w.pct ?? null;
  if (pct !== null && (typeof pct !== "number" || !Number.isFinite(pct) || pct < 0 || pct > 1000)) throw badBody(`${name}.pct must be a number 0..1000 or null`);
  const resets = w.resets_at ?? null;
  if (resets !== null && (typeof resets !== "number" || !Number.isSafeInteger(resets) || resets < 0)) throw badBody(`${name}.resets_at must be Unix seconds or null`);
  const status = w.status ?? null;
  if (status !== null && (typeof status !== "string" || status.length > 32)) throw badBody(`${name}.status must be a string of at most 32 characters or null`);
  return { pct, resets_at: resets, status };
}

async function putWindows(c: Ctx): Promise<Response> {
  const b = jsonBody(c);
  onlyKeys(b, ["windows", "source", "observed_at"]);
  if (!b.windows || typeof b.windows !== "object" || Array.isArray(b.windows)) throw badBody("windows must be an object");
  const raw = b.windows as Record<string, unknown>;
  onlyKeys(raw, [...WINDOWS]);
  const windows = Object.fromEntries(WINDOWS.filter((k) => raw[k] !== undefined).map((k) => [k, window(raw[k], k)]));
  const source = oneOf(b.source, "source", ["stream", "statusline"] as const);
  const now = iso(c.now);
  const claimed = isoTime(b.observed_at, "observed_at");
  const observed = claimed > now ? now : claimed;
  // Latest wins: a reading older than the stored one changes nothing.
  await c.env.DB.prepare(
    `INSERT INTO device_usage (device_id, lane, windows, source, observed_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (device_id) DO UPDATE SET lane = excluded.lane, windows = excluded.windows, source = excluded.source,
       observed_at = excluded.observed_at, updated_at = excluded.updated_at
     WHERE excluded.observed_at >= device_usage.observed_at`,
  ).bind(c.caller.deviceId, c.caller.lane, JSON.stringify(windows), source, observed, now).run();
  return json((await rows(c.env.DB, null, c.caller.deviceId!))[0]);
}

async function rows(db: D1Database, lane: string | null, deviceId: string | null) {
  const { results } = await db.prepare(
    `SELECT u.device_id, d.name AS device_name, u.lane, u.windows, u.source, u.observed_at, u.updated_at
     FROM device_usage u JOIN devices d ON d.id = u.device_id
     WHERE (?1 IS NULL OR u.lane = ?1) AND (?2 IS NULL OR u.device_id = ?2) ORDER BY u.lane, d.name, u.device_id`,
  ).bind(lane, deviceId).all<{ windows: string }>();
  return results.map((r) => ({ ...r, windows: JSON.parse(r.windows) }));
}

export const usageWindowRoutes: Route[] = [
  { method: "PUT", pattern: /^\/usage\/windows$/, bases: ["device"], handler: putWindows },
  { method: "GET", pattern: /^\/usage\/windows$/, bases: ["device", "person"], handler: async (c) => json(await rows(c.env.DB, readLane(c), null)) },
];
