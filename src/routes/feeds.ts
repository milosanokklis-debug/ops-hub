/** v3.41: feed health reported by devices (the qol feeds); never feed content. */
import { scrub } from "../connections";
import { iso } from "../time";
import { json } from "../http";
import { jsonBody, type Ctx, type Route } from "../router";
import { badBody, int, isoTime, onlyKeys, str } from "../validate";

const optTime = (v: unknown, name: string) => (v === undefined || v === null ? null : isoTime(v, name));

async function postFeedHealth(c: Ctx): Promise<Response> {
  const b = jsonBody(c);
  onlyKeys(b, ["feed", "last_success_at", "last_error_at", "last_error", "items"]);
  if (typeof b.feed !== "string" || !/^[a-z0-9._-]{1,64}$/.test(b.feed)) throw badBody("feed must be 1 to 64 of a-z, 0-9 and . _ -");
  const error = (str(b.last_error, "last_error", { optional: true, nullable: true, max: Infinity }) ?? null) as string | null;
  const items = b.items === undefined || b.items === null ? null : int(b.items, "items");
  const row = await c.env.DB.prepare(
    `INSERT INTO feed_health (device_id, feed, last_success_at, last_error_at, last_error, items, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (device_id, feed) DO UPDATE SET last_success_at = excluded.last_success_at, last_error_at = excluded.last_error_at,
       last_error = excluded.last_error, items = excluded.items, updated_at = excluded.updated_at
     RETURNING *`,
  ).bind(c.caller.deviceId, b.feed, optTime(b.last_success_at, "last_success_at"), optTime(b.last_error_at, "last_error_at"),
    error === null ? null : scrub(error), items, iso(c.now)).first();
  return json(row);
}

export const feedRoutes: Route[] = [
  { method: "POST", pattern: /^\/feeds\/health$/, bases: ["device"], handler: postFeedHealth },
];
