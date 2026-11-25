import { describe, expect, it } from "vitest";
import { canonicalString, generateDeviceKeys, importPrivateKey, sha256Hex, signRequest, verifySignature } from "../src/sign.js";

const EMPTY_SHA = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
// sha256('{"a":1}'), computed independently with `printf '{"a":1}' | sha256sum`
const A1_SHA = "015abd7f5cc57a2dd94b7590f04ad8084273905ee33ec5cebeae62276a97f862";

describe("signing", () => {
  it("AC-2.1 string to sign is METHOD, PATH, TIMESTAMP, sha256(body) joined by newlines", async () => {
    expect(await sha256Hex("")).toBe(EMPTY_SHA);
    expect(await canonicalString("POST", "/d/v1/tasks/upsert", 1700000000, '{"a":1}')).toBe(
      `POST\n/d/v1/tasks/upsert\n1700000000\n${A1_SHA}`,
    );
    expect(await canonicalString("get", "/d/v1/tasks?status=open", "1700000000", "")).toBe(
      `GET\n/d/v1/tasks?status=open\n1700000000\n${EMPTY_SHA}`,
    );
  });

  it("AC-2.2 signed request carries the three headers and verifies with the public key", async () => {
    const keys = await generateDeviceKeys();
    expect(Buffer.from(keys.publicKey, "base64").length).toBe(32);
    const priv = await importPrivateKey(keys.privateKey);
    const h = await signRequest({ deviceId: "dev-1", privateKey: priv, method: "POST", path: "/d/v1/heartbeat", body: '{"a":1}', timestamp: 1700000000 });
    expect(h["X-Device-Id"]).toBe("dev-1");
    expect(h["X-Timestamp"]).toBe("1700000000");
    const msg = `POST\n/d/v1/heartbeat\n1700000000\n${A1_SHA}`;
    expect(await verifySignature(keys.publicKey, h["X-Signature"], msg)).toBe(true);
    expect(await verifySignature(keys.publicKey, h["X-Signature"], msg.replace("POST", "GET"))).toBe(false);
    const other = await generateDeviceKeys();
    expect(await verifySignature(other.publicKey, h["X-Signature"], msg)).toBe(false);
  });

  it("AC-2.2 timestamp defaults to now in seconds", async () => {
    const keys = await generateDeviceKeys();
    const h = await signRequest({ deviceId: "d", privateKey: await importPrivateKey(keys.privateKey), method: "GET", path: "/d/v1/tasks" });
    expect(Math.abs(Number(h["X-Timestamp"]) - Date.now() / 1000)).toBeLessThan(5);
  });
});
