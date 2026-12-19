import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { deviceCall, makeDevice, personCall } from "./helpers";

describe("v3.41 POST /feeds/health", () => {
  it("upserts one row per device and feed, returns it, and rejects bad input", async () => {
    const d = await makeDevice("personal");
    const r1 = await deviceCall(d, "POST", "/feeds/health", { feed: "scholarships", last_error_at: "2026-11-10T10:00:00Z", last_error: "err ".repeat(100), items: 0 });
    expect(r1.status).toBe(200);
    expect(await r1.json()).toMatchObject({ device_id: d.id, feed: "scholarships", last_success_at: null, last_error: "err ".repeat(75), items: 0 });
    const r2 = await deviceCall(d, "POST", "/feeds/health", { feed: "scholarships", last_success_at: "2026-11-10T11:00:00Z", items: 12 });
    expect(await r2.json()).toEqual({
      device_id: d.id, feed: "scholarships", last_success_at: "2026-11-10T11:00:00.000Z", last_error_at: null, last_error: null, items: 12, updated_at: expect.any(String),
    });
    expect((await env.DB.prepare("SELECT count(*) AS n FROM feed_health WHERE device_id = ?").bind(d.id).first<{ n: number }>())?.n).toBe(1);

    for (const b of [{ feed: "Bad Feed" }, { feed: "x".repeat(65) }, {}, { feed: "a", items: -1 },
      { feed: "a", last_success_at: "now" }, { feed: "a", prompt: "p" }])
      expect((await deviceCall(d, "POST", "/feeds/health", b)).status, JSON.stringify(b)).toBe(422);
    expect((await personCall("POST", "/feeds/health", { feed: "a" })).status).toBe(404);
  });

  it("scrubs secrets out of last_error before storing it", async () => {
    const d = await makeDevice("personal");
    const r = await deviceCall(d, "POST", "/feeds/health", {
      feed: "scholarships", last_error: "fetch https://user:pw@feed.example/x failed; Authorization: Bearer abc123 token=s3cr3t",
    });
    const stored = (await env.DB.prepare("SELECT last_error FROM feed_health WHERE device_id = ?").bind(d.id).first<{ last_error: string }>())?.last_error;
    for (const e of [((await r.json()) as { last_error: string }).last_error, stored]) {
      for (const secret of ["pw@", "abc123", "s3cr3t"]) expect(e).not.toContain(secret);
      expect(e).toContain("[redacted]");
    }
  });
});
