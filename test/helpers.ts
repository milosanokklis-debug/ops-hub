import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import type { Lane } from "../src/auth";
import { exportJWK, generateKeyPair, SignJWT, createLocalJWKSet, type JWTPayload } from "jose";
import worker from "../src/index";
import { __setAccessKeyGetter } from "../src/auth";
import { generateDeviceKeys, importPrivateKey, signRequest } from "../packages/client/src/sign";

export const BASE = "https://hub.test";
export const TEAM = "https://little-heart-1c6e.cloudflareaccess.com";
export const AUD = "test-aud";

/** Calls the Worker module directly, so test seams set here are visible to it. */
export async function call(req: Request): Promise<Response> {
  const ctx = createExecutionContext();
  const res = await worker.fetch(req, env, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}

export interface TestDevice { id: string; lane: Lane; publicKey: string; key: CryptoKey }

let n = 0;
/** Inserts a device straight into D1 (registration through the API is tested in devices.test.ts). */
export async function makeDevice(lane: Lane): Promise<TestDevice> {
  const keys = await generateDeviceKeys();
  const id = `dev-${lane}-${++n}-${crypto.randomUUID().slice(0, 8)}`;
  await env.DB.prepare("INSERT INTO devices (id, name, lane, public_key, created_at) VALUES (?, ?, ?, ?, ?)")
    .bind(id, id, lane, keys.publicKey, new Date().toISOString()).run();
  return { id, lane, publicKey: keys.publicKey, key: await importPrivateKey(keys.privateKey) };
}

export interface SignOpts { timestamp?: number; key?: CryptoKey; deviceId?: string; tamperBody?: string }

/** A signed request from a device. path is relative to /d/v1 (may carry a query string). */
export async function deviceReq(d: TestDevice, method: string, path: string, body?: unknown, o: SignOpts = {}): Promise<Request> {
  const full = `/d/v1${path}`;
  const text = body === undefined ? "" : JSON.stringify(body);
  const headers = await signRequest({ deviceId: o.deviceId ?? d.id, privateKey: o.key ?? d.key, method, path: full, body: text, timestamp: o.timestamp });
  const sent = o.tamperBody ?? text;
  return new Request(BASE + full, { method, headers: { ...headers, "content-type": "application/json" }, body: sent === "" ? undefined : sent });
}

export const deviceCall = async (d: TestDevice, method: string, path: string, body?: unknown, o?: SignOpts) =>
  call(await deviceReq(d, method, path, body, o));

// ---- Cloudflare Access ----
const accessKeys = (async () => {
  const good = await generateKeyPair("RS256", { extractable: true });
  const bad = await generateKeyPair("RS256", { extractable: true });
  const jwk = { ...(await exportJWK(good.publicKey)), kid: "k1", alg: "RS256" };
  __setAccessKeyGetter(createLocalJWKSet({ keys: [jwk] }));
  return { good, bad };
})();

export async function accessToken(claims: JWTPayload = { email: "owner@example.edu" }, o: { aud?: string; iss?: string; expSec?: number; wrongKey?: boolean } = {}): Promise<string> {
  const k = await accessKeys;
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({ type: "app", ...claims })
    .setProtectedHeader({ alg: "RS256", kid: "k1" })
    .setIssuer(o.iss ?? TEAM)
    .setAudience(o.aud ?? AUD)
    .setIssuedAt(now - 10)
    .setExpirationTime(now + (o.expSec ?? 300))
    .sign(o.wrongKey ? k.bad.privateKey : k.good.privateKey);
}

/** A request from a person (Access user token by default). path is relative to /v1. */
export async function personReq(method: string, path: string, body?: unknown, token?: string | null): Promise<Request> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  const t = token === undefined ? await accessToken() : token;
  if (t) headers["Cf-Access-Jwt-Assertion"] = t;
  return new Request(`${BASE}/v1${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
}

export const personCall = async (method: string, path: string, body?: unknown, token?: string | null) =>
  call(await personReq(method, path, body, token));

export const nowSec = () => Math.floor(Date.now() / 1000);

export async function countRows(table: string, where = "1=1", ...binds: unknown[]): Promise<number> {
  const r = await env.DB.prepare(`SELECT count(*) AS n FROM ${table} WHERE ${where}`).bind(...binds).first<{ n: number }>();
  return r?.n ?? 0;
}
