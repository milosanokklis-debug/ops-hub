import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { personCall } from "./helpers";
import { tick } from "./loop-helpers";

const M = 60_000;
const hhmm = (ms: number) => new Intl.DateTimeFormat("en-GB", { timeZone: "America/New_York", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(ms);

/** env.DB, except the summary's own event insert throws (a failure after the push is queued). */
function dbFailingSummaryEvent(): D1Database {
  const real = env.DB;
  return new Proxy(real, {
    get(t, k) {
      if (k === "prepare")
        return (sql: string) => {
          const st = t.prepare(sql);
          if (!sql.startsWith("INSERT INTO events")) return st;
          return new Proxy(st, {
            get(s, j) {
              if (j === "bind")
                return (...a: unknown[]) => {
                  if (typeof a[3] === "string" && a[3].startsWith("summary:")) throw new Error("event insert failed");
                  return s.bind(...a);
                };
              const v = Reflect.get(s, j);
              return typeof v === "function" ? v.bind(s) : v;
            },
          });
        };
      const v = Reflect.get(t, k);
      return typeof v === "function" ? v.bind(t) : v;
    },
  });
}

const summaries = async () => (await env.DB.prepare("SELECT COUNT(*) AS n FROM notifications WHERE kind = 'summary'").first<{ n: number }>())!.n;

beforeEach(async () => {
  await personCall("PUT", "/settings", { quiet_hours: { start: "00:00", end: "00:00" } });
  await env.DB.prepare("DELETE FROM runs").run();
});

describe("morning summary once", () => {
  it("AC-8.1 a failure after the summary push is queued never queues a second one that day", async () => {
    const now = Date.now();
    await personCall("PUT", "/settings", { summary_time: hhmm(now) });
    const before = await summaries();
    await tick(now, { DB: dbFailingSummaryEvent(), MAIL: undefined });
    expect(await summaries()).toBe(before + 1);
    await tick(now + M, { MAIL: undefined });
    expect(await summaries()).toBe(before + 1);
  });
});
