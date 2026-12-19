import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { accessToken, BASE, call, deviceCall, deviceReq, makeDevice, nowSec, personCall, personReq } from "./helpers";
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

describe("forwarded owner Access JWT (X-Owner-Access-Jwt)", () => {
  // vitest.config.ts: OWNER_FORWARD_CLIENT_IDS planner.access, OWNER_FORWARD_AUD planner-aud, OWNER_EMAILS owner@example.edu.
  const PLANNER = { sub: "", common_name: "planner.access" };
  const OTHER = { sub: "", common_name: "other.access" };
  const ownerJwt = (claims: Record<string, unknown> = { email: "Owner@Example.edu" }, o: Parameters<typeof accessToken>[1] = {}) =>
    accessToken(claims, { aud: "planner-aud", ...o });
  const saved = { ids: env.OWNER_FORWARD_CLIENT_IDS, aud: env.OWNER_FORWARD_AUD, emails: env.OWNER_EMAILS };
  afterEach(() => {
    env.OWNER_FORWARD_CLIENT_IDS = saved.ids;
    env.OWNER_FORWARD_AUD = saved.aud;
    env.OWNER_EMAILS = saved.emails;
  });

  async function send(method: string, path: string, body: unknown, outer: string, forwarded?: string): Promise<Response> {
    const req = await personReq(method, path, body, outer);
    if (forwarded !== undefined) req.headers.set("X-Owner-Access-Jwt", forwarded);
    return call(req);
  }
  let n = 0;
  async function createdBy(outer: string, forwarded?: string): Promise<string> {
    const k = `fw-${++n}-${crypto.randomUUID().slice(0, 8)}`;
    const r = await send("POST", "/jobs", { lane: "work", repo: "owner/fw", path: `src/${k}`, title: "T", prompt: "P", idempotency_key: k }, outer, forwarded);
    expect(r.status).toBe(201);
    return ((await r.json()) as { created_by: string }).created_by;
  }

  it("AC-1.i an allowlisted service token with a valid forwarded owner JWT answers as person:<email>", async () => {
    const d = await makeDevice("personal");
    const k = `fwq-${crypto.randomUUID().slice(0, 8)}`;
    const job = (await (await personCall("POST", "/jobs", { lane: "personal", repo: "owner/fw", path: `src/${k}`, title: "T", prompt: "P", idempotency_key: k, flow: "v3" })).json()) as { id: string };
    expect((await personCall("POST", `/jobs/${job.id}/submit`)).status).toBe(200);
    expect((await deviceCall(d, "POST", "/queue/claim", { stage: "qualifying" })).status).toBe(200);
    const asked = (await (await deviceCall(d, "POST", `/queue/${job.id}/ask`, { text: "Option A or B?" })).json()) as { questions: { id: string }[] };
    const r = await send("POST", `/questions/${asked.questions[0].id}/answer`, { answer: "Option A." }, await accessToken(PLANNER), await ownerJwt());
    expect(r.status).toBe(200);
    expect(((await r.json()) as { questions: { answered_by: string }[] }).questions[0].answered_by).toBe("person:owner@example.edu");
  });

  it("AC-1.i created_by is the owner too", async () => {
    expect(await createdBy(await accessToken(PLANNER), await ownerJwt())).toBe("person:owner@example.edu");
  });

  it("AC-1.ii a non-allowlisted service token with the same valid forwarded JWT stays service", async () => {
    expect(await createdBy(await accessToken(OTHER), await ownerJwt())).toBe("service:other.access");
  });

  it("AC-1.iii a bad forwarded JWT leaves the allowlisted service token as service, and the request succeeds", async () => {
    const outer = await accessToken(PLANNER);
    const bad = [
      await ownerJwt(undefined, { aud: "test-aud" }),
      await ownerJwt(undefined, { wrongKey: true }),
      await ownerJwt(undefined, { expSec: -60 }),
      await ownerJwt(undefined, { iss: "https://evil.cloudflareaccess.com" }),
      await ownerJwt({ email: "someone@example.edu" }),
      await ownerJwt({ sub: "x" }),
      "not-a-jwt",
      "",
    ];
    for (const fw of bad) expect(await createdBy(outer, fw)).toBe("service:planner.access");
    expect(await createdBy(outer)).toBe("service:planner.access");
  });

  it("AC-1.iii with the settings unset the feature is off", async () => {
    const outer = await accessToken(PLANNER);
    env.OWNER_FORWARD_CLIENT_IDS = "";
    expect(await createdBy(outer, await ownerJwt())).toBe("service:planner.access");
    env.OWNER_FORWARD_CLIENT_IDS = saved.ids;
    env.OWNER_FORWARD_AUD = "";
    expect(await createdBy(outer, await ownerJwt(undefined, { aud: "" }))).toBe("service:planner.access");
    env.OWNER_FORWARD_AUD = saved.aud;
    env.OWNER_EMAILS = "";
    expect(await createdBy(outer, await ownerJwt())).toBe("service:planner.access");
  });

  it("AC-1.iv a user token ignores the header and stays its own email", async () => {
    expect(await createdBy(await accessToken({ email: "other@example.edu", sub: "u2" }), await ownerJwt())).toBe("person:other@example.edu");
  });
});

