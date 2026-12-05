import { env } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeDevice, deviceCall } from "./helpers";

const secondsToMidnightUtc = () => {
  const now = Date.now();
  const next = new Date(now);
  next.setUTCHours(24, 0, 0, 0);
  return Math.ceil((next.getTime() - now) / 1000);
};

describe("v3.43 D1 quota errors", () => {
  afterEach(() => vi.restoreAllMocks());

  async function failWith(err: Error): Promise<Response> {
    const d = await makeDevice("work");
    const spy = vi.spyOn(env.DB, "prepare").mockImplementation(() => { throw err; });
    try {
      return await deviceCall(d, "GET", "/jobs?open=1");
    } finally {
      spy.mockRestore();
    }
  }

  it("a rows_read quota error is 503 d1_quota with Retry-After to the next 00:00 UTC", async () => {
    const res = await failWith(new Error("D1_ERROR: Exceeded maximum rows_read for the day: code 7500"));
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: "d1_quota", detail: "daily D1 read limit reached; retry after 00:00 UTC" });
    const after = Number(res.headers.get("retry-after"));
    expect(Math.abs(after - secondsToMidnightUtc())).toBeLessThanOrEqual(2);
    expect(after).toBeGreaterThanOrEqual(1);
  });

  it("a 'limit' message or a cause with code 7500 is a quota error too", async () => {
    expect((await failWith(new Error("D1_ERROR: daily read LIMIT exceeded"))).status).toBe(503);
    const e = new Error("D1_ERROR: request failed", { cause: Object.assign(new Error("x"), { code: 7500 }) });
    expect((await failWith(e)).status).toBe(503);
  });

  it("plain SQL errors stay 500 internal", async () => {
    for (const msg of ["D1_ERROR: no such column: foo: SQLITE_ERROR", 'D1_ERROR: near "LIMIT": syntax error: SQLITE_ERROR',
      "D1_ERROR: Exceeded maximum DB size limit", "D1_ERROR: rate limit exceeded, retry"]) {
      const res = await failWith(new Error(msg));
      expect(res.status, msg).toBe(500);
      expect(((await res.json()) as { error: string }).error).toBe("internal");
      expect(res.headers.get("retry-after")).toBeNull();
    }
  });
});
