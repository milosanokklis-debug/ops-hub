/**
 * Proof for the two kinds of caller (Shared contract v1):
 *   /d/v1/*  Ed25519 device signature over METHOD\nPATH\nTIMESTAMP\nsha256hex(body); PATH = pathname + query as sent.
 *   /v1/*    Cloudflare Access application token in Cf-Access-Jwt-Assertion (user or service token).
 * Every failure is 401 bad_proof.
 */
import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from "jose";
import { canonicalString, verifySignature } from "../packages/client/src/sign";
import { HttpError } from "./http";

export type Lane = "personal" | "work" | "hub";
/** v3.92: whose console it is: a lane's, or the Concierge's (a console key only, never a job's or device's lane). */
export type ConsoleKey = Lane | "concierge";

export interface Caller {
  kind: "device" | "person";
  /** Event actor: device:<id>, person:<email> or service:<common_name>. */
  actor: string;
  /** The device's lane; null for a person (sees both lanes). */
  lane: Lane | null;
  deviceId?: string;
  /** v3.16: the X-Console-Token header a device sent; only the console turn and /console/jobs routes read it. */
  turnToken?: string;
  /** v3.16: a lane console acting inside a live turn (actor console:<lane>, no device id). */
  console?: boolean;
  /** v3.25: the kind of the console's live turn (owner or event); set with `console`. */
  turnKind?: string | null;
  /** v3.76: the project of a project console's turn; set with `console`, null on a lane terminal. */
  projectId?: string | null;
  /** v3.92: a person proven to be the owner: an OWNER_EMAILS email in a verified token. Never the owner-site fallback. */
  ownerVerified?: boolean;
  /** v3.108: the owner's own site (OWNER_SITE_CLIENT_IDS), with or without a forwarded owner token. */
  ownerSite?: boolean;
  /** v3.92: the Concierge acting in one lane inside a live turn (set with `console`): what its concierge.action event names. */
  concierge?: { command: string; turnId: string; owner: string };
}

const MAX_SKEW_SEC = 60;
const badProof = (detail: string) => new HttpError(401, "bad_proof", detail);

export async function authenticateDevice(request: Request, env: Env, body: Uint8Array<ArrayBuffer>, nowMs: number): Promise<Caller> {
  const id = request.headers.get("X-Device-Id");
  const ts = request.headers.get("X-Timestamp");
  const sig = request.headers.get("X-Signature");
  if (!id || !ts || !sig) throw badProof("X-Device-Id, X-Timestamp and X-Signature are required");
  if (!/^\d{1,12}$/.test(ts) || Math.abs(Number(ts) - nowMs / 1000) > MAX_SKEW_SEC)
    throw badProof(`timestamp must be Unix seconds within ${MAX_SKEW_SEC} s of the hub clock`);
  const device = await env.DB.prepare("SELECT id, lane, public_key FROM devices WHERE id = ?")
    .bind(id)
    .first<{ id: string; lane: Lane; public_key: string }>();
  // One detail for unknown device and bad signature, so device ids cannot be enumerated.
  if (!device) throw badProof("bad device signature");
  const url = new URL(request.url);
  const msg = await canonicalString(request.method, url.pathname + url.search, ts, body);
  if (!(await verifySignature(device.public_key, sig, msg))) throw badProof("bad device signature");
  const turnToken = request.headers.get("X-Console-Token") ?? undefined;
  return { kind: "device", actor: `device:${device.id}`, lane: device.lane, deviceId: device.id, turnToken };
}

let keyGetter: JWTVerifyGetKey | null = null;
let keyGetterTeam = "";

/** Test seam: inject the Access key getter (null restores the remote JWKS of the team domain). */
export function __setAccessKeyGetter(g: JWTVerifyGetKey | null): void {
  keyGetter = g;
  keyGetterTeam = g ? "*" : "";
}

