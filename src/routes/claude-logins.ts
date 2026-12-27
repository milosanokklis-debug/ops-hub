/**
 * Contract v3.105: the owner signs a device in to Claude from the site. The device runs `claude auth login`, posts its
 * sign-in link, takes the one-time code the owner pastes and reports how it ended. The login's PKCE verifier and its
 * tokens never leave the device, so the code alone is of no use; it is deleted when the device takes it.
 */
import { scrub } from "../connections";
import { HttpError, json, notFound } from "../http";
import { jsonBody, type Ctx, type Route } from "../router";
import { badBody, bool, onlyKeys, reqStr } from "../validate";
import { sweepCommands } from "./commands";

const HOSTS = ["claude.ai", "claude.com", "platform.claude.com", "console.anthropic.com"];
const CODE = /^[A-Za-z0-9._~#-]{8,1000}$/;

interface Row { id: string; device_id: string; device_name: string; state: string; created_at: string; result: string | null; url: string | null; code: string | null; code_at: string | null }

const SELECT = `SELECT c.id, c.device_id, d.name AS device_name, c.state, c.created_at, c.result, l.url, l.code, l.code_at
  FROM commands c JOIN devices d ON d.id = c.device_id LEFT JOIN claude_logins l ON l.command_id = c.id WHERE c.kind = 'claude_login' AND `;

/** waiting: the device has not posted its link; open: the link waits for the owner; checking: a code was sent; done. */
function view(r: Row) {
  const state = r.state === "done" ? "done" : r.code_at ? "checking" : r.url ? "open" : "waiting";
  const result = r.state !== "done" ? null : r.result ? JSON.parse(r.result) : { ok: false, note: "timed out: the device did not finish the sign-in" };
  return { id: r.id, device_id: r.device_id, device_name: r.device_name, state, url: state === "open" ? r.url : null, created_at: r.created_at, result };
}

async function find(c: Ctx, id: string): Promise<Row> {
  const r = await c.env.DB.prepare(`${SELECT} c.id = ?`).bind(id).first<Row>();
  if (!r) throw notFound("no such sign-in");
  if (c.caller.kind === "device" && r.device_id !== c.caller.deviceId) throw new HttpError(403, "forbidden", "not this device's sign-in");
  return r;
}

const over = () => new HttpError(409, "bad_state", "this sign-in is over; start a new one");

/** A Claude sign-in page over https, so a device can never send the owner to another site. */
function signInUrl(v: unknown): string {
  const s = reqStr(v, "url", 4000);
  const u = URL.parse(s);
  if (!u || u.protocol !== "https:" || u.username || u.password || u.port || !HOSTS.includes(u.hostname) || !u.pathname.endsWith("/oauth/authorize"))
    throw badBody("url must be a Claude sign-in link");
  return s;
}

async function start(c: Ctx): Promise<Response> {
  const b = jsonBody(c);
  onlyKeys(b, ["device"]);
  const device = reqStr(b.device, "device", 200);
  const db = c.env.DB;
  const known = await db.prepare("SELECT 1 FROM connections WHERE device_id = ? AND kind = 'claude_login' AND source = 'opsctl' LIMIT 1").bind(device).first();
  if (!known) throw notFound("this device has not reported a Claude login");
  await sweepCommands(db, c.now);
  const id = crypto.randomUUID();
  const [ins] = await db.batch([
    db.prepare("INSERT OR IGNORE INTO commands (id, kind, device_id, state, created_at, created_by, reason) VALUES (?, 'claude_login', ?, 'pending', ?, ?, 'manual')")
      .bind(id, device, new Date(c.now).toISOString(), c.caller.actor),
    db.prepare(`INSERT INTO claude_logins (device_id, command_id) SELECT device_id, id FROM commands WHERE id = ?
      ON CONFLICT (device_id) DO UPDATE SET command_id = excluded.command_id, url = NULL, code = NULL, code_at = NULL`).bind(id),
  ]);
  if (ins.meta.changes > 0) return json(view(await find(c, id)));
  const active = await db.prepare(`${SELECT} c.device_id = ? AND c.state IN ('pending', 'running')`).bind(device).first<Row>();
  if (active) return json(view(active));
  throw new HttpError(409, "busy", "another command is running on this device; try again in a few minutes");
}

async function sendCode(c: Ctx): Promise<Response> {
  const b = jsonBody(c);
  onlyKeys(b, ["code"]);
  const code = typeof b.code === "string" ? b.code.trim() : "";
  if (!CODE.test(code)) throw badBody("code must be the code the Claude sign-in page shows");
  const [id] = c.params;
  const r = await c.env.DB.prepare(`UPDATE claude_logins SET code = ?1, code_at = ?2 WHERE command_id = ?3 AND url IS NOT NULL AND code_at IS NULL
      AND EXISTS (SELECT 1 FROM commands WHERE id = ?3 AND state = 'running')`).bind(code, new Date(c.now).toISOString(), id).run();
  const row = await find(c, id);
  if (!r.meta.changes) throw row.state === "done" ? over() : new HttpError(409, "bad_state", row.code_at ? "a code was already sent" : "the device has not opened the sign-in yet");
  return json(view(row));
}

/** Ends a sign-in once and deletes its link and code. */
async function finish(c: Ctx, result: { ok: boolean; note: string }): Promise<Response> {
  const [id] = c.params;
  await find(c, id);
  const db = c.env.DB;
  const [done] = await db.batch([
    db.prepare("UPDATE commands SET state = 'done', finished_at = ?, result = ? WHERE id = ? AND kind = 'claude_login' AND state IN ('pending', 'running')")
      .bind(new Date(c.now).toISOString(), JSON.stringify(result), id),
    db.prepare("UPDATE claude_logins SET url = NULL, code = NULL WHERE command_id = ?").bind(id),
  ]);
  if (!done.meta.changes) throw over();
  return json(view(await find(c, id)));
}

// ---- Device routes: the caller's own sign-in only ----

async function postUrl(c: Ctx): Promise<Response> {
  const b = jsonBody(c);
  onlyKeys(b, ["url"]);
  const url = signInUrl(b.url);
  const row = await find(c, c.params[0]);
  if (row.state !== "running") throw over();
  await c.env.DB.prepare("UPDATE claude_logins SET url = ? WHERE command_id = ? AND code_at IS NULL").bind(url, row.id).run();
  return json({ ok: true });
}

async function takeCode(c: Ctx): Promise<Response> {
  const row = await find(c, c.params[0]);
  if (row.state !== "running") throw over();
  if (row.code) await c.env.DB.prepare("UPDATE claude_logins SET code = NULL WHERE command_id = ?").bind(row.id).run();
  return json({ code: row.code });
}

export const claudeLoginRoutes: Route[] = [
  { method: "POST", pattern: /^\/claude-logins$/, bases: ["person"], handler: start },
  { method: "GET", pattern: /^\/claude-logins\/([^/]+)$/, bases: ["person"], handler: async (c) => json(view(await find(c, c.params[0]))) },
  { method: "POST", pattern: /^\/claude-logins\/([^/]+)\/code$/, bases: ["person"], handler: sendCode },
  { method: "POST", pattern: /^\/claude-logins\/([^/]+)\/cancel$/, bases: ["person"], handler: (c) => finish(c, { ok: false, note: "cancelled" }) },
  { method: "POST", pattern: /^\/claude-logins\/([^/]+)\/url$/, bases: ["device"], handler: postUrl },
  { method: "POST", pattern: /^\/claude-logins\/([^/]+)\/take-code$/, bases: ["device"], handler: takeCode },
  {
    method: "POST",
    pattern: /^\/claude-logins\/([^/]+)\/result$/,
    bases: ["device"],
    handler: async (c) => {
      const b = jsonBody(c);
      onlyKeys(b, ["ok", "note"]);
      return finish(c, { ok: bool(b.ok, "ok"), note: scrub(reqStr(b.note, "note", 1000)) });
    },
  },
];
