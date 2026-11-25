import { eventDirect } from "../events";
import { json } from "../http";
import { jsonBody, type Route } from "../router";
import { fromBase64 } from "../../packages/client/src/sign";
import { badBody, int, LANES, oneOf, onlyKeys, reqStr } from "../validate";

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
      onlyKeys(b, ["running_jobs", "disk_free_gb"]);
      const rj = b.running_jobs;
      const running = Array.isArray(rj)
        ? rj.map((x) => reqStr(x, "running_jobs[]", 200))
        : int(rj, "running_jobs");
      if (typeof b.disk_free_gb !== "number" || !Number.isFinite(b.disk_free_gb) || b.disk_free_gb < 0) throw badBody("disk_free_gb must be a number >= 0");
      const at = new Date(c.now).toISOString();
      await c.env.DB.prepare("INSERT INTO heartbeats (device_id, at, running_jobs, disk_free_gb) VALUES (?, ?, ?, ?)")
        .bind(c.caller.deviceId, at, JSON.stringify(running), b.disk_free_gb)
        .run();
      return json({ ok: true, at });
    },
  },
];
