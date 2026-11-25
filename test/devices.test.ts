import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { generateDeviceKeys, importPrivateKey } from "../packages/client/src/sign";
import { deviceCall, makeDevice, personCall, type TestDevice } from "./helpers";

async function register(lane: "personal" | "work", name = "pc") {
  const keys = await generateDeviceKeys();
  const res = await personCall("POST", "/devices", { name, lane, public_key: keys.publicKey });
  return { res, keys };
}

describe("devices", () => {
  it("AC-4.1 a person registers a device (201 + id) and that key then signs /d/v1 requests", async () => {
    const { res, keys } = await register("personal", "laptop");
    expect(res.status).toBe(201);
    const dev = (await res.json()) as { id: string; name: string; lane: string; public_key: string };
    expect(typeof dev.id).toBe("string");
    expect(dev).toMatchObject({ name: "laptop", lane: "personal", public_key: keys.publicKey });
    const d: TestDevice = { id: dev.id, lane: "personal", publicKey: keys.publicKey, key: await importPrivateKey(keys.privateKey) };
    expect((await deviceCall(d, "GET", "/tasks")).status).toBe(200);
    const ev = await env.DB.prepare("SELECT * FROM events WHERE subject_id = ?").bind(dev.id).all();
    expect(ev.results.length).toBe(1);
  });

  it("AC-4.2 bad lane, missing name or a bad public key gives 422", async () => {
    const keys = await generateDeviceKeys();
    const bad = [
      { name: "x", lane: "home", public_key: keys.publicKey },
      { lane: "work", public_key: keys.publicKey },
      { name: "", lane: "work", public_key: keys.publicKey },
      { name: "x", lane: "work", public_key: btoa("short") },
      { name: "x", lane: "work", public_key: "not base64 !!" },
      { name: "x", lane: "work" },
    ];
    for (const b of bad) {
      const res = await personCall("POST", "/devices", b);
      expect(res.status, JSON.stringify(b)).toBe(422);
      expect(((await res.json()) as { error: string }).error).toBe("bad_body");
    }
  });

  it("AC-4.3 heartbeat is stored and GET /devices shows the last one; none shows null", async () => {
    const d = await makeDevice("work");
    const quiet = await makeDevice("work");
    expect((await deviceCall(d, "POST", "/heartbeat", { running_jobs: 1, disk_free_gb: 10.5 })).status).toBe(200);
    expect((await deviceCall(d, "POST", "/heartbeat", { running_jobs: 2, disk_free_gb: 9 })).status).toBe(200);
    expect((await deviceCall(d, "POST", "/heartbeat", { running_jobs: "two", disk_free_gb: 9 })).status).toBe(422);
    const list = (await (await personCall("GET", "/devices")).json()) as Array<{ id: string; last_heartbeat: null | { at: string; running_jobs: unknown; disk_free_gb: number } }>;
    const mine = list.find((x) => x.id === d.id)!;
    expect(mine.last_heartbeat).toMatchObject({ running_jobs: 2, disk_free_gb: 9 });
    expect(typeof mine.last_heartbeat!.at).toBe("string");
    expect(list.find((x) => x.id === quiet.id)!.last_heartbeat).toBeNull();
    expect(JSON.stringify(list)).not.toContain("wtoken");
  });

  it("AC-4.4 events since an id or an ISO time return only later events, ascending, with all fields", async () => {
    const first = await register("work", "a");
    expect(first.res.status).toBe(201);
    const all = (await (await personCall("GET", "/events")).json()) as Array<{ id: number; at: string }>;
    const cut = all[all.length - 1];
    await new Promise((r) => setTimeout(r, 5));
    const second = await register("work", "b");
    const secondId = ((await second.res.json()) as { id: string }).id;
    const byId = (await (await personCall("GET", `/events?since=${cut.id}`)).json()) as Array<Record<string, unknown>>;
    expect(byId.map((e) => e.subject_id)).toEqual([secondId]);
    expect(Object.keys(byId[0]).sort()).toEqual(["actor", "at", "data", "id", "subject_id", "type"]);
    expect(byId[0].actor).toBe("person:owner@example.edu");
    expect(typeof byId[0].data).toBe("object");
    const byTime = (await (await personCall("GET", `/events?since=${encodeURIComponent(cut.at)}`)).json()) as Array<{ id: number; subject_id: string }>;
    expect(byTime.map((e) => e.subject_id)).toEqual([secondId]);
    const ids = all.map((e) => e.id);
    expect([...ids].sort((a, b) => a - b)).toEqual(ids);
    expect((await personCall("GET", "/events?since=yesterday")).status).toBe(422);
  });

  it("AC-4.5 person-only routes do not exist under /d/v1", async () => {
    const d = await makeDevice("work");
    for (const [m, p] of [["GET", "/devices"], ["POST", "/devices"], ["GET", "/events"]] as const) {
      const res = await deviceCall(d, m, p, m === "POST" ? {} : undefined);
      expect(res.status).toBe(404);
      expect(((await res.json()) as { error: string }).error).toBe("not_found");
    }
  });
});
