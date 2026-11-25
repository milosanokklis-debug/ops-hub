/**
 * Device request signing for the ops-hub Shared contract v1. Pure Web Crypto, so the same code runs in
 * Node (>= 20), browsers and the Worker, which imports canonicalString and verifySignature from here.
 *
 * String to sign: METHOD, PATH, TIMESTAMP and the lowercase hex SHA-256 of the body, joined by "\n".
 * PATH is the full path as sent, including the /d/v1 base and any query string (e.g. /d/v1/tasks?status=open).
 */
const ED25519 = { name: "Ed25519" } as const;
const enc = new TextEncoder();

const toBytes = (b: string | Uint8Array<ArrayBuffer>): Uint8Array<ArrayBuffer> => (typeof b === "string" ? (enc.encode(b) as Uint8Array<ArrayBuffer>) : b);

export function toBase64(bytes: ArrayBuffer | Uint8Array): string {
  const u = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let s = "";
  for (const x of u) s += String.fromCharCode(x);
  return btoa(s);
}

export function fromBase64(b64: string): Uint8Array<ArrayBuffer> {
  const s = atob(b64);
  const u = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) u[i] = s.charCodeAt(i);
  return u;
}

export async function sha256Hex(body: string | Uint8Array<ArrayBuffer>): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", toBytes(body)));
  return Array.from(d, (x) => x.toString(16).padStart(2, "0")).join("");
}

export async function canonicalString(method: string, path: string, timestamp: number | string, body: string | Uint8Array<ArrayBuffer>): Promise<string> {
  return [method.toUpperCase(), path, String(timestamp), await sha256Hex(body)].join("\n");
}

/** A new key pair: publicKey is base64 of the raw 32 bytes (what POST /v1/devices takes); privateKey is base64 PKCS#8. */
export async function generateDeviceKeys(): Promise<{ publicKey: string; privateKey: string }> {
  const pair = (await crypto.subtle.generateKey(ED25519, true, ["sign", "verify"])) as CryptoKeyPair;
  return {
    publicKey: toBase64((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer),
    privateKey: toBase64((await crypto.subtle.exportKey("pkcs8", pair.privateKey)) as ArrayBuffer),
  };
}

export function importPrivateKey(b64Pkcs8: string): Promise<CryptoKey> {
  return crypto.subtle.importKey("pkcs8", fromBase64(b64Pkcs8), ED25519, false, ["sign"]);
}

export interface SignOptions {
  deviceId: string;
  privateKey: CryptoKey;
  method: string;
  /** Full path as sent, with base path and query string. */
  path: string;
  body?: string;
  /** Unix seconds; defaults to now. */
  timestamp?: number;
}

export async function signRequest(o: SignOptions): Promise<Record<string, string>> {
  const ts = o.timestamp ?? Math.floor(Date.now() / 1000);
  const msg = await canonicalString(o.method, o.path, ts, o.body ?? "");
  const sig = await crypto.subtle.sign(ED25519, o.privateKey, enc.encode(msg));
  return { "X-Device-Id": o.deviceId, "X-Timestamp": String(ts), "X-Signature": toBase64(sig) };
}

/** True when signatureB64 is a valid Ed25519 signature of message by the raw base64 public key. Never throws. */
export async function verifySignature(publicKeyB64: string, signatureB64: string, message: string): Promise<boolean> {
  try {
    const raw = fromBase64(publicKeyB64);
    if (raw.length !== 32) return false;
    const key = await crypto.subtle.importKey("raw", raw, ED25519, false, ["verify"]);
    return await crypto.subtle.verify(ED25519, key, fromBase64(signatureB64), enc.encode(message));
  } catch {
    return false;
  }
}