describe("owner site service token (OWNER_SITE_CLIENT_IDS, v3.70)", () => {
  const SITE = { sub: "", common_name: "site.access" };
  const OTHER = { sub: "", common_name: "other.access" };
  const saved = { site: env.OWNER_SITE_CLIENT_IDS, ids: env.OWNER_FORWARD_CLIENT_IDS, aud: env.OWNER_FORWARD_AUD, emails: env.OWNER_EMAILS };
  beforeEach(() => {
    env.OWNER_SITE_CLIENT_IDS = "site.access";
    env.OWNER_FORWARD_CLIENT_IDS = "";
    env.OWNER_FORWARD_AUD = "";
    env.OWNER_EMAILS = "";
  });
  afterEach(() => {
    env.OWNER_SITE_CLIENT_IDS = saved.site;
    env.OWNER_FORWARD_CLIENT_IDS = saved.ids;
    env.OWNER_FORWARD_AUD = saved.aud;
    env.OWNER_EMAILS = saved.emails;
  });
  let n = 0;
  async function createdBy(outer: Record<string, unknown>, forwarded?: string): Promise<string> {
    const k = `site-${++n}-${crypto.randomUUID().slice(0, 8)}`;
    const req = await personReq("POST", "/jobs", { lane: "work", repo: "owner/site", path: `src/${k}`, title: "T", prompt: "P", idempotency_key: k }, await accessToken(outer));
    if (forwarded !== undefined) req.headers.set("X-Owner-Access-Jwt", forwarded);
    const r = await call(req);
    expect(r.status).toBe(201);
    return ((await r.json()) as { created_by: string }).created_by;
  }

  it("a listed site client with the header and no forwarding secrets records person:owner", async () => {
    expect(await createdBy(SITE, "unverifiable")).toBe("person:owner");
  });

  it("with OWNER_EMAILS set, the fallback is its first entry", async () => {
    env.OWNER_EMAILS = "Milo@Example.edu, second@example.edu";
    expect(await createdBy(SITE, "unverifiable")).toBe("person:milo@example.edu");
  });

  it("the site client without the header stays service:<client>", async () => {
    expect(await createdBy(SITE)).toBe("service:site.access");
  });

  it("an unlisted service token with the header stays service:<client>", async () => {
    expect(await createdBy(OTHER, "unverifiable")).toBe("service:other.access");
    env.OWNER_EMAILS = "owner@example.edu";
    expect(await createdBy(OTHER, "unverifiable")).toBe("service:other.access");
  });

  it("a verified forwarded JWT still gives person:<its email>", async () => {
    env.OWNER_FORWARD_CLIENT_IDS = "site.access";
    env.OWNER_FORWARD_AUD = "planner-aud";
    env.OWNER_EMAILS = "first@example.edu, owner@example.edu";
    expect(await createdBy(SITE, await accessToken({ email: "owner@example.edu" }, { aud: "planner-aud" }))).toBe("person:owner@example.edu");
  });
});
