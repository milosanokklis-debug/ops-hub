import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import contract from "../docs/contract.md?raw";
import { call, deviceCall, makeDevice, personCall, personReq, deviceReq } from "./helpers";
import { fakeFcm, serviceAccount, tick } from "./loop-helpers";

const iso = (ms: number) => new Date(ms).toISOString();
const M = 60_000;

beforeEach(async () => {
  await personCall("PUT", "/settings", { quiet_hours: { start: "00:00", end: "00:00" }, summary_time: "00:00", checkin_time: "00:00" });
});
afterEach(() => vi.restoreAllMocks());

async function phone() {
  const d = await makeDevice("personal");
  const token = `fcm-${crypto.randomUUID()}`;
  await deviceCall(d, "POST", "/push/register", { token, platform: "android" });
  return token;
}

describe("ops alerts", () => {
  it("AC-12.1 a device silent for 6 minutes gets one PC offline push per silence", async () => {
    const token = await phone();
    const fcm = fakeFcm();
    const sa = await serviceAccount();
    const pc = await makeDevice("work");
    await env.DB.prepare("UPDATE devices SET name = 'my-pc controller' WHERE id = ?").bind(pc.id).run();
    expect((await deviceCall(pc, "POST", "/heartbeat", { running_jobs: 0, disk_free_gb: 50 })).status).toBe(200);
    // v3.43: ops alerts run at minutes divisible by 5, so the ticks sit there and the heartbeat times are set.
    const b = Math.ceil(Date.now() / (5 * M)) * 5 * M;
    const beatAt = (at: number) => env.DB.prepare("UPDATE heartbeats SET at = ? WHERE id = (SELECT max(id) FROM heartbeats WHERE device_id = ?)").bind(iso(at), pc.id).run();
    await beatAt(b - 2 * M);
    await tick(b, { FCM_SERVICE_ACCOUNT: sa });
    const offline = () => fcm.to(token).filter((m) => m.data.kind === "offline" && m.data.body.includes("my-pc controller"));
    expect(offline().length).toBe(0);
    await tick(b + 5 * M, { FCM_SERVICE_ACCOUNT: sa });
    expect(offline().length).toBe(1);
    expect(offline()[0].data.title).toBe("PC offline");
    await tick(b + 10 * M, { FCM_SERVICE_ACCOUNT: sa });
    expect(offline().length).toBe(1);
    expect((await deviceCall(pc, "POST", "/heartbeat", { running_jobs: 0, disk_free_gb: 50 })).status).toBe(200);
    await beatAt(b + 11 * M);
    await tick(b + 20 * M, { FCM_SERVICE_ACCOUNT: sa });
    expect(offline().length).toBe(2);
  });

  it("AC-12.2 a job that went dead gets one push naming it", async () => {
    const token = await phone();
    const fcm = fakeFcm();
    const sa = await serviceAccount();
    const id = crypto.randomUUID();
    const now = iso(Date.now());
    await env.DB.prepare(
      `INSERT INTO jobs (id, lane, repo, path, title, prompt, idempotency_key, state, attempts, created_at, updated_at)
       VALUES (?, 'work', 'r', '.', 'Upgrade wrangler', 'p', ?, 'dead', 3, ?, ?)`,
    ).bind(id, id, now, now).run();
    const b = Math.ceil(Date.now() / (5 * M)) * 5 * M;
    await tick(b, { FCM_SERVICE_ACCOUNT: sa });
    await tick(b + 5 * M, { FCM_SERVICE_ACCOUNT: sa });
    const dead = fcm.to(token).filter((m) => m.data.kind === "dead");
    expect(dead.length).toBe(1);
    expect(dead[0].data.body).toContain("Upgrade wrangler");
  });
});

describe("contract conformance", () => {
  it("AC-12.4 every route docs/contract.md lists exists", async () => {
    const d = await makeDevice("personal");
    const rows = [...contract.matchAll(/^\| (GET|POST|PUT|PATCH|DELETE) (\/[^\s|,]+)(?:, (?:GET|POST|PUT|PATCH|DELETE) (\/[^\s|]+))? \| ([A-Za-z ()-]+?) \|/gm)];
    expect(rows.length).toBeGreaterThan(35);
    const checked: string[] = [];
    for (const r of rows) {
      const method = r[1];
      const caller = r[4];
      for (const raw of [r[2], r[3]].filter(Boolean) as string[]) {
        const path = raw.replace(/:[a-z_]+/g, "x");
        const reqs: Request[] = [];
        if (path.startsWith("/p/") || path === "/health") reqs.push(new Request(`https://hub.test${path}`, { method, headers: { "content-type": "application/json" }, body: method === "GET" ? undefined : "{}" }));
        else {
          if (caller === "Both" || caller === "Device") reqs.push(await deviceReq(d, method, path, method === "GET" ? undefined : {}));
          if (caller === "Both" || caller === "Person") reqs.push(await personReq(method, path, method === "GET" ? undefined : {}));
        }
        for (const q of reqs) {
          const res = await call(q);
          const b = res.headers.get("content-type")?.includes("json") ? ((await res.json()) as { detail?: string }) : {};
          expect(res.status === 404 && b.detail === "no such route", `${method} ${q.url}`).toBe(false);
          checked.push(`${method} ${new URL(q.url).pathname}`);
        }
      }
    }
    expect(checked).toContain("POST /d/v1/tasks/x/progress");
    expect(checked).toContain("POST /p/mcp");
  });
});
