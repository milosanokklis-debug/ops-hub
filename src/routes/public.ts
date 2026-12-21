/** Public routes under /p (contract v2): each carries its own proof. */
import { githubHook } from "../github";
import { mcp } from "../mcp";
import { HttpError, json } from "../http";
import { sha256Hex, verifyLink, type LinkPayload } from "../links";
import { applyProgress, parseProgress } from "../progress";
import { badBody, onlyKeys } from "../validate";
import { decideProposal } from "./proposals";

export interface PublicCtx { env: Env; request: Request; url: URL; raw: Uint8Array<ArrayBuffer>; body: string; now: number; waitUntil: (p: Promise<unknown>) => void }

const badLink = () => new HttpError(401, "bad_proof", "bad or expired link");
const methodNotAllowed = () => new HttpError(405, "method_not_allowed", "this route does not take that method");

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** GET: a page with one button that POSTs the same link. GET itself changes nothing. */
function linkPage(): Response {
  const html = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>ops-hub</title>
<form method="post"><p>${esc("Tap to send this answer to the hub.")}</p><button type="submit">Send</button></form>`;
  return new Response(html, {
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
      "x-frame-options": "DENY",
      "content-security-policy": "default-src 'none'; form-action 'self'",
    },
  });
}

async function oneTap(c: PublicCtx, token: string): Promise<Response> {
  const p = await verifyLink(c.env.LINK_SECRET, token, Math.floor(c.now / 1000));
  if (!p) throw badLink();
  if (c.request.method === "GET") return linkPage();
  if (c.request.method !== "POST") throw methodNotAllowed();
  let minutes: number | null = null;
  if (p.t) {
    // A JSON body may carry minutes_left for a Partly link; a form post has none.
    let b: Record<string, unknown> = {};
    if (c.body && (c.request.headers.get("content-type") ?? "").includes("application/json")) {
      try {
        b = JSON.parse(c.body) as Record<string, unknown>;
      } catch {
        throw badBody("body is not valid JSON");
      }
      if (!b || typeof b !== "object" || Array.isArray(b)) throw badBody("body must be a JSON object");
      onlyKeys(b, ["minutes_left"]);
    }
    minutes = parseProgress({ answer: p.a, minutes_left: b.minutes_left }).minutes;
  }
  const db = c.env.DB;
  const hash = await sha256Hex(token);
  const used = await db.prepare("INSERT INTO link_uses (token_hash, at) VALUES (?, ?) ON CONFLICT (token_hash) DO NOTHING RETURNING token_hash")
    .bind(hash, new Date(c.now).toISOString()).first();
  if (!used) return json({ ok: true, applied: false, reason: "already_applied" });
  try {
    return await applyLink(c, p, minutes);
  } catch (e) {
    // A failed apply does not burn the link: the owner can tap again.
    try {
      await db.prepare("DELETE FROM link_uses WHERE token_hash = ?").bind(hash).run();
    } catch (d) {
      console.error("link_uses cleanup failed", d);
    }
    throw e;
  }
}

async function applyLink(c: PublicCtx, p: LinkPayload, minutes: number | null): Promise<Response> {
  const db = c.env.DB;
  if (p.p) {
    const prop = await decideProposal(db, p.p, p.a as "approve" | "reject", "link", c.now);
    return json(prop ? { ok: true, applied: true, proposal: prop } : { ok: true, applied: false, reason: "already_decided" });
  }
  try {
    const r = await applyProgress(c.env, c.waitUntil, p.t!, p.a as "done" | "partly" | "not_started", minutes, { actor: "link", lane: null }, c.now);
    return json(r.applied ? { ok: true, applied: true, task: r.task } : { ok: true, applied: false, reason: "task_closed", task: r.task });
  } catch (e) {
    if (e instanceof HttpError && e.status === 409) return json({ ok: true, applied: false, reason: "task_closed" });
    throw e;
  }
}

/** The D1 usage key of a /p/* request: the route's pattern, never the path, which can carry a token. */
export function publicKey(method: string, path: string): string {
  const m = /^\/p\/(?:(a)\/[^/]+|(mcp)(?:\/[^/]+)?|(github))$/.exec(path);
  if (!m || method !== "POST") return "route:other";
  return m[1] ? "route:POST /p/a/:id" : `route:POST /p/${m[2] ?? m[3]}`;
}

/** Dispatches /p/*; null when no public route matches. */
export async function handlePublic(c: PublicCtx): Promise<Response | null> {
  const path = c.url.pathname;
  const a = /^\/p\/a\/([^/]+)$/.exec(path);
  if (a) return oneTap(c, a[1]);
  const m = /^\/p\/mcp(?:\/([^/]+))?$/.exec(path);
  if (m) {
    let token: string | null = null;
    if (m[1]) {
      try {
        token = decodeURIComponent(m[1]);
      } catch {
        throw new HttpError(401, "bad_proof", "bad MCP token");
      }
    }
    return mcp(c.env, c.request, token, c.body, c.now, c.waitUntil);
  }
  if (path === "/p/github") return githubHook(c.env, c.request, c.raw, c.body, c.now);
  return null;
}
