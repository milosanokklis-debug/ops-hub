/**
 * Contract v3.110: the owner gives a device a credential on the site. The device's child posts a one-time public key,
 * the owner's browser seals the value to it (packages/client/src/seal.ts), and the device takes the sealed text once.
 * The hub never sees the value and deletes the sealed text when it is taken and when the command ends.
 */
import { isOwner } from "../auth";
import { scrub } from "../connections";
import { HttpError, json, notFound } from "../http";
import { jsonBody, type Ctx, type Route } from "../router";
import { badBody, bool, onlyKeys, reqStr } from "../validate";
import { sweepCommands } from "./commands";
import { clearAsks } from "./connections";
import { badState, forbidden } from "./jobs/shared";

/** Base64 of an uncompressed P-256 point (65 bytes, the first is 0x04), alone or followed by the IV and ciphertext. */
const PUBLIC_KEY = /^B[A-Za-z0-9+/]{86}=$/;
const SEALED = /^B[A-Za-z0-9+/]{127,11998}={0,2}$/;

interface Row { id: string; device_id: string; device_name: string; state: string; created_at: string; result: string | null; name: string | null; public_key: string | null; sealed: string | null; sealed_at: string | null }

const SELECT = `SELECT c.id, c.device_id, d.name AS device_name, c.state, c.created_at, c.result, s.name, s.public_key, s.sealed, s.sealed_at
  FROM commands c JOIN devices d ON d.id = c.device_id LEFT JOIN sealed_credentials s ON s.command_id = c.id WHERE c.kind = 'credential' AND `;

/** waiting: the device has not posted its key; open: the owner can send; checking: the value was sent; done. */
function view(r: Row) {
  const state = r.state === "done" ? "done" : r.sealed_at ? "checking" : r.public_key ? "open" : "waiting";
  const result = r.state !== "done" ? null : r.result ? JSON.parse(r.result) : { ok: false, note: "timed out: the device did not finish" };
  return { id: r.id, device_id: r.device_id, device_name: r.device_name, name: r.name, state, public_key: state === "open" ? r.public_key : null, created_at: r.created_at, result };
}

async function find(c: Ctx): Promise<Row> {
  const r = await c.env.DB.prepare(`${SELECT} c.id = ?`).bind(c.params[0]).first<Row>();
  if (!r) throw notFound("no such credential request");
  if (c.caller.kind === "device" && r.device_id !== c.caller.deviceId) throw new HttpError(403, "forbidden", "not this device's credential request");
  return r;
}

const over = () => badState("this request is over; start a new one");
function ownerOnly(c: Ctx): void {
  if (!isOwner(c.caller)) throw forbidden("only the owner gives a device a credential");
}

async function start(c: Ctx): Promise<Response> {
  ownerOnly(c);
  const b = jsonBody(c);
  onlyKeys(b, ["device", "name"]);
  const device = reqStr(b.device, "device", 200);
  const name = reqStr(b.name, "name", 200);
  const db = c.env.DB;
  const known = await db.prepare(`SELECT 1 FROM connections WHERE device_id = ? AND name = ? AND source = 'opsctl'
      AND (kind = 'device_credential' OR (kind = 'mcp_server' AND detail LIKE 'lane key: %'))`).bind(device, name).first();
  if (!known) throw notFound("this device has not reported a credential of that name");
  await sweepCommands(db, c.now);
  const id = crypto.randomUUID();
  const [ins] = await db.batch([
    db.prepare("INSERT OR IGNORE INTO commands (id, kind, device_id, state, created_at, created_by, reason) VALUES (?, 'credential', ?, 'pending', ?, ?, 'manual')")
      .bind(id, device, new Date(c.now).toISOString(), c.caller.actor),
    db.prepare(`INSERT INTO sealed_credentials (device_id, command_id, name) SELECT device_id, id, ?2 FROM commands WHERE id = ?1
      ON CONFLICT (device_id) DO UPDATE SET command_id = excluded.command_id, name = excluded.name, public_key = NULL, sealed = NULL, sealed_at = NULL`).bind(id, name),
  ]);
  const active = await db.prepare(`${SELECT} c.device_id = ? AND c.state IN ('pending', 'running')`).bind(device).first<Row>();
  if (active && (ins.meta.changes > 0 || active.name === name)) return json(view(active));
  throw new HttpError(409, "busy", "another command is running on this device; try again in a few minutes");
}

