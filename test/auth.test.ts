import { env } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import { accessToken, BASE, call, deviceCall, deviceReq, makeDevice, nowSec, personCall } from "./helpers";
import { generateDeviceKeys, importPrivateKey } from "../packages/client/src/sign";

async function expect401(res: Response) {
  expect(res.status).toBe(401);
  const b = (await res.json()) as { error: string; detail: string };
  expect(b.error).toBe("bad_proof");
  expect(typeof b.detail).toBe("string");
}

describe("device signature", () => {
  it("AC-3.1 a correctly signed request is accepted", async () => {
    const d = await makeDevice("personal");
    const res = await deviceCall(d, "GET", "/tasks");
    expect(res.status).toBe(200);
    expect(Array.isArray(await res.json())).toBe(true);
  });

  it("AC-3.1 the signature covers the query string", async () => {
    const d = await makeDevice("personal");
    expect((await deviceCall(d, "GET", "/tasks?status=open")).status).toBe(200);
    const req = await deviceReq(d, "GET", "/tasks?status=open");
    const moved = new Request(req.url.replace("status=open", "status=done"), req);
    await expect401(await call(moved));
  });

  it("AC-3.2 wrong signature, another key, or a body changed after signing gives 401", async () => {
    const d = await makeDevice("personal");
    const req = await deviceReq(d, "GET", "/tasks");
    const h = new Headers(req.headers);
    h.set("X-Signature", "A".repeat(86) + "==");
    await expect401(await call(new Request(req.url, { method: "GET", headers: h })));

    const other = await generateDeviceKeys();
    await expect401(await deviceCall(d, "GET", "/tasks", undefined, { key: await importPrivateKey(other.privateKey) }));

    const task = { source: "manual", source_id: "s", lane: "personal", kind: "personal", title: "a", url: null, due_at: null, estimate_min: null, status: "open", important: false, meta: {} };
    await expect401(await deviceCall(d, "POST", "/tasks/upsert", task, { tamperBody: JSON.stringify({ ...task, title: "b" }) }));
  });

  it("AC-3.3 a timestamp 120 s old or ahead gives 401; 30 s off is accepted", async () => {
    const d = await makeDevice("work");
    await expect401(await deviceCall(d, "GET", "/tasks", undefined, { timestamp: nowSec() - 120 }));
    await expect401(await deviceCall(d, "GET", "/tasks", undefined, { timestamp: nowSec() + 120 }));
    expect((await deviceCall(d, "GET", "/tasks", undefined, { timestamp: nowSec() - 30 })).status).toBe(200);
    expect((await deviceCall(d, "GET", "/tasks", undefined, { timestamp: nowSec() + 30 })).status).toBe(200);
  });

  it("AC-3.4 unknown device id or a missing header gives 401", async () => {
    const d = await makeDevice("work");
    await expect401(await deviceCall(d, "GET", "/tasks", undefined, { deviceId: "nobody" }));
    for (const drop of ["X-Device-Id", "X-Timestamp", "X-Signature"]) {
      const req = await deviceReq(d, "GET", "/tasks");
      const h = new Headers(req.headers);
      h.delete(drop);
      await expect401(await call(new Request(req.url, { method: "GET", headers: h })));
    }
    await expect401(await call(new Request(`${BASE}/d/v1/tasks`)));
  });
});

describe("Cloudflare Access", () => {
  const savedAud = env.ACCESS_AUD;
  afterEach(() => {
    env.ACCESS_AUD = savedAud;
  });

  it("AC-3.5 /v1 without a token, or with a wrong audience, issuer, expired or unknown-key token gives 401", async () => {
    await expect401(await personCall("GET", "/tasks", undefined, null));
    await expect401(await personCall("GET", "/tasks", undefined, "not-a-jwt"));
    await expect401(await personCall("GET", "/tasks", undefined, await accessToken(undefined, { aud: "other-aud" })));
    await expect401(await personCall("GET", "/tasks", undefined, await accessToken(undefined, { iss: "https://evil.cloudflareaccess.com" })));
    await expect401(await personCall("GET", "/tasks", undefined, await accessToken(undefined, { expSec: -60 })));
    await expect401(await personCall("GET", "/tasks", undefined, await accessToken(undefined, { wrongKey: true })));
  });

  it("AC-3.5 a device signature does not open /v1", async () => {
    const d = await makeDevice("work");
    const req = await deviceReq(d, "GET", "/tasks");
    await expect401(await call(new Request(req.url.replace("/d/v1/", "/v1/"), req)));
  });

  it("AC-3.6 a user token and a service token are both accepted", async () => {
    const user = await personCall("GET", "/tasks", undefined, await accessToken({ email: "owner@example.edu", sub: "u1" }));
    expect(user.status).toBe(200);
    const svc = await personCall("GET", "/tasks", undefined, await accessToken({ sub: "", common_name: "abc.access" }));
    expect(svc.status).toBe(200);
  });

  it("AC-3.6 a token with neither email nor common_name is refused", async () => {
    await expect401(await personCall("GET", "/tasks", undefined, await accessToken({ sub: "" })));
  });

  it("AC-3.7 with ACCESS_AUD unset, /v1 is refused even with a token", async () => {
    env.ACCESS_AUD = "";
    await expect401(await personCall("GET", "/tasks", undefined, await accessToken(undefined, { aud: "" })));
    await expect401(await personCall("GET", "/tasks"));
  });

  it("AC-3.7 /health needs neither proof", async () => {
    expect((await call(new Request(`${BASE}/health`))).status).toBe(200);
  });
});
