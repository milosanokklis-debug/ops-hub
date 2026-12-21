import { eventDirect } from "../events";
import { json } from "../http";
import { jsonBody, type Route } from "../router";
import { fromBase64 } from "../../packages/client/src/sign";
import { badBody, int, isoTime, LANES, oneOf, onlyKeys, reqStr } from "../validate";

interface DeviceRow { id: string; name: string; lane: string; public_key: string; created_at: string; hb_at: string | null; hb_running: string | null; hb_disk: number | null }

function publicKey(v: unknown): string {
  const s = reqStr(v, "public_key", 100);
  // Canonical base64 of exactly 32 bytes: 43 chars + "=".
  if (!/^[A-Za-z0-9+/]{43}=$/.test(s)) throw badBody("public_key must be base64 of a raw 32-byte Ed25519 key");
  return s;
}

async function importable(s: string): Promise<void> {
  try {
    await crypto.subtle.importKey("raw", fromBase64(s), { name: "Ed25519" }, false, ["verify"]);
  } catch {
    throw badBody("public_key is not a valid Ed25519 public key");
  }
}

const METRIC_MAX: Record<string, number> = { cpu_pct: 100, mem_pct: 100, swap_pct: 100, disk_free_gb: Infinity, load1: Infinity };
/** v3.41: the timers a heartbeat may report the last run of. */
export const TIMERS = ["clean", "watchdog", "update", "sweep"];

function obj(v: unknown, name: string): Record<string, unknown> {
  if (!v || typeof v !== "object" || Array.isArray(v)) throw badBody(`${name} must be an object`);
  return v as Record<string, unknown>;
}

function metrics(v: unknown): Record<string, number | null> {
  const m = v === undefined ? {} : obj(v, "metrics");
  onlyKeys(m, Object.keys(METRIC_MAX));
  return Object.fromEntries(Object.entries(METRIC_MAX).map(([k, max]) => {
    const x = m[k];
    if (x === undefined) return [k, null];
    if (typeof x !== "number" || !Number.isFinite(x) || x < 0 || x > max) throw badBody(`metrics.${k} must be a number from 0${max === Infinity ? "" : ` to ${max}`}`);
    return [k, x];
  }));
}

function units(v: unknown): string | null {
  if (v === undefined) return null;
  const u = obj(v, "units");
  if (Object.keys(u).length > 50) throw badBody("units has at most 50 entries");
  for (const [name, state] of Object.entries(u)) {
    if (name.length === 0 || name.length > 100) throw badBody("units names must be 1 to 100 chars");
    reqStr(state, `units.${name}`, 32);
  }
  return JSON.stringify(u);
}

function timers(v: unknown): string | null {
  if (v === undefined) return null;
  const t = obj(v, "timers");
  onlyKeys(t, TIMERS);
  return JSON.stringify(Object.fromEntries(Object.entries(t).map(([k, at]) => [k, isoTime(at, `timers.${k}`)])));
}

export const deviceRoutes: Route[] = [
  {
    method: "POST",
    pattern: /^\/devices$/,
    bases: ["person"],
    handler: async (c) => {
      const b = jsonBody(c);
      onlyKeys(b, ["name", "lane", "public_key"]);
      const name = reqStr(b.name, "name", 200);
      const lane = oneOf(b.lane, "lane", LANES);
      const pk = publicKey(b.public_key);
      await importable(pk);
      const id = crypto.randomUUID();
      const at = new Date(c.now).toISOString();
      await c.env.DB.batch([
        c.env.DB.prepare("INSERT INTO devices (id, name, lane, public_key, created_at) VALUES (?, ?, ?, ?, ?)").bind(id, name, lane, pk, at),
        eventDirect(c.env.DB, id, { at, actor: c.caller.actor, type: "device.registered" }, { name, lane }),
      ]);
      return json({ id, name, lane, public_key: pk, created_at: at, last_heartbeat: null }, 201);
    },
  },
  {
    method: "GET",
    pattern: /^\/devices$/,
    bases: ["person"],
    handler: async (c) => {
      const { results } = await c.env.DB.prepare(
        `SELECT d.id, d.name, d.lane, d.public_key, d.created_at, h.at AS hb_at, h.running_jobs AS hb_running, h.disk_free_gb AS hb_disk
         FROM devices d
         LEFT JOIN heartbeats h ON h.id = (SELECT id FROM heartbeats WHERE device_id = d.id ORDER BY at DESC, id DESC LIMIT 1)
         ORDER BY d.created_at, d.id`,
      ).all<DeviceRow>();
      return json(
        results.map((r) => ({
          id: r.id,
          name: r.name,
          lane: r.lane,
          public_key: r.public_key,
          created_at: r.created_at,
          last_heartbeat: r.hb_at ? { at: r.hb_at, running_jobs: JSON.parse(r.hb_running ?? "0"), disk_free_gb: r.hb_disk } : null,
        })),
      );
    },
  },
  {
    method: "POST",
    pattern: /^\/heartbeat$/,
    bases: ["device"],
    handler: async (c) => {
      const b = jsonBody(c);
      onlyKeys(b, ["running_jobs", "disk_free_gb", "metrics", "units", "timers"]);
      const rj = b.running_jobs;
      if (Array.isArray(rj) && rj.length > 100) throw badBody("running_jobs has at most 100 entries");
      const running = Array.isArray(rj)
        ? rj.map((x) => reqStr(x, "running_jobs[]", 200))
        : int(rj, "running_jobs");
      const m = metrics(b.metrics);
      const disk = b.disk_free_gb ?? m.disk_free_gb;
      if (typeof disk !== "number" || !Number.isFinite(disk) || disk < 0) throw badBody("disk_free_gb (or metrics.disk_free_gb) must be a number >= 0");
      const at = new Date(c.now).toISOString();
      const db = c.env.DB;
      await db.batch([
        db.prepare(
          `INSERT INTO heartbeats (device_id, at, running_jobs, disk_free_gb, cpu_pct, mem_pct, swap_pct, load1, units, timers)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).bind(c.caller.deviceId, at, JSON.stringify(running), disk, m.cpu_pct, m.mem_pct, m.swap_pct, m.load1, units(b.units), timers(b.timers)),
        db.prepare("UPDATE devices SET last_seen_at = ? WHERE id = ?").bind(at, c.caller.deviceId),
      ]);
      return json({ ok: true, at });
    },
  },
];
