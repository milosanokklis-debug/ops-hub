import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { deviceCall, makeDevice, personCall } from "./helpers";

interface Job { id: string; lane: string; state: string; created_by?: string | null }

let seq = 0;
function body(over: Record<string, unknown> = {}) {
  const n = `${++seq}-${crypto.randomUUID().slice(0, 8)}`;
  return { lane: "personal", repo: "owner/perm", path: `src/${n}`, title: "Build it", prompt: "Add the feature", idempotency_key: `perm-${n}`, flow: "v3", ...over };
}

beforeEach(async () => {
  await env.DB.prepare("DELETE FROM kv WHERE key = 'settings'").run();
});

describe("jobs record their creator (created_by)", () => {
  it("a person-created job has the person actor, a device-created one the device actor", async () => {
    const p = await personCall("POST", "/jobs", body());
    expect(p.status).toBe(201);
    expect(((await p.json()) as Job).created_by).toBe("person:owner@example.edu");
    const d = await makeDevice("personal");
    const r = await deviceCall(d, "POST", "/jobs", body());
    expect(r.status).toBe(201);
    expect(((await r.json()) as Job).created_by).toBe(`device:${d.id}`);
  });

  it("an idempotent replay by another device keeps the first creator", async () => {
    const d1 = await makeDevice("personal");
    const d2 = await makeDevice("personal");
    const b = body();
    expect((await deviceCall(d1, "POST", "/jobs", b)).status).toBe(201);
    const again = await deviceCall(d2, "POST", "/jobs", b);
    expect(again.status).toBe(200);
    expect(((await again.json()) as Job).created_by).toBe(`device:${d1.id}`);
  });

  it("a v1 job keeps exactly the v1 shape (no created_by)", async () => {
    const r = await personCall("POST", "/jobs", body({ flow: "v1" }));
    expect(r.status).toBe(201);
    expect("created_by" in ((await r.json()) as Job)).toBe(false);
  });
});

describe("device permission settings", () => {
  it("both default false, round-trip as booleans, reject non-booleans, and only a person sets them", async () => {
    const g = (await (await personCall("GET", "/settings")).json()) as Record<string, unknown>;
    expect(g.device_answer_personal).toBe(false);
    expect(g.device_self_approve).toBe(false);
    const r = await personCall("PUT", "/settings", { device_answer_personal: true, device_self_approve: true });
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ device_answer_personal: true, device_self_approve: true });
    const d = await makeDevice("personal");
    expect(await (await deviceCall(d, "GET", "/settings")).json()).toMatchObject({ device_answer_personal: true, device_self_approve: true });
    for (const bad of [{ device_answer_personal: "yes" }, { device_self_approve: 1 }, { device_self_approve: null }]) {
      const b = await personCall("PUT", "/settings", bad);
      expect(b.status, JSON.stringify(bad)).toBe(422);
      expect(((await b.json()) as { error: string }).error).toBe("bad_body");
    }
    expect((await deviceCall(d, "PUT", "/settings", { device_self_approve: false })).status).toBe(404);
    expect(await (await personCall("GET", "/settings")).json()).toMatchObject({ device_answer_personal: true, device_self_approve: true });
  });
});
