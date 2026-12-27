/**
 * Sealing a value for one device (contract v3.110): a new ephemeral P-256 key, ECDH with the device's one-time public
 * key, HKDF-SHA256 and AES-256-GCM. Pure Web Crypto, for the owner's browser; `ops-hub sealed-receive` opens it.
 *
 * Sealed text: base64 of the ephemeral public key (65 bytes, uncompressed), the IV (12 bytes) and the ciphertext with
 * its tag. The request it is for is additional data, so it opens for that command, device and connection only.
 */
import { fromBase64, toBase64 } from "./sign.js";

export interface SealFor { command: string; device: string; name: string }

const P256 = { name: "ECDH", namedCurve: "P-256" } as const;
const POINT = 65;
const IV = 12;
const enc = new TextEncoder();

const context = (f: SealFor) => enc.encode(JSON.stringify(["ops-hub sealed credential v1", f.command, f.device, f.name]));

const newPair = () => crypto.subtle.generateKey(P256, false, ["deriveBits"]) as Promise<CryptoKeyPair>;
const rawPublic = async (pair: CryptoKeyPair) => new Uint8Array((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer);

function join(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const all = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  parts.reduce((at, p) => (all.set(p, at), at + p.length), 0);
  return all;
}

/** The AES key both sides derive; the two public keys (sender's first) are the salt. */
async function aesKey(mine: CryptoKey, theirs: Uint8Array<ArrayBuffer>, salt: Uint8Array<ArrayBuffer>, usage: "encrypt" | "decrypt"): Promise<CryptoKey> {
  const secret = await crypto.subtle.deriveBits({ name: "ECDH", public: await crypto.subtle.importKey("raw", theirs, P256, false, []) }, mine, 256);
  const hkdf = await crypto.subtle.importKey("raw", secret, "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt, info: enc.encode("ops-hub sealed credential v1") }, hkdf, { name: "AES-GCM", length: 256 }, false, [usage]);
}

/** Seals `value` to the device's one-time public key (base64), for exactly the request `f`. */
export async function seal(publicKey: string, value: string, f: SealFor): Promise<string> {
  const device = fromBase64(publicKey);
  const pair = await newPair();
  const mine = await rawPublic(pair);
  const iv = crypto.getRandomValues(new Uint8Array(IV));
  const key = await aesKey(pair.privateKey, device, join(mine, device), "encrypt");
  const text = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: context(f) }, key, enc.encode(value));
  return toBase64(join(mine, iv, new Uint8Array(text)));
}

/** A one-time receiver: its public key to publish, and `open`, which rejects anything not sealed to it for `f`. */
export async function receiver(): Promise<{ publicKey: string; open: (sealed: string, f: SealFor) => Promise<string> }> {
  const pair = await newPair();
  const mine = await rawPublic(pair);
  return {
    publicKey: toBase64(mine),
    open: async (sealed, f) => {
      const all = fromBase64(sealed);
      const theirs = all.slice(0, POINT);
      const key = await aesKey(pair.privateKey, theirs, join(theirs, mine), "decrypt");
      const value = await crypto.subtle.decrypt({ name: "AES-GCM", iv: all.slice(POINT, POINT + IV), additionalData: context(f) }, key, all.slice(POINT + IV));
      return new TextDecoder().decode(value);
    },
  };
}