async function send(c: Ctx): Promise<Response> {
  ownerOnly(c);
  const b = jsonBody(c);
  onlyKeys(b, ["sealed"]);
  if (typeof b.sealed !== "string" || !SEALED.test(b.sealed)) throw badBody("sealed must be the text the browser sealed");
  const r = await c.env.DB.prepare(`UPDATE sealed_credentials SET sealed = ?1, sealed_at = ?2 WHERE command_id = ?3 AND public_key IS NOT NULL AND sealed_at IS NULL
      AND EXISTS (SELECT 1 FROM commands WHERE id = ?3 AND state = 'running')`).bind(b.sealed, new Date(c.now).toISOString(), c.params[0]).run();
  const row = await find(c);
  if (!r.meta.changes) throw row.state === "done" ? over() : badState(row.sealed_at ? "a value was already sent" : "the device is not ready yet");
  return json(view(row));
}

/** Ends a request once; the trigger of migration 0076 deletes its key and sealed text. */
async function finish(c: Ctx, result: { ok: boolean; note: string }): Promise<Response> {
  const { id } = await find(c);
  const done = await c.env.DB.prepare("UPDATE commands SET state = 'done', finished_at = ?, result = ? WHERE id = ? AND state IN ('pending', 'running')")
    .bind(new Date(c.now).toISOString(), JSON.stringify(result), id).run();
  if (!done.meta.changes) throw over();
  return json(view(await find(c)));
}

// ---- Device routes: the caller's own request only ----

async function postKey(c: Ctx): Promise<Response> {
  const b = jsonBody(c);
  onlyKeys(b, ["public_key"]);
  const row = await find(c);
  if (typeof b.public_key !== "string" || !PUBLIC_KEY.test(b.public_key)) throw badBody("public_key must be a raw P-256 public key in base64");
  if (row.state !== "running") throw over();
  const r = await c.env.DB.prepare("UPDATE sealed_credentials SET public_key = ? WHERE command_id = ? AND public_key IS NULL").bind(b.public_key, row.id).run();
  if (!r.meta.changes) throw badState("this request already has a public key");
  return json({ ok: true });
}

async function take(c: Ctx): Promise<Response> {
  const row = await find(c);
  if (row.state !== "running") throw over();
  if (row.sealed) {
    const r = await c.env.DB.prepare("UPDATE sealed_credentials SET sealed = NULL WHERE command_id = ? AND sealed IS NOT NULL").bind(row.id).run();
    if (!r.meta.changes) return json({ sealed: null });
  }
  return json({ sealed: row.sealed });
}

export const credentialRoutes: Route[] = [
  { method: "POST", pattern: /^\/credentials$/, bases: ["person"], handler: start },
  { method: "GET", pattern: /^\/credentials\/([^/]+)$/, bases: ["person"], handler: async (c) => json(view(await find(c))) },
  { method: "POST", pattern: /^\/credentials\/([^/]+)\/sealed$/, bases: ["person"], handler: send },
  {
    method: "POST",
    pattern: /^\/credentials\/([^/]+)\/cancel$/,
    bases: ["person"],
    handler: (c) => {
      ownerOnly(c);
      return finish(c, { ok: false, note: "cancelled" });
    },
  },
  { method: "POST", pattern: /^\/credentials\/([^/]+)\/key$/, bases: ["device"], handler: postKey },
  { method: "POST", pattern: /^\/credentials\/([^/]+)\/take$/, bases: ["device"], handler: take },
  {
    method: "POST",
    pattern: /^\/credentials\/([^/]+)\/result$/,
    bases: ["device"],
    handler: async (c) => {
      const b = jsonBody(c);
      onlyKeys(b, ["ok", "note"]);
      const ok = bool(b.ok, "ok");
      const { name } = await find(c);
      const res = await finish(c, { ok, note: scrub(reqStr(b.note, "note", 1000)) });
      if (ok && name) {
        const kind = await c.env.DB.prepare("SELECT kind FROM connections WHERE device_id = ? AND name = ?").bind(c.caller.deviceId!, name).first("kind");
        await clearAsks(c.env.DB, c.caller.lane!, [name], new Date(c.now).toISOString(), kind === "mcp_server" ? null : c.caller.actor);
      }
      return res;
    },
  },
];