export async function authenticatePerson(request: Request, env: Env): Promise<Caller> {
  const team = env.ACCESS_TEAM_DOMAIN;
  const aud = env.ACCESS_AUD;
  if (!team || !aud) {
    console.error("ACCESS_TEAM_DOMAIN / ACCESS_AUD not set: /v1 fails closed");
    throw badProof("invalid Access token");
  }
  const token = request.headers.get("Cf-Access-Jwt-Assertion");
  if (!token) throw badProof("Cf-Access-Jwt-Assertion is required");
  if (keyGetterTeam !== "*" && keyGetterTeam !== team) {
    keyGetter = createRemoteJWKSet(new URL(`https://${team}/cdn-cgi/access/certs`));
    keyGetterTeam = team;
  }
  let payload: Record<string, unknown>;
  try {
    ({ payload } = await jwtVerify(token, keyGetter!, {
      issuer: `https://${team}`,
      audience: aud,
      algorithms: ["RS256"],
      requiredClaims: ["exp"],
    }));
  } catch {
    throw badProof("invalid Access token");
  }
  // User tokens carry email; service tokens carry an empty sub and the client id in common_name.
  if (typeof payload.email === "string" && payload.email) {
    const email = payload.email.toLowerCase();
    return { kind: "person", actor: `person:${email}`, lane: null, ownerVerified: ownerEmails(env).includes(email) };
  }
  if (typeof payload.common_name === "string" && payload.common_name) {
    const owner = await forwardedOwner(request, env, team, payload.common_name);
    return { kind: "person", actor: owner ? `person:${owner.email}` : `service:${payload.common_name}`, lane: null, ownerVerified: !!owner?.verified, ownerSite: ownerSite(env, payload.common_name) };
  }
  throw badProof("Access token has neither email nor common_name");
}

const csv = (s: string | undefined) => (s ?? "").split(",").map((x) => x.trim()).filter(Boolean);

const ownerSite = (env: Env, clientId: string) => csv(env.OWNER_SITE_CLIENT_IDS).includes(clientId);

/** The owner in person or through the owner's site; any other service token is a person too, but not the owner. */
export const isOwner = (caller: Caller) => !!(caller.ownerVerified || caller.ownerSite);

const ownerEmails = (env: Env) => csv(env.OWNER_EMAILS).map((e) => e.toLowerCase());

async function forwardedOwner(request: Request, env: Env, team: string, clientId: string): Promise<{ email: string; verified: boolean } | null> {
  const token = request.headers.get("X-Owner-Access-Jwt");
  if (token === null) return null;
  const emails = ownerEmails(env);
  const site = ownerSite(env, clientId);
  const skip = (why: string) => {
    if (!site) {
      console.warn(`X-Owner-Access-Jwt ignored for service:${clientId}: ${why}`);
      return null;
    }
    console.warn(`X-Owner-Access-Jwt not verified for owner site service:${clientId}: ${why}; recorded as the owner`);
    return { email: emails[0] ?? "owner", verified: false };
  };
  const aud = env.OWNER_FORWARD_AUD;
  const ids = csv(env.OWNER_FORWARD_CLIENT_IDS);
  if (!aud || !ids.length || !emails.length) return skip("owner forwarding is not configured");
  if (!ids.includes(clientId)) return skip("client id not in OWNER_FORWARD_CLIENT_IDS");
  let payload: Record<string, unknown>;
  try {
    ({ payload } = await jwtVerify(token, keyGetter!, { issuer: `https://${team}`, audience: aud, algorithms: ["RS256"], requiredClaims: ["exp"] }));
  } catch (e) {
    return skip(`invalid token (${(e as { code?: string }).code ?? "error"})`);
  }
  const email = typeof payload.email === "string" ? payload.email.toLowerCase() : "";
  if (!email) return skip("token has no email");
  if (!emails.includes(email)) return skip("email not in OWNER_EMAILS");
  return { email, verified: true };
}

// ---- Contract v3.16: console turn tokens ----

const b64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

/** A new turn token: 32 random bytes, base64url (43 characters). */
export const newTurnToken = () => b64url(crypto.getRandomValues(new Uint8Array(32)));

/** SHA-256 hex of a turn token; the hub stores only this. */
export async function hashTurnToken(token: string): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token)));
  return [...d].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export const badTurnToken = () => new HttpError(401, "bad_turn_token", "a live console turn token of this device is required (X-Console-Token)");
