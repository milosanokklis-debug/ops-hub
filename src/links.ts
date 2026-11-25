/**
 * Signed one-tap links (contract v2.8): /p/a/<payload>.<signature>, payload = base64url JSON {n, a, t?, p?, e},
 * signature = base64url HMAC-SHA256(payload text, LINK_SECRET).
 */
export type LinkAction = "done" | "partly" | "not_started" | "approve" | "reject";
export interface LinkPayload { n: string; a: LinkAction; t?: string; p?: string; e: number }

export const LINK_TTL_SEC = 7 * 24 * 3600;
const TASK_ACTIONS = ["done", "partly", "not_started"];
const PROPOSAL_ACTIONS = ["approve", "reject"];

const enc = new TextEncoder();
const b64url = (b: Uint8Array) => btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

function unb64url(s: string): Uint8Array<ArrayBuffer> | null {
  if (!/^[A-Za-z0-9_-]*$/.test(s)) return null;
  try {
    const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (s.length % 4)) % 4));
    return Uint8Array.from(bin, (ch) => ch.charCodeAt(0));
  } catch {
    return null;
  }
}

const hmacKey = (secret: string, use: "sign" | "verify") => crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [use]);

export async function signLink(secret: string, payload: LinkPayload): Promise<string> {
  const p = b64url(enc.encode(JSON.stringify(payload)));
  return `${p}.${b64url(new Uint8Array(await crypto.subtle.sign("HMAC", await hmacKey(secret, "sign"), enc.encode(p))))}`;
}

/** The payload of a valid, unexpired token; null for anything else (also when the secret is unset). */
export async function verifyLink(secret: string | undefined, token: string, nowSec: number): Promise<LinkPayload | null> {
  if (!secret || token.length > 4096) return null;
  const dot = token.lastIndexOf(".");
  if (dot <= 0) return null;
  const p = token.slice(0, dot);
  const sig = unb64url(token.slice(dot + 1));
  const raw = unb64url(p);
  if (!sig || !raw || sig.length !== 32) return null;
  // Only the canonical spelling verifies, so spare base64 bits cannot turn one link into several.
  if (b64url(sig) !== token.slice(dot + 1) || b64url(raw) !== p) return null;
  // crypto.subtle.verify compares in constant time.
  if (!(await crypto.subtle.verify("HMAC", await hmacKey(secret, "verify"), sig, enc.encode(p)))) return null;
  let v: LinkPayload;
  try {
    v = JSON.parse(new TextDecoder().decode(raw)) as LinkPayload;
  } catch {
    return null;
  }
  if (!v || typeof v !== "object" || typeof v.n !== "string" || typeof v.e !== "number" || v.e <= nowSec) return null;
  if (v.t !== undefined && v.p !== undefined) return null;
  if (TASK_ACTIONS.includes(v.a)) return typeof v.t === "string" && v.t ? v : null;
  if (PROPOSAL_ACTIONS.includes(v.a)) return typeof v.p === "string" && v.p ? v : null;
  return null;
}

export async function sha256Hex(s: string): Promise<string> {
  return [...new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(s)))].map((x) => x.toString(16).padStart(2, "0")).join("");
}
